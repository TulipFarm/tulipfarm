import { useAutoReview } from '@/features/settings/use-auto-review';
import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Button, type ButtonState } from '@tulipfarm/sprout/button';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { ChoiceGroup, Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter, FormSection } from '@tulipfarm/sprout/form';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { webAgentDefinitionSchema } from './definition';
import { agentDraftErrors, agentDraftFooterError } from './draft';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { useTableWrite } from '@/features/tables/use-table-write';
import { useAgentChanges, useAgentCommand, useAgentPolicy } from './queries';
import { WriteFeedback, UnsavedChanges } from '@/features/tables/feedback';
import { AgentRead } from './feedback';
import { AgentModelPicker } from '@/features/models/agent-model-picker';
import { useModelCatalog } from '@/features/models/use-model-catalog';
import { modelName } from '@/features/models/model-name';
import { McpAgentPermissions } from '@/features/workspace-mcp/agent-permissions';
import { AgentSkillPicker, type SkillSelections } from './skill-picker';
import { AgentToolPicker, changingTools, type ToolName } from './tool-picker';
import type { agentApi, AgentCommand, AgentContext, AgentDetail, AgentInput } from './api';
import { activateRevision, needsActivationReview, type RevisionActivation } from './revision-activation';
import { RevisionReview } from './revision-review';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Label } from '@tulipfarm/sprout/label';
import { RadioGroup, RadioGroupItem } from '@tulipfarm/sprout/radio-group';
import { Switch } from '@tulipfarm/sprout/switch';
import { googleAutonomousWriteKinds, type GoogleAutonomousWriteKind } from '@tulipfarm/google-workspace/contracts';
import { GitHubRepositoryPicker } from '@/features/code-sessions/GitHubRepositoryPicker';
import { usePeople } from '@/features/models/subscription-sharing';
import { googleApi, type GoogleAccountSummary } from '@/lib/google-workspace';
import { apiOrigin } from '@/lib/auth';
import { AgentBrowserSettingsSection, browserSettings, parseBrowserSites } from './browser-settings';
import { AgentAvatarNameRow } from './agent-avatar-field';
import { Disclosure } from '@/components/disclosure';

const responseRules = [
  {
    value: 'tag',
    label: 'When tagged',
    description: 'Replies when someone mentions the agent, then follows that thread.',
  },
  {
    value: 'every-message',
    label: 'Every channel message',
    description: 'Replies to every new message in its channels.',
  },
] as const;
const commandStatus: Record<AgentCommand['status'], string> = {
  accepted: 'Agent saved.',
  preparing: 'Save queued. It continues if you leave this page.',
  conflict: 'Another save finished first. Your input is retained. Refresh the definition before trying again.',
  failed: 'The agent could not be saved. Review your settings or permissions and try again.',
};
const instructionLimit = 32000;

const googleAutonomousWriteLabels: Record<GoogleAutonomousWriteKind, string> = {
  'gmail.messages.send': 'Send Gmail messages and replies',
  'gmail.messages.modify': 'Modify Gmail labels and read status',
  'gmail.drafts.create': 'Create Gmail drafts',
  'gmail.drafts.update': 'Update Gmail drafts',
  'gmail.drafts.send': 'Send Gmail drafts',
  'calendar.events.create': 'Create Google Calendar events',
  'calendar.events.update': 'Update Google Calendar events',
};

type DefinitionDraft = {
  name: string;
  avatarSeed: string | undefined;
  instructions: string;
  tools: ToolName[];
  skills: SkillSelections;
  responseRule: 'tag' | 'every-message';
  modelFamilyId: string | undefined;
  browserSites: string;
  browserLogins: string[];
  defaultContext: string;
  defaultGitHubRepository: string;
  defaultTeamGitHubId: string;
  defaultTeamGitHubAllowWrites: boolean;
  defaultGoogleIntegrationId: string;
  defaultGoogleOwnership: 'personal' | 'shared';
  defaultGoogleAutonomousOps: GoogleAutonomousWriteKind[];
  defaultGoogleAllowedRecipients: string;
  escalationRules: string;
  escalationTargetKind: 'owner' | 'people' | 'team';
  escalationTargetMembershipIds: string[];
  escalationTargetTeamId: string;
};
function savedDraft(detail: AgentDetail | null): DefinitionDraft {
  const definition = detail?.definition;
  const defaults = definition?.defaults;
  const teamConn = defaults?.githubConnection?.kind === 'team' ? defaults.githubConnection : undefined;
  const googleConn = defaults?.googleConnection;
  const escalation = definition?.escalationPolicy;
  const escalationTargetKind: 'owner' | 'people' | 'team' = escalation?.targetMembershipIds?.length
    ? 'people'
    : escalation?.targetTeamId
      ? 'team'
      : 'owner';
  return {
    name: definition?.name ?? '',
    avatarSeed: definition?.avatarSeed,
    instructions: definition?.instructions ?? '',
    tools: definition?.tools ?? [],
    skills: definition?.skills ?? [],
    responseRule: definition?.responseRule ?? 'tag',
    modelFamilyId: definition?.modelFamilyId,
    browserSites: definition?.browser?.sites?.join('\n') ?? '',
    browserLogins: definition?.browser?.logins ?? [],
    defaultContext: defaults?.context ?? '',
    defaultGitHubRepository: defaults?.githubRepository ?? '',
    defaultTeamGitHubId: teamConn?.id ?? '',
    defaultTeamGitHubAllowWrites: teamConn?.allowWrites ?? false,
    defaultGoogleIntegrationId: googleConn?.integrationId ?? '',
    defaultGoogleOwnership: googleConn?.ownership ?? 'shared',
    defaultGoogleAutonomousOps: googleConn?.autonomousWrites?.allowedOperations ?? [],
    defaultGoogleAllowedRecipients: googleConn?.autonomousWrites?.allowedRecipients?.join('\n') ?? '',
    escalationRules: escalation?.rules ?? '',
    escalationTargetKind,
    escalationTargetMembershipIds: escalation?.targetMembershipIds ?? [],
    escalationTargetTeamId: escalation?.targetTeamId ?? '',
  };
}

