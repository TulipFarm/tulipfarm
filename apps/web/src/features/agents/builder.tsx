import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import type { AgentSetupReceipt, SaveAgentSetupDraft, PublishAgentSetup } from '@tulipfarm/agents/setup-contracts';
import { tableAccessProblem } from '@tulipfarm/agents/setup-contracts';
import { Button } from '@tulipfarm/sprout/button';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { CheckboxField, Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter } from '@tulipfarm/sprout/form';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { useFeatureRead } from '@/lib/query';
import { useTableWrite } from '@/features/tables/use-table-write';
import { UnsavedChanges, WriteFeedback } from '@/features/tables/feedback';
import { useAutoReview } from '@/features/settings/use-auto-review';
import { AgentModelPicker } from '@/features/models/agent-model-picker';
import { AgentAvatarNameRow } from './agent-avatar-field';
import { BuilderTriggers, defaultTriggerPrompt } from './builder-triggers';
import { CoachAgentSuggestions, type AgentSuggestion } from './coach-agent-suggestions';
import type { BuilderStep } from './builder-layout';
import {
  builderDraft,
  parseBuilder,
  replacesChannelAgent,
  type BuilderDraft,
  type BuilderInitial,
} from './builder-draft';
import { InstructionImprovement } from './instruction-improvement';
import { AgentRead } from './feedback';
import { agentDraftErrors } from './draft';
import { useAgentChanges } from './queries';
import { setupErrorText, setupRetryable } from './setup-errors';
import type { agentApi, AgentContext } from './api';

type Operation = {
  draft: SaveAgentSetupDraft;
  publicationId: string;
  decision: PublishAgentSetup['decision'];
  consent: PublishAgentSetup['consent'];
};
const resultText: Record<AgentSetupReceipt['status'], string> = {
  preparing: 'Saving your setup. Nothing new runs until activation completes.',
  saved: 'Draft saved. Triggers are not started yet.',
  active: 'Agent created and activated.',
  blocked: 'Agent saved, but not active yet. No new triggers were started.',
  conflict: 'Something changed before this setup could be applied. Your draft is kept.',
  failed: 'Setup did not finish. Your draft is kept.',
};

const setupCheckTimeoutMs = 5000;
const setupRecheckMs = 3000;
const setupRecheckLimitMs = 10 * 60_000;
const setupSlowMs = 30_000;
const setupSlowCheckMs = 5000;