export function AgentEditor({
  api,
  workspaceId,
  slug,
  id,
  context,
  detail,
  concealed,
  refresh,
  onAccepted,
  suggestedModel,
  section = 'all',
}: {
  api: ReturnType<typeof agentApi>;
  workspaceId: string;
  slug: string;
  id: string;
  context: AgentContext;
  detail: AgentDetail | null;
  concealed: boolean;
  refresh: () => Promise<void>;
  onAccepted?: ((receipt: AgentCommand) => void) | undefined;
  suggestedModel?: { id: string; at: number } | null | undefined;
  section?: 'basics' | 'advanced' | 'all' | undefined;
}) {
  const { auto } = useAutoReview(workspaceId);
  const [draft, setDraft] = useState(() => savedDraft(detail));
  const browsing = draft.tools.includes('browser.act');
  const appliedSuggestion = useRef<number | null>(null);
  useEffect(() => {
    if (!suggestedModel || appliedSuggestion.current === suggestedModel.at) return;
    appliedSuggestion.current = suggestedModel.at;
    setDraft(current => ({ ...current, modelFamilyId: suggestedModel.id }));
  }, [suggestedModel]);
  const [teamId, setTeamId] = useState(detail?.owningTeamId ?? 'personal');
  const [command, setCommand] = useState<AgentCommand | null>(null);
  const [finished, setFinished] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [parseFailed, setParseFailed] = useState(false);
  const [baseRevision, setBaseRevision] = useState(detail?.savedRevision ?? null);
  const [baseDraft, setBaseDraft] = useState(draft);
  const [live, setLive] = useState<Awaited<ReturnType<typeof activateRevision>> | null>(null);
  const [review, setReview] = useState<
    | { kind: 'save'; input: AgentInput; activation: Omit<RevisionActivation, 'savedRevision'> }
    | { kind: 'activate'; input: RevisionActivation }
    | null
  >(null);
  const activateAfterSave = useRef<Omit<RevisionActivation, 'savedRevision'> | null>(null);
  const canActivate = !!detail?.capabilities.includes('manage');
  const policy = useAgentPolicy(api, id, canActivate && !concealed);
  const policyFailed =
    policy.state.kind === 'error' ||
    policy.state.kind === 'unavailable' ||
    (policy.state.kind === 'ready' && !!policy.state.error);
  const combined =
    canActivate &&
    !!detail?.activations.length &&
    !policyFailed &&
    (policy.state.kind === 'loading' || (policy.state.kind === 'ready' && policy.state.data.enabled));
  const activation = useTableWrite(
    (input: RevisionActivation) => activateRevision(api, id, input),
    result => {
      setLive(result);
      void refresh();
    },
  );
  const handled = useRef<string | null>(null);
  const changed = useAgentChanges();
  const write = useTableWrite(
    (input: AgentInput) => api.save(id, input),
    value => {
      setCommand(value);
      setFinished(false);
    },
  );
  const needsPoll = !!command && command.status === 'preparing';
  const status = useAgentCommand(api, id, command, needsPoll && !concealed);
  const latestCommand = needsPoll ? (status.state.kind === 'ready' ? status.state.data : command) : command;
  const catalog = useModelCatalog(workspaceId);
  const familyName = (id: string) =>
    modelName(catalog.state.kind === 'ready' ? catalog.state.data.families : undefined, id);
  useEffect(() => {
    if (latestCommand?.status === 'accepted' && handled.current !== latestCommand.commandId) {
      handled.current = latestCommand.commandId;
      if (!needsPoll) void changed(id);
      setBaseRevision(latestCommand.savedRevision);
      setBaseDraft(draft);
      setFinished(true);
      const intent = activateAfterSave.current;
      activateAfterSave.current = null;
      if (intent && latestCommand.savedRevision)
        void activation.submit({ ...intent, savedRevision: latestCommand.savedRevision });
      if (onAccepted) onAccepted(latestCommand);
    }
  }, [latestCommand, needsPoll, changed, id, refresh, onAccepted, draft]);
  const update = (change: Partial<DefinitionDraft>) => setDraft(current => ({ ...current, ...change }));
  const continueEditing = () => {
    setCommand(null);
    setFinished(false);
    write.reset();
    activation.reset();
    setLive(null);
    void refresh();
  };
  const commandPending =
    needsPoll &&
    (status.state.kind === 'loading' || (status.state.kind === 'ready' && status.state.data.status === 'preparing'));
  const commandUnknown = needsPoll && (status.state.kind === 'error' || status.state.kind === 'unavailable');
  const changedElsewhere = !finished && baseRevision !== (detail?.savedRevision ?? null);
  const dirty =
    !finished && (JSON.stringify(draft) !== JSON.stringify(baseDraft) || (!detail && teamId !== 'personal'));
  useEffect(() => {
    if (!detail || !changedElsewhere || dirty || command || review || write.state.kind !== 'idle') return;
    const current = savedDraft(detail);
    setBaseDraft(current);
    setDraft(current);
    setBaseRevision(detail.savedRevision);
  }, [detail, changedElsewhere, dirty, command, review, write.state.kind]);
  const save: ButtonState =
    write.state.kind === 'sending' || commandPending || activation.state.kind === 'sending'
      ? { kind: 'busy' }
      : write.state.kind === 'uncertain' || commandUnknown || activation.state.kind === 'uncertain'
        ? { kind: 'blocked', reason: 'Check whether your last save went through before saving again.' }
        : changedElsewhere
          ? {
              kind: 'blocked',
              reason: 'A newer version was saved. Choose which text to keep.',
              fix: { kind: 'jump', label: 'Review the newer version', target: 'agent-newer-definition' },
            }
          : finished
            ? {
                kind: 'blocked',
                reason: 'Your changes are saved.',
                fix: { kind: 'action', label: 'Continue editing', onClick: continueEditing },
              }
            : { kind: 'ready' };
  const locked = save.kind !== 'ready';
  const errors = showErrors ? agentDraftErrors(draft) : {};
  const browserError = showErrors && browsing ? parseBrowserSites(draft.browserSites).error : undefined;
  if (concealed) return <UnsavedChanges dirty={dirty || write.state.kind === 'uncertain'} />;
  const team = context.teams.find(item => item.id === (detail?.owningTeamId ?? teamId));
  const changing = draft.tools.filter(tool => changingTools.has(tool)).length;
  const activationState: ButtonState =
    activation.state.kind === 'sending' || policy.state.kind === 'loading'
      ? { kind: 'busy' }
      : activation.state.kind === 'uncertain'
        ? { kind: 'blocked', reason: 'Could not confirm activation. Check status before activating again.' }
        : policy.state.kind !== 'ready' || policy.state.error
          ? {
              kind: 'blocked',
              reason: 'Execution settings could not load. Try again before saving.',
              fix: { kind: 'action', label: 'Try again', onClick: () => void policy.refresh() },
            }
          : policy.state.refreshing
            ? { kind: 'busy' }
            : !policy.state.data.enabled
              ? {
                  kind: 'blocked',
                  reason: 'Execution is off. Turn on Enable execution and save, then activate.',
                  fix: {
                    kind: 'link',
                    label: 'Go to Enable execution',
                    link: (
                      <Link
                        to="/$workspaceSlug/agents/$agentId"
                        params={{ workspaceSlug: slug, agentId: id }}
                        search={{ tab: 'execution' }}
                        hash="agent-enable-execution"
                      />
                    ),
                  },
                }
              : { kind: 'ready' };
  const notLive = !!detail && !detail.activations.some(item => item.revision === detail.definitionRevision);
  const currentLive = live && live.savedRevision === detail?.savedRevision ? live : null;
  const activatedText = currentLive ? `Saved and activated. ${currentLive.name} now uses these instructions.` : null;
  const saving = write.state.kind === 'sending' || commandPending;
  const activating = activation.state.kind === 'sending';
  const activationFailed = activation.state.kind === 'rejected';
  const activationUncertain = activation.state.kind === 'uncertain';
  const uncertainActivation = activation.state.kind === 'uncertain' ? activation.state.input : null;
  const savedText = detail?.activations.length
    ? 'Saved. Runs still use the active version.'
    : `Saved. ${detail?.name} does not run until you activate a version.`;
  const progressText = activating
    ? 'Activating…'
    : saving
      ? status.delayed
        ? 'Saving is taking longer than expected. Automatic checks have stopped.'
        : 'Saving…'
      : (activatedText ??
        (latestCommand && latestCommand.status === 'accepted'
          ? detail
            ? savedText
            : commandStatus[latestCommand.status]
          : null));
  const reviewSaved = combined && notLive && !dirty && (save.kind === 'ready' || (finished && activationFailed));
  const activationContext = () => {
    if (activationState.kind !== 'ready' || policy.state.kind !== 'ready') return null;
    return {
      requestId: crypto.randomUUID(),
      policyVersion: policy.state.data.version,
      activationIds: detail?.activations.map(item => item.id) ?? [],
      scope: detail?.activations[0]?.scope ?? policy.state.data.limits,
    };
  };
  async function checkActivation() {
    if (activation.state.kind === 'uncertain') {
      const input = activation.state.input;
      try {
        const current = await api.detail(id, AbortSignal.timeout(15000));
        if (
          current.savedRevision === input.savedRevision &&
          current.activations.some(
            item =>
              item.id === input.requestId &&
              item.revision === current.definitionRevision &&
              JSON.stringify(item.scope) === JSON.stringify(input.scope),
          )
        ) {
          setLive({ name: current.name, savedRevision: current.savedRevision, revision: current.definitionRevision });
          activation.reset();
        }
      } catch {}
    }
    await refresh();
  }

  function submit(): 'invalid' | undefined {
    if (reviewSaved && detail) {
      const next = activationContext();
      if (!next) return;
      const input = { ...next, savedRevision: detail.savedRevision };
      if (auto) void activation.submit(input);
      else setReview({ kind: 'activate', input });
      return;
    }
    if (locked) return;
    setParseFailed(false);
    if (Object.keys(agentDraftErrors(draft)).length || (browsing && parseBrowserSites(draft.browserSites).error)) {
      setShowErrors(true);
      return 'invalid';
    }
    setShowErrors(false);
    const {
      avatarSeed: _savedAvatarSeed,
      modelFamilyId: _savedFamily,
      browser: _savedBrowser,
      defaults: savedDefaults,
      escalationPolicy: savedEscalation,
      ...savedDefinition
    } = detail?.definition ?? {};
    const {
      avatarSeed,
      modelFamilyId,
      browserSites,
      browserLogins,
      defaultContext,
      defaultGitHubRepository,
      defaultTeamGitHubId,
      defaultTeamGitHubAllowWrites,
      defaultGoogleIntegrationId,
      defaultGoogleOwnership,
      defaultGoogleAutonomousOps,
      defaultGoogleAllowedRecipients,
      escalationRules,
      escalationTargetKind,
      escalationTargetMembershipIds,
      escalationTargetTeamId,
      ...definition
    } = draft;
    const browser = draft.tools.includes('browser.act') ? browserSettings(browserSites, browserLogins) : undefined;
    const trimmedContext = defaultContext.trim();
    const trimmedRepo = defaultGitHubRepository.trim();
    const trimmedTeamId = defaultTeamGitHubId.trim();
    const trimmedGoogleId = defaultGoogleIntegrationId.trim();
    const allowedRecipients = defaultGoogleAllowedRecipients
      .split(/[\n,]/)
      .map(entry => entry.trim())
      .filter(Boolean);
    const googleConnection = trimmedGoogleId
      ? {
          integrationId: trimmedGoogleId,
          ownership: defaultGoogleOwnership,
          ...(defaultGoogleAutonomousOps.length > 0
            ? {
                autonomousWrites: {
                  allowedOperations: defaultGoogleAutonomousOps,
                  ...(allowedRecipients.length > 0 ? { allowedRecipients } : {}),
                },
              }
            : {}),
        }
      : undefined;
    const savedKnowledgeSourceIds = savedDefaults?.knowledgeSourceIds;
    const defaults =
      trimmedContext || trimmedRepo || trimmedTeamId || googleConnection || savedKnowledgeSourceIds?.length
        ? {
            ...(trimmedContext ? { context: trimmedContext } : {}),
            ...(trimmedRepo ? { githubRepository: trimmedRepo } : {}),
            ...(trimmedTeamId
              ? {
                  githubConnection: {
                    kind: 'team' as const,
                    id: trimmedTeamId,
                    allowWrites: defaultTeamGitHubAllowWrites,
                  },
                }
              : {}),
            ...(googleConnection ? { googleConnection } : {}),
            ...(savedKnowledgeSourceIds?.length ? { knowledgeSourceIds: savedKnowledgeSourceIds } : {}),
          }
        : undefined;
    const trimmedEscalationRules = escalationRules.trim();
    const escalationPolicy = trimmedEscalationRules
      ? {
          rules: trimmedEscalationRules,
          minConfidence: savedEscalation?.minConfidence ?? 0.7,
          ...(escalationTargetKind === 'people' && escalationTargetMembershipIds.length > 0
            ? { targetMembershipIds: escalationTargetMembershipIds }
            : {}),
          ...(escalationTargetKind === 'team' && escalationTargetTeamId
            ? { targetTeamId: escalationTargetTeamId }
            : {}),
        }
      : undefined;
    const parsed = webAgentDefinitionSchema.safeParse({
      ...savedDefinition,
      ...definition,
      ...(avatarSeed ? { avatarSeed } : {}),
      ...(modelFamilyId === undefined ? {} : { modelFamilyId }),
      ...(browser ? { browser } : {}),
      ...(defaults ? { defaults } : {}),
      ...(escalationPolicy ? { escalationPolicy } : {}),
    });
    if (!parsed.success) {
      setParseFailed(true);
      return;
    }
    const input: AgentInput = {
      requestId: crypto.randomUUID(),
      expectedSoulRevision: context.currentSoulRevision,
      expectedSavedRevision: baseRevision,
      owningTeamId: detail ? detail.owningTeamId : teamId === 'personal' ? null : teamId,
      definition: parsed.data,
    };
    setLive(null);
    activation.reset();
    if (combined && detail) {
      const next = activationContext();
      if (!next) return;
      if (notLive || (!auto && needsActivationReview(detail.definition, parsed.data))) {
        setReview({ kind: 'save', input, activation: next });
        return;
      }
      activateAfterSave.current = next;
    } else activateAfterSave.current = null;
    void write.submit(input);
  }

  const hasDefaults =
    !!draft.defaultContext.trim() ||
    !!draft.defaultGitHubRepository.trim() ||
    !!draft.defaultTeamGitHubId.trim() ||
    !!draft.defaultGoogleIntegrationId.trim();
  const hasEscalation = !!draft.escalationRules.trim();
  const showBasics = section === 'basics' || section === 'all';
  const showAdvanced = section === 'advanced' || section === 'all';
  const basicsFields = (
    <>
      <AgentAvatarNameRow
        agentId={id}
        avatarSeed={draft.avatarSeed}
        name={draft.name}
        error={errors.name}
        disabled={locked}
        placeholder="Bill follow-up"
        onNameChange={name => update({ name })}
        onShuffleAvatar={avatarSeed => update({ avatarSeed })}
      />
      {!detail && (
        <Field
          id="agent-owner"
          label="Team placement"
          optional
          helper="Private to you when created. You can share it with people or teams later."
        >
          <Select
            value={teamId}
            onValueChange={value => {
              if (value) setTeamId(value);
            }}
          >
            <SelectTrigger>
              <SelectValue>{team?.name ?? 'Personal agent'}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="personal">Personal agent</SelectItem>
              {context.teams.map(item => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
      {section === 'basics' && (
        <AgentModelPicker
          workspaceId={workspaceId}
          value={draft.modelFamilyId}
          onChange={modelFamilyId => update({ modelFamilyId })}
          disabled={locked}
          compact
        />
      )}
      <Field
        id="agent-instructions"
        label="Instructions"
        required
        counter={`${draft.instructions.length.toLocaleString()} / ${instructionLimit.toLocaleString()}`}
        helper="Describe the job, what good work looks like, and when to ask a person."
        error={errors.instructions}
      >
        <Textarea
          value={draft.instructions}
          maxLength={instructionLimit}
          rows={10}
          onChange={event => update({ instructions: event.target.value })}
        />
      </Field>
    </>
  );
  const sections = (
    <>
      {showBasics &&
        (section === 'basics' ? (
          basicsFields
        ) : (
          <FormSection title="Agent" description="Name, avatar, and instructions for this agent.">
            {basicsFields}
          </FormSection>
        ))}
      {showAdvanced && (
        <>
          {section === 'all' && (
            <AgentModelPicker
              workspaceId={workspaceId}
              value={draft.modelFamilyId}
              onChange={modelFamilyId => update({ modelFamilyId })}
            />
          )}
          <AgentSkillPicker
            workspaceId={workspaceId}
            value={draft.skills}
            onChange={skills => update({ skills })}
            disabled={locked}
          />
          <FormSection
            title="Permitted actions"
            meta={`${draft.tools.length} selected`}
            description="What this agent may do when it runs. Each app lists actions that only read first, then actions that change data."
          >
            <AgentToolPicker
              value={draft.tools}
              error={errors.tools}
              disabled={locked}
              onChange={tools => update({ tools })}
            />
          </FormSection>
          {browsing && (
            <AgentBrowserSettingsSection
              workspaceId={workspaceId}
              sites={draft.browserSites}
              logins={draft.browserLogins}
              error={browserError}
              disabled={locked}
              onChange={update}
            />
          )}
          <div className="grid gap-3">
            <Disclosure title="Default context & connections" defaultOpen={hasDefaults}>
              <AgentDefaultsSection workspaceId={workspaceId} draft={draft} disabled={locked} onChange={update} />
            </Disclosure>
            <Disclosure title="Escalation & human check-ins" defaultOpen={hasEscalation}>
              <AgentEscalationSection workspaceId={workspaceId} draft={draft} disabled={locked} onChange={update} />
            </Disclosure>
            <Disclosure title="Slack response rule" defaultOpen={draft.responseRule === 'every-message'}>
              <FormSection
                title="Slack trigger"
                description="Choose which messages in attached Slack channels start this agent."
              >
                <ChoiceGroup
                  id="agent-slack-response"
                  type="radio"
                  layout="columns"
                  required
                  legend="When should Slack start this agent?"
                  options={responseRules}
                  value={draft.responseRule}
                  onValueChange={responseRule => update({ responseRule })}
                />
              </FormSection>
            </Disclosure>
          </div>
        </>
      )}
    </>
  );
  const footer = (
    <FormFooter
      layout={detail ? 'bar' : 'stack'}
      dirty={dirty}
      error={
        agentDraftFooterError(errors) ??
        (parseFailed ? 'Review the selected skills and actions, then save again.' : undefined)
      }
      submit={{
        label: 'Save',
        pendingLabel: activating ? 'Activating…' : 'Saving…',
        state: combined && (save.kind === 'ready' || reviewSaved) ? activationState : save,
      }}
      summary={
        detail && notLive ? (
          <p className="text-sm text-warning">
            {!canActivate
              ? 'A manager needs to activate this version.'
              : detail.activations.length
                ? 'This saved version is not active yet. Runs still use the earlier version.'
                : `No active version. ${detail.name} does not run until you activate one.`}
          </p>
        ) : undefined
      }
      note={
        activating
          ? 'Stay on this page until activation finishes.'
          : section === 'basics'
            ? 'This saves only the agent basics, model and instructions. Save changes in Model & tools separately.'
            : section === 'advanced'
              ? 'This saves only changes in Model & tools. Save the agent basics, model and instructions separately.'
              : auto
                ? 'Saving keeps the agent off until a manager turns it on.'
                : 'Saving keeps the agent off until a manager configures access and activates it.'
      }
      cancel={
        detail
          ? {
              kind: 'reset',
              label: 'Discard changes',
              onReset: () => {
                setDraft(savedDraft(detail));
                setShowErrors(false);
                setParseFailed(false);
              },
            }
          : {
              kind: 'leave',
              label: 'Cancel',
              link: <Link to="/$workspaceSlug/agents" params={{ workspaceSlug: slug }} />,
            }
      }
    >
      <WriteFeedback
        state={write.state.kind === 'sending' ? { kind: 'idle' } : write.state}
        checkStatus={() => void refresh()}
        retry={input => void write.submit(input)}
      />
      {saving || activating ? (
        <div role="status" aria-live="polite" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner size="sm" aria-hidden="true" />
          <span>{progressText}</span>
        </div>
      ) : (
        progressText && (
          <p role="status" className="text-sm">
            {progressText}
          </p>
        )
      )}
      {commandUnknown && (
        <AgentRead state={status.state} refresh={status.refresh}>
          {() => null}
        </AgentRead>
      )}
      {latestCommand && (latestCommand.status === 'conflict' || latestCommand.status === 'failed') && (
        <Alert variant="destructive">
          <AlertDescription>{commandStatus[latestCommand.status]}</AlertDescription>
          <Button variant="outline" onClick={continueEditing}>
            Continue editing
          </Button>
        </Alert>
      )}
      {canActivate && policyFailed && (
        <Alert variant="destructive">
          <AlertDescription>
            Execution settings could not load. You can still save. Your changes won’t go live.
          </AlertDescription>
          <Button variant="outline" onClick={() => void policy.refresh()}>
            Try again
          </Button>
        </Alert>
      )}
      {(needsPoll || commandUnknown) && (
        <div>
          <Button variant="outline" onClick={() => void status.refresh()}>
            Check save status
          </Button>
        </div>
      )}
      {(activationFailed || activationUncertain) && (
        <Alert variant="destructive">
          <AlertDescription>
            {activationUncertain
              ? 'Could not confirm activation. Check status before activating again.'
              : detail?.activations.length
                ? 'Saved, but not activated. Runs still use the earlier version. Try activating again.'
                : `No active version. ${detail?.name} does not run until you activate one.`}
          </AlertDescription>
        </Alert>
      )}
      {activation.state.kind === 'rejected' && (
        <p role="alert" className="text-sm">
          {activation.state.message}
        </p>
      )}
      {activationUncertain && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void checkActivation()}>
            Check activation status
          </Button>
          <Button variant="outline" onClick={() => uncertainActivation && void activation.submit(uncertainActivation)}>
            Retry same operation
          </Button>
        </div>
      )}
    </FormFooter>
  );
  const formId = section === 'advanced' ? 'agent-advanced-form' : 'agent-definition-form';
  return (
    <section aria-label="Agent editor" className="space-y-6">
      <RevisionReview
        workspaceId={workspaceId}
        formId={formId}
        definition={review?.kind === 'save' ? review.input.definition : review ? (detail?.definition ?? null) : null}
        scopes={
          detail?.activations.length
            ? detail.activations.map(activation => activation.scope)
            : [review?.kind === 'save' ? review.activation.scope : (review?.input.scope ?? [])]
        }
        close={() => setReview(null)}
        saved={review?.kind === 'activate'}
        confirm={() => {
          if (!review) return;
          if (review.kind === 'save') {
            activateAfterSave.current = review.activation;
            void write.submit(review.input);
          } else void activation.submit(review.input);
          setReview(null);
        }}
      />
      <UnsavedChanges dirty={dirty || write.state.kind === 'uncertain'} />
      <Form id={formId} disabled={locked} onSubmit={submit}>
        {detail ? (
          <div
            className={
              section === 'basics'
                ? 'grid min-w-0 gap-5 rounded-xl border border-border bg-card p-5 sm:p-6'
                : 'grid gap-6'
            }
          >
            {sections}
            {footer}
          </div>
        ) : (
          <div className="grid gap-6 lg:flex lg:items-start">
            <div className="grid min-w-0 flex-1 gap-6">{sections}</div>
            <aside
              aria-label="Agent summary"
              className="grid min-w-0 content-start gap-5 rounded-xl border bg-card p-4 lg:sticky lg:top-4 lg:w-68 lg:shrink-0"
            >
              <div className="flex min-w-0 items-center gap-3">
                <MonsterAvatar agentId={id} size={40} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">
                    {draft.name.trim() || 'Untitled agent'}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {team ? `Placed in ${team.name}` : 'Personal agent'}
                  </p>
                </div>
              </div>
              <dl className="space-y-2 text-sm">
                {[
                  ['Model', draft.modelFamilyId ? familyName(draft.modelFamilyId) : 'No preference'],
                  ['Skills', draft.skills.length ? String(draft.skills.length) : 'None'],
                  [
                    'Actions',
                    draft.tools.length ? `${draft.tools.length}${changing ? `, ${changing} change data` : ''}` : 'None',
                  ],
                  ['Slack', draft.responseRule === 'tag' ? 'When tagged' : 'Every message'],
                ].map(([term, value]) => (
                  <div key={term} className="flex min-w-0 justify-between gap-4">
                    <dt className="shrink-0 text-muted-foreground">{term}</dt>
                    <dd className="min-w-0 truncate text-right tabular-nums text-foreground">{value}</dd>
                  </div>
                ))}
              </dl>
              {footer}
            </aside>
          </div>
        )}
      </Form>
      {changedElsewhere && detail && (
        <section id="agent-newer-definition" aria-label="Newer saved definition" className="space-y-3 break-words">
          <h3 className="font-medium">Review the newer saved definition</h3>
          <p>{detail.definition.name}</p>
          <p className="whitespace-pre-wrap">{detail.definition.instructions}</p>
          <p>Tools: {detail.definition.tools.join(', ') || 'None'}</p>
          <p>
            Skills:{' '}
            {detail.definition.skills?.map(skill => `${skill.id} version ${skill.revision}`).join(', ') || 'None'}
          </p>
          <p>
            Model preference:{' '}
            {detail.definition.modelFamilyId ? familyName(detail.definition.modelFamilyId) : 'No saved preference'}
          </p>
          <p>Slack response rule: {detail.definition.responseRule ?? 'tag'}</p>
          <Button
            variant="outline"
            onClick={() => {
              setBaseRevision(detail.savedRevision);
              setBaseDraft(savedDraft(detail));
              setDraft(savedDraft(detail));
              setCommand(null);
              write.reset();
            }}
          >
            Use newer saved text
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              setBaseRevision(detail.savedRevision);
              setBaseDraft(savedDraft(detail));
              setCommand(null);
              write.reset();
            }}
          >
            Keep my text against this version
          </Button>
        </section>
      )}
      {detail && showAdvanced && (
        <Disclosure title="Custom MCP permissions">
          <McpAgentPermissions
            workspaceId={workspaceId}
            agentId={id}
            saveBlockedReason={
              changedElsewhere
                ? 'Choose which instruction text to keep first.'
                : save.kind === 'busy'
                  ? 'Wait for the instruction save to finish.'
                  : dirty
                    ? 'Save or discard your instruction changes first.'
                    : save.kind === 'blocked' && !finished
                      ? 'Check whether the instruction save went through first.'
                      : undefined
            }
            changed={refresh}
          />
        </Disclosure>
      )}
    </section>
  );
}

function AgentDefaultsSection({
  workspaceId,
  draft,
  disabled,
  onChange,
}: {
  workspaceId: string;
  draft: DefinitionDraft;
  disabled: boolean;
  onChange: (patch: Partial<DefinitionDraft>) => void;
}) {
  const { auto } = useAutoReview(workspaceId);
  const [teamConnections, setTeamConnections] = useState<Array<{ id: string; name: string }>>([]);
  const [googleAccounts, setGoogleAccounts] = useState<GoogleAccountSummary[]>([]);
  const [googleLoaded, setGoogleLoaded] = useState(false);

  const loadGoogleAccounts = () => {
    if (googleLoaded) return;
    setGoogleLoaded(true);
    googleApi
      .accounts(workspaceId)
      .then(result => {
        setGoogleAccounts(result.accounts);
      })
      .catch(() => {
        setGoogleLoaded(false);
      });
  };

  useEffect(() => {
    let active = true;
    fetch(`${apiOrigin}/v1/workspaces/${workspaceId}/integrations`, { credentials: 'include' })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!active || !data || !Array.isArray(data.integrations)) return;
        const github = (
          data.integrations as Array<{ id?: string; name?: string; provider?: string; enabled?: boolean }>
        )
          .filter(
            item => item.enabled !== false && item.id && item.name && (!item.provider || item.provider === 'github'),
          )
          .map(item => ({ id: item.id!, name: item.name! }));
        setTeamConnections(github);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [workspaceId]);

  useEffect(() => {
    if (!draft.defaultGoogleIntegrationId || googleLoaded) return;
    let active = true;
    googleApi
      .accounts(workspaceId)
      .then(result => {
        if (!active) return;
        setGoogleAccounts(result.accounts);
        setGoogleLoaded(true);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [workspaceId, draft.defaultGoogleIntegrationId, googleLoaded]);

  const selectedGoogle = googleAccounts.find(account => account.integrationId === draft.defaultGoogleIntegrationId);
  const toggleAutonomousOp = (op: GoogleAutonomousWriteKind, checked: boolean) => {
    const next = checked
      ? [...new Set([...draft.defaultGoogleAutonomousOps, op])]
      : draft.defaultGoogleAutonomousOps.filter(item => item !== op);
    onChange({ defaultGoogleAutonomousOps: next });
  };

  return (
    <FormSection
      title="Default context & connections"
      description="Give this agent default context, repository, and a team GitHub connection so teammates can run tasks without setting them every time."
    >
      <Field
        id="agent-default-context"
        label="Default context"
        optional
        helper="Background details this agent should know on every task (e.g. product conventions, target repos, or channels)."
      >
        <Textarea
          id="agent-default-context"
          rows={3}
          disabled={disabled}
          value={draft.defaultContext}
          placeholder="Example: Primary codebase is TulipFarm/tulipfarm. Use the team GitHub account for pull requests."
          onChange={e => onChange({ defaultContext: e.target.value })}
        />
      </Field>
      <Field
        id="agent-default-github-repo"
        label="Default GitHub repository"
        optional
        helper="Optional repository used automatically when a task does not specify one."
      >
        <GitHubRepositoryPicker
          id="agent-default-github-repo"
          workspaceId={workspaceId}
          value={draft.defaultGitHubRepository}
          onChange={nextRepo => onChange({ defaultGitHubRepository: nextRepo })}
          disabled={disabled}
          allowClear
          ariaLabel="Default GitHub repository"
          placeholder="None (choose per task)"
        />
      </Field>
      <Field
        id="agent-default-team-github"
        label="Default team GitHub connection"
        optional
        helper="Always use a shared team GitHub connection for this agent so teammates without a personal GitHub account can still run tasks."
      >
        <Select
          value={draft.defaultTeamGitHubId || '__none__'}
          disabled={disabled}
          onValueChange={next =>
            onChange({
              defaultTeamGitHubId: !next || next === '__none__' ? '' : next,
              ...(next === '__none__' ? { defaultTeamGitHubAllowWrites: false } : {}),
            })
          }
        >
          <SelectTrigger id="agent-default-team-github">
            <SelectValue>
              <span className="inline-flex items-center gap-2">
                <BrandIcon brand="github" size="inline" />
                <span>
                  {teamConnections.find(c => c.id === draft.defaultTeamGitHubId)?.name ??
                    "None (ask per task or use member's account)"}
                </span>
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__none__">None (ask per task or use member&apos;s account)</SelectItem>
            {teamConnections.map(conn => (
              <SelectItem key={conn.id} value={conn.id}>
                <span className="inline-flex items-center gap-2">
                  <BrandIcon brand="github" size="inline" />
                  <span>Team: {conn.name}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {draft.defaultTeamGitHubId && (
        <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
          <div className="space-y-0.5">
            <p className="text-sm font-medium">Allow commits, pushes, and pull requests</p>
            <p className="text-xs text-muted-foreground">
              Let this agent push branches and open PRs using the selected team GitHub connection on behalf of any
              teammate.
            </p>
          </div>
          <Switch
            checked={draft.defaultTeamGitHubAllowWrites}
            disabled={disabled}
            aria-label="Allow commits, pushes, and pull requests with team GitHub connection"
            onCheckedChange={checked => onChange({ defaultTeamGitHubAllowWrites: checked })}
          />
        </div>
      )}
      <Field
        id="agent-default-google"
        label="Default Google Workspace account"
        optional
        helper="Bind a personal or shared Gmail and Calendar account so this agent can read and act on it automatically."
      >
        <Select
          value={draft.defaultGoogleIntegrationId || '__none__'}
          disabled={disabled}
          onOpenChange={open => {
            if (open) loadGoogleAccounts();
          }}
          onValueChange={next => {
            if (!next || next === '__none__') {
              onChange({
                defaultGoogleIntegrationId: '',
                defaultGoogleAutonomousOps: [],
                defaultGoogleAllowedRecipients: '',
              });
              return;
            }
            const account = googleAccounts.find(item => item.integrationId === next);
            onChange({
              defaultGoogleIntegrationId: next,
              defaultGoogleOwnership: account?.ownership ?? 'shared',
            });
          }}
        >
          <SelectTrigger id="agent-default-google">
            <SelectValue>
              {selectedGoogle
                ? `${selectedGoogle.email ?? 'Google account'} (${selectedGoogle.ownership === 'shared' ? 'Shared' : 'Personal'})`
                : draft.defaultGoogleIntegrationId
                  ? 'Connected Google account (unavailable)'
                  : "None (use member's own Google account)"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__none__">None (use member&apos;s own Google account)</SelectItem>
            {googleAccounts.map(account => (
              <SelectItem key={account.integrationId} value={account.integrationId}>
                {account.email ?? 'Google account'} ({account.ownership === 'shared' ? 'Shared' : 'Personal'})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {draft.defaultGoogleIntegrationId && (
        <div className="space-y-4 rounded-lg border border-border p-3">
          <fieldset disabled={disabled} className="space-y-2">
            <legend className="text-sm font-medium">
              {auto ? 'Google actions without approval' : 'Autonomous Google actions (no approval prompt)'}
            </legend>
            <p className="text-xs text-muted-foreground">
              {auto
                ? 'This workspace uses Auto, so agents do not ask before any allowed action. These choices apply if the workspace switches to Ask.'
                : 'Checked actions run automatically on this account. Unchecked write actions still ask for approval.'}
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {googleAutonomousWriteKinds.map(op => (
                <div key={op} className="flex items-center gap-2">
                  <Checkbox
                    id={`agent-google-op-${op}`}
                    checked={draft.defaultGoogleAutonomousOps.includes(op)}
                    onCheckedChange={checked => toggleAutonomousOp(op, checked === true)}
                  />
                  <Label htmlFor={`agent-google-op-${op}`}>{googleAutonomousWriteLabels[op]}</Label>
                </div>
              ))}
            </div>
          </fieldset>
          {draft.defaultGoogleAutonomousOps.length > 0 && (
            <Field
              id="agent-google-allowed-recipients"
              label="Allowed recipients"
              optional
              helper="Optional safety allowlist (one email or @domain.com per line). Leave blank to allow any recipient."
            >
              <Textarea
                id="agent-google-allowed-recipients"
                rows={3}
                disabled={disabled}
                value={draft.defaultGoogleAllowedRecipients}
                placeholder={'verifier@example.com\n@company.com'}
                onChange={e => onChange({ defaultGoogleAllowedRecipients: e.target.value })}
              />
            </Field>
          )}
        </div>
      )}
    </FormSection>
  );
}

function EscalationTargetPicker({
  workspaceId,
  kind,
  selectedMembershipIds,
  selectedTeamId,
  disabled,
  onChange,
}: {
  workspaceId: string;
  kind: 'people' | 'team';
  selectedMembershipIds: string[];
  selectedTeamId: string;
  disabled: boolean;
  onChange: (patch: Partial<DefinitionDraft>) => void;
}) {
  const people = usePeople(workspaceId);
  const toggleMember = (memberId: string, checked: boolean) => {
    const next = checked
      ? [...new Set([...selectedMembershipIds, memberId])]
      : selectedMembershipIds.filter(id => id !== memberId);
    onChange({ escalationTargetMembershipIds: next });
  };
  if (kind === 'people') {
    return (
      <fieldset disabled={disabled} className="space-y-2">
        <legend className="text-xs font-medium text-muted-foreground">Choose people</legend>
        {people.members.length === 0 ? (
          <p className="text-xs text-muted-foreground">Loading workspace members...</p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {people.members.map(member => (
              <div key={member.id} className="flex items-center gap-2">
                <Checkbox
                  id={`escalation-member-${member.id}`}
                  checked={selectedMembershipIds.includes(member.id)}
                  onCheckedChange={checked => toggleMember(member.id, checked === true)}
                />
                <Label htmlFor={`escalation-member-${member.id}`}>{member.name}</Label>
              </div>
            ))}
          </div>
        )}
      </fieldset>
    );
  }
  return (
    <Field id="escalation-team-select" label="Team" required>
      <Select
        value={selectedTeamId || '__none__'}
        disabled={disabled}
        onValueChange={next => onChange({ escalationTargetTeamId: !next || next === '__none__' ? '' : next })}
      >
        <SelectTrigger id="escalation-team-select">
          <SelectValue>{people.teams.find(team => team.id === selectedTeamId)?.name ?? 'Choose a team'}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__none__">Choose a team</SelectItem>
          {people.teams.map(team => (
            <SelectItem key={team.id} value={team.id}>
              {team.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

function AgentEscalationSection({
  workspaceId,
  draft,
  disabled,
  onChange,
}: {
  workspaceId: string;
  draft: DefinitionDraft;
  disabled: boolean;
  onChange: (patch: Partial<DefinitionDraft>) => void;
}) {
  return (
    <FormSection
      title="Escalation & human check-ins"
      description="Pause a run and ask people in the Inbox when the agent needs a decision, such as choosing a meeting time."
    >
      <Field
        id="agent-escalation-rules"
        label="When to escalate"
        optional
        helper="Plain-English rules for when this agent should pause and ask a person before continuing."
      >
        <Textarea
          id="agent-escalation-rules"
          rows={3}
          disabled={disabled}
          value={draft.escalationRules}
          placeholder="Example: Before booking a customer call, ask the founders to pick a suitable timeslot."
          onChange={e => onChange({ escalationRules: e.target.value })}
        />
      </Field>
      {draft.escalationRules.trim().length > 0 && (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <fieldset disabled={disabled} className="space-y-2">
            <legend className="text-sm font-medium">Who receives escalations</legend>
            <RadioGroup
              value={draft.escalationTargetKind}
              onValueChange={value => {
                if (value === 'owner' || value === 'people' || value === 'team') {
                  onChange({ escalationTargetKind: value });
                }
              }}
            >
              <div className="flex items-center gap-2">
                <RadioGroupItem id="escalation-target-owner" value="owner" />
                <Label htmlFor="escalation-target-owner">Task owner only</Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem id="escalation-target-people" value="people" />
                <Label htmlFor="escalation-target-people">Specific people (first responder resumes the task)</Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem id="escalation-target-team" value="team" />
                <Label htmlFor="escalation-target-team">A team (first responder resumes the task)</Label>
              </div>
            </RadioGroup>
          </fieldset>
          {draft.escalationTargetKind !== 'owner' && (
            <EscalationTargetPicker
              workspaceId={workspaceId}
              kind={draft.escalationTargetKind}
              selectedMembershipIds={draft.escalationTargetMembershipIds}
              selectedTeamId={draft.escalationTargetTeamId}
              disabled={disabled}
              onChange={onChange}
            />
          )}
        </div>
      )}
    </FormSection>
  );
}