export function AgentBuilder({
  api,
  workspaceId,
  slug,
  id,
  membershipId,
  context,
  initial,
  concealed,
  refresh,
  onPersisted,
  onSettled,
}: {
  api: ReturnType<typeof agentApi>;
  workspaceId: string;
  slug: string;
  id: string;
  membershipId: string;
  context: AgentContext;
  initial?: BuilderInitial | undefined;
  initialStep?: BuilderStep | undefined;
  concealed: boolean;
  refresh: () => Promise<void>;
  onPersisted: () => void;
  onSettled?: (() => void) | undefined;
  compact?: boolean | undefined;
}) {
  const { auto } = useAutoReview(workspaceId);
  const [draft, setDraft] = useState(() => builderDraft(initial));
  const navigate = useNavigate();
  const [base, setBase] = useState(initial);
  const [showErrors, setShowErrors] = useState(false);
  const [incompleteTriggers, setIncompleteTriggers] = useState(false);
  const [commandId, setCommandId] = useState<string | null>(initial?.commandId ?? null);
  const [latest, setLatest] = useState<AgentSetupReceipt | null>(null);
  const [savedKey, setSavedKey] = useState(() => JSON.stringify(draft));
  const [statusError, setStatusError] = useState('');
  const [improving, setImproving] = useState(false);
  const [appliedSuggestionId, setAppliedSuggestionId] = useState<string | null>(null);
  const [triggerResetKey, setTriggerResetKey] = useState(0);
  const submitIntent = useRef<'save' | null>(null);
  const prepared = useRef<SaveAgentSetupDraft | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const changed = useAgentChanges();
  const write = useTableWrite(
    async (operation: Operation) => {
      setSavingDraft(operation.decision === 'save');
      const { draft } = operation;
      if (prepared.current?.requestId !== draft.requestId) {
        prepared.current = base
          ? draft
          : { ...draft, expectedSoulRevision: (await api.context(AbortSignal.timeout(15000))).currentSoulRevision };
      }
      const staged = await api.saveSetupDraft(id, prepared.current);
      setBase(staged);
      onPersisted();
      return api.publishSetup(id, {
        requestId: operation.publicationId,
        version: staged.version,
        digest: staged.digest,
        decision: operation.decision,
        consent: operation.consent,
      });
    },
    receipt => {
      setLatest(receipt);
      setCommandId(receipt.commandId);
    },
  );
  const needsPoll = !!commandId && (!latest || latest.status === 'preparing');
  const [slowCommand, setSlowCommand] = useState<string | null>(null);
  const slow = needsPoll && slowCommand === commandId;
  const status = useFeatureRead({
    key: ['agents', 'setup-command', id, commandId],
    enabled: needsPoll && !concealed,
    load: (signal: AbortSignal) => {
      if (!commandId) throw new Error('No setup command selected');
      return api.setupCommand(commandId, AbortSignal.any([signal, AbortSignal.timeout(setupCheckTimeoutMs)]));
    },
    pollWhile: (receipt: AgentSetupReceipt) => receipt.status === 'preparing',
    interval: slow ? setupSlowCheckMs : 1000,
    maxChecks: 60,
  });
  const { check } = status;
  const checksDenied = status.state.kind === 'unavailable';
  const rechecking = needsPoll && !concealed && !checksDenied;
  useEffect(() => {
    if (!rechecking) return;
    const timer = setTimeout(() => setSlowCommand(commandId), setupSlowMs);
    return () => clearTimeout(timer);
  }, [rechecking, commandId]);
  const recheck = useRef(check);
  recheck.current = check;
  useEffect(() => {
    if (!rechecking) return;
    const started = Date.now();
    const timer = setInterval(
      () => {
        if (Date.now() - started >= setupRecheckLimitMs) clearInterval(timer);
        else if (document.visibilityState !== 'hidden') void recheck.current();
      },
      slow ? setupSlowCheckMs : setupRecheckMs,
    );
    return () => clearInterval(timer);
  }, [rechecking, commandId, slow]);
  const receipt = needsPoll && status.state.kind === 'ready' ? status.state.data : latest;
  useEffect(() => {
    if (receipt?.status === 'saved' || receipt?.status === 'active') {
      setSavedKey(JSON.stringify(draft));
      void changed(id);
    }
  }, [receipt, draft, changed, id]);
  const settled = useRef<string | null>(null);
  useEffect(() => {
    if ((receipt?.status === 'saved' || receipt?.status === 'active') && settled.current !== receipt.commandId) {
      settled.current = receipt.commandId;
      onSettled?.();
      if (receipt.status === 'active')
        void navigate({
          to: '/$workspaceSlug/agents/$agentId',
          params: { workspaceSlug: slug, agentId: id },
          ignoreBlocker: true,
        });
    }
  }, [receipt, onSettled, navigate, slug, id]);
  const sending =
    write.state.kind === 'sending' || (needsPoll && !checksDenied && (!receipt || receipt.status === 'preparing'));
  const uncertain =
    write.state.kind === 'uncertain' ||
    (needsPoll && (status.state.kind === 'error' || status.state.kind === 'unavailable'));
  const terminal = receipt && receipt.status !== 'preparing';
  const locked = sending || uncertain || !!terminal || concealed;
  const dirty = JSON.stringify(draft) !== savedKey;
  const tableAccess = { teams: context.teams, previous: initial?.setup };
  const tableProblem = tableAccessProblem(context.teams, draft.access.scope, draft.access.enrollment, initial?.setup);
  const replacing = draft.channels.filter(channel => replacesChannelAgent(channel, id));
  const effectiveDraft: BuilderDraft = {
    ...draft,
    prompt: draft.triggers.length > 0 && !draft.prompt?.trim() ? defaultTriggerPrompt : draft.prompt,
    channels: draft.channels.map(channel => ({ ...channel, replaceConsent: auto || channel.replaceConsent })),
  };
  const parsed = parseBuilder(effectiveDraft, membershipId, true, id, tableAccess);
  const draftErrors = agentDraftErrors(draft.definition);
  const errors = showErrors ? draftErrors : {};

  const update = (change: Partial<BuilderDraft>) =>
    setDraft(previous => ({
      ...previous,
      ...change,
      source: { version: previous.source.version + 1, fingerprint: crypto.randomUUID() },
    }));
  const updateDefinition = (change: Partial<BuilderDraft['definition']>) =>
    update({ definition: { ...draft.definition, ...change } });

  function submit(): 'invalid' | undefined {
    const decision = submitIntent.current ?? 'activate';
    submitIntent.current = null;
    if (locked) return;
    if (incompleteTriggers) {
      setShowErrors(true);
      return 'invalid';
    }
    const result = parseBuilder(effectiveDraft, membershipId, decision === 'activate', id, tableAccess);
    if (!result.setup) {
      setShowErrors(true);
      return 'invalid';
    }
    setShowErrors(false);
    void write.submit({
      draft: {
        requestId: crypto.randomUUID(),
        expectedVersion: base?.version ?? 0,
        expectedSoulRevision: base?.expectedSoulRevision ?? context.currentSoulRevision,
        expectedSavedRevision: base?.expectedSavedRevision ?? null,
        expectedPolicyVersion: base?.expectedPolicyVersion ?? 0,
        expectedActivationIds: base?.expectedActivationIds ?? [],
        expectedWorkflowRevision: base?.expectedWorkflowRevision ?? null,
        expectedWorkflowGeneration: base?.expectedWorkflowGeneration ?? null,
        setup: result.setup,
      },
      publicationId: crypto.randomUUID(),
      decision,
      consent: {
        replaceChannels: effectiveDraft.channels
          .filter(channel => replacesChannelAgent(channel, id) && channel.replaceConsent)
          .map(channel => channel.channel),
      },
    });
  }

  async function continueEditing() {
    if (!receipt) return;
    setStatusError('');
    try {
      const current = await api.context(AbortSignal.timeout(15000));
      const revision = receipt.savedRevision ?? base?.expectedSavedRevision;
      if (revision) {
        const detail = await api.detail(id, AbortSignal.timeout(15000));
        if (detail.savedRevision !== revision) {
          setStatusError(
            'This agent changed after your review. Open the saved agent and review its current definition before replacing it. Your draft is kept.',
          );
          return;
        }
      }
      setBase(
        previous =>
          previous && {
            ...previous,
            expectedSavedRevision: revision ?? null,
            expectedSoulRevision: current.currentSoulRevision,
          },
      );
      setCommandId(null);
      setLatest(null);
      write.reset();
      await refresh();
    } catch (error) {
      setStatusError(
        error instanceof Error
          ? error.message
          : 'Could not refresh the saved setup. Your draft is kept. Retry checking its status.',
      );
    }
  }

  if (concealed) return <UnsavedChanges dirty={dirty || uncertain} />;
  return (
    <section aria-label="Agent builder" className="grid w-full min-w-0 gap-6">
      <UnsavedChanges dirty={(dirty && !terminal) || uncertain} />
      {receipt?.status !== 'active' && (
        <Form disabled={locked} onSubmit={submit} label="New agent">
          <div className="grid min-w-0 items-start gap-6 lg:flex">
            <div className="grid min-w-0 flex-1 gap-5 rounded-xl border border-border bg-card p-5 sm:p-6">
              <AgentAvatarNameRow
                agentId={id}
                avatarSeed={draft.definition.avatarSeed}
                name={draft.definition.name}
                error={errors.name}
                disabled={locked}
                onNameChange={name => updateDefinition({ name })}
                onShuffleAvatar={avatarSeed => updateDefinition({ avatarSeed })}
              />
              <AgentModelPicker
                workspaceId={workspaceId}
                value={draft.definition.modelFamilyId}
                onChange={modelFamilyId => updateDefinition({ modelFamilyId })}
                disabled={locked}
                compact
              />
              <Field
                id="agent-instructions"
                label="Instructions"
                required
                counter={`${draft.definition.instructions.length.toLocaleString()} / 32,000`}
                helper="Describe its role, tone, responsibilities, and when it should ask a person."
                error={errors.instructions}
              >
                <Textarea
                  rows={10}
                  maxLength={32000}
                  value={draft.definition.instructions}
                  placeholder="Help teammates find People Ops policies. Cite the handbook, ask when context is missing, and send sensitive questions to a person."
                  onChange={event => updateDefinition({ instructions: event.target.value })}
                />
              </Field>
              <InstructionImprovement
                workspaceId={workspaceId}
                agentName={draft.definition.name}
                instructions={draft.definition.instructions}
                source={draft.source}
                disabled={locked || improving}
                auto={auto}
                onBusy={setImproving}
                onApply={instructions => updateDefinition({ instructions })}
              />
              {!auto &&
                replacing.map(item => (
                  <CheckboxField
                    key={item.channel}
                    id={`replace-${item.channel}`}
                    label={`Replace the existing agent in Slack channel ${item.channel}`}
                    helper="Existing threads keep their original agent."
                    checked={item.replaceConsent}
                    onCheckedChange={replaceConsent =>
                      update({
                        channels: draft.channels.map(channel =>
                          channel.channel === item.channel ? { ...channel, replaceConsent } : channel,
                        ),
                      })
                    }
                  />
                ))}
              <FormFooter
                dirty={dirty && !terminal}
                submit={{
                  label: 'Create agent',
                  pendingLabel: savingDraft ? 'Saving draft…' : 'Creating agent…',
                  state: sending
                    ? { kind: 'busy' }
                    : locked
                      ? {
                          kind: 'blocked',
                          reason: uncertain
                            ? 'Check the saved status before trying again.'
                            : 'Review the save result below.',
                        }
                      : tableProblem
                        ? { kind: 'blocked', reason: tableProblem }
                        : { kind: 'ready' },
                }}
                secondarySubmit={{
                  label: 'Save draft',
                  disabled: locked,
                  onSelect: () => {
                    submitIntent.current = 'save';
                  },
                }}
                error={
                  showErrors
                    ? incompleteTriggers
                      ? 'Finish the triggers marked on the right before saving.'
                      : parsed.problems
                          .filter(problem => problem.step !== 'basics')
                          .map(problem => problem.message)
                          .join(' ') || undefined
                    : undefined
                }
              >
                <WriteFeedback
                  state={write.state.kind === 'sending' ? { kind: 'idle' } : write.state}
                  checkStatus={() => {
                    if (commandId) void status.refresh();
                    else if ('input' in write.state) void write.submit(write.state.input);
                  }}
                  retry={input => void write.submit(input)}
                />
                {sending && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="inline-flex items-center gap-2 text-sm text-muted-foreground"
                  >
                    <Spinner size="sm" aria-hidden="true" />
                    <span>
                      {savingDraft
                        ? 'Saving agent draft…'
                        : write.state.kind === 'sending'
                          ? 'Creating and activating agent…'
                          : resultText.preparing}
                    </span>
                  </div>
                )}
                {slow && (
                  <div className="grid justify-items-start gap-2 text-sm">
                    <p>
                      Setup is taking longer than usual. Your agent may already exist, so open it before you create
                      another.
                    </p>
                    <Button
                      variant="outline"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug/agents/$agentId"
                          params={{ workspaceSlug: slug, agentId: id }}
                          ignoreBlocker
                        />
                      }
                    >
                      Open agent
                    </Button>
                  </div>
                )}
                {!sending && needsPoll && (
                  <AgentRead state={status.state} refresh={status.refresh}>
                    {() => null}
                  </AgentRead>
                )}
                {!sending && terminal && receipt.status !== 'failed' && !receipt.error && (
                  <p role="status" className="text-sm">
                    {resultText[receipt.status]}
                  </p>
                )}
                {status.delayed && (
                  <p role="status" className="text-sm">
                    Automatic status checks stopped. The save may still be running.
                  </p>
                )}
                {receipt && (receipt.error || receipt.status === 'failed') && (
                  <Alert variant="destructive">
                    <AlertDescription>
                      {setupErrorText(receipt.error ?? 'definition-failed')}
                      {base?.expectedSavedRevision ? ' The earlier active setup was not replaced.' : ''}
                    </AlertDescription>
                  </Alert>
                )}
                {statusError && (
                  <Alert variant="destructive">
                    <AlertDescription>{statusError}</AlertDescription>
                  </Alert>
                )}
                {commandId && (needsPoll || uncertain || terminal) && (
                  <div className="flex flex-wrap gap-2">
                    {(needsPoll || uncertain) && (
                      <Button
                        variant="outline"
                        disabled={write.state.kind === 'sending'}
                        onClick={() => void status.refresh()}
                      >
                        Check setup status
                      </Button>
                    )}
                    {terminal && (
                      <Button variant="outline" onClick={() => void continueEditing()}>
                        Continue editing
                      </Button>
                    )}
                    {receipt?.status === 'blocked' && setupRetryable(receipt.error) && (
                      <Button
                        variant="outline"
                        onClick={() => {
                          setStatusError('');
                          void api.retrySetupCommand(receipt.commandId).then(
                            value => {
                              setLatest(value);
                              if (value.status === 'preparing') void status.refresh();
                            },
                            error => {
                              setStatusError(
                                error instanceof Error
                                  ? error.message
                                  : 'Could not retry setup. Check its status again.',
                              );
                            },
                          );
                        }}
                      >
                        Retry setup
                      </Button>
                    )}
                  </div>
                )}
              </FormFooter>
            </div>

            <aside className="min-w-0 shrink-0 lg:sticky lg:top-6 lg:w-96 xl:w-1/3 xl:max-w-lg">
              <BuilderTriggers
                key={triggerResetKey}
                workspaceId={workspaceId}
                value={draft.triggers}
                prompt={draft.prompt}
                onChange={triggers => update({ triggers })}
                onPromptChange={prompt => update({ prompt })}
                onIncompleteChange={setIncompleteTriggers}
                disabled={locked}
              />
            </aside>
          </div>
        </Form>
      )}

      {receipt?.status !== 'active' && (
        <CoachAgentSuggestions
          workspaceId={workspaceId}
          appliedId={appliedSuggestionId}
          disabled={locked}
          onSelect={(suggestion: AgentSuggestion) => {
            setDraft(current => ({
              ...current,
              definition: {
                ...current.definition,
                name: suggestion.name,
                instructions: suggestion.instructions,
                avatarSeed: suggestion.avatarSeed,
              },
              triggers: suggestion.triggers,
            }));
            setAppliedSuggestionId(suggestion.id);
            setShowErrors(false);
            setIncompleteTriggers(false);
            setTriggerResetKey(current => current + 1);
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        />
      )}
    </section>
  );
}
