import { useRef, useState } from 'react';
import { AddIcon, ChatIcon, CloseIcon, DeleteIcon } from '@tulipfarm/icons';
import { agentTriggerMinimumMinutes, unattendedTrigger, type AgentSetup } from '@tulipfarm/agents/setup-contracts';
import { triggerVariantSchema, type TriggerKind } from '@tulipfarm/workflows/contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { Disclosure } from '@/components/disclosure';
import { describeGitHubTrigger, type GitHubNames } from '@/features/workflows/definition-description';
import { intervalProblem, validateCron } from '@/features/workflows/calendar-schedule';
import { defaultTriggerBody, onceInPast, TriggerSettings } from '@/features/workflows/editor-controls';
import { githubNames, useRowTableNames, useWorkflowGitHubRepositories } from '@/features/workflows/queries';
import {
  GitHubSettings,
  GmailSettings,
  ProviderSettings,
  githubBody,
  type GitHubDraft,
} from '@/features/workflows/trigger-list';
import { triggerKindNames, triggerLine, type TriggerBody } from '@/features/workflows/triggers';
import { TriggerIcon } from '@/features/workflows/workflow-summary';

export type BuilderTrigger = AgentSetup['triggers'][number];

export const defaultTriggerPrompt = 'Run your instructions for this trigger.';

type DraftItem = {
  id: string;
  kind: TriggerKind;
  label: string;
  body: TriggerBody | null;
  github?: GitHubDraft;
  invalid?: string | undefined;
};

type TriggerOption = {
  kind: TriggerKind;
  title: string;
  subtitle: string;
  keywords: string;
};

const triggerGroups: { label: string; items: TriggerOption[] }[] = [
  {
    label: 'Schedules',
    items: [
      {
        kind: 'cron',
        title: 'On a schedule',
        subtitle: 'Daily, weekly, or cron',
        keywords: 'schedule cron daily weekly calendar time',
      },
      {
        kind: 'interval',
        title: 'Repeating interval',
        subtitle: 'Every N minutes or hours',
        keywords: 'repeat interval minutes hours polling',
      },
      {
        kind: 'once',
        title: 'Run once',
        subtitle: 'At a specific date and time',
        keywords: 'once one time date future reminder',
      },
    ],
  },
  {
    label: 'Apps & tables',
    items: [
      {
        kind: 'github',
        title: 'GitHub event',
        subtitle: 'Issue, pull request, or push',
        keywords: 'github issue pr pull request push repo',
      },
      {
        kind: 'gmail',
        title: 'Gmail message',
        subtitle: 'Matching incoming email',
        keywords: 'gmail email inbox message reply google',
      },
      {
        kind: 'row',
        title: 'Table row changed',
        subtitle: 'Record added or updated',
        keywords: 'table row record created updated database sheet',
      },
      {
        kind: 'record',
        title: 'Date on a table record',
        subtitle: 'When a date column arrives',
        keywords: 'record date column due reminder table',
      },
      {
        kind: 'provider',
        title: 'Connected app event',
        subtitle: 'Updates from an integration',
        keywords: 'provider integration app connected external',
      },
    ],
  },
  {
    label: 'Developer',
    items: [
      {
        kind: 'webhook',
        title: 'Incoming webhook',
        subtitle: 'When a service calls a URL',
        keywords: 'webhook http post url api external',
      },
      {
        kind: 'event',
        title: 'App event',
        subtitle: 'When a TulipFarm app emits an event',
        keywords: 'event custom app signal emit',
      },
    ],
  },
];

function draftOf(entry: BuilderTrigger): DraftItem {
  return {
    id: entry.id,
    kind: entry.trigger.kind,
    label: entry.label ?? '',
    body: entry.trigger,
    ...(entry.trigger.kind === 'github'
      ? { github: { repositories: entry.trigger.repositories, events: entry.trigger.events } }
      : {}),
  };
}

function toBuilderTrigger(item: DraftItem): BuilderTrigger | null {
  if (!item.body || item.invalid) return null;
  if (!triggerVariantSchema.safeParse(item.body).success) return null;
  return {
    id: item.id,
    trigger: item.body,
    ...(item.label.trim() ? { label: item.label.trim() } : {}),
  };
}

function itemProblem(item: DraftItem): string | null {
  if (item.invalid) return item.invalid;
  if (!item.body) return 'Finish the settings below to activate this trigger.';
  if (item.body.kind === 'interval') {
    const problem = intervalProblem(item.body.minutes, agentTriggerMinimumMinutes);
    if (problem) return problem;
  }
  if (item.body.kind === 'cron') {
    const { problem } = validateCron(item.body, agentTriggerMinimumMinutes);
    if (problem) return problem;
  }
  if (onceInPast(item.body)) return 'This time has passed. Choose a future time.';
  if (item.body.kind === 'event' && !/^[a-z][a-z0-9_]{0,47}$/.test(item.body.name))
    return 'Use lowercase letters, digits and underscores for the event name, starting with a letter.';
  return triggerVariantSchema.safeParse(item.body).success ? null : 'Check this trigger’s settings.';
}

function itemSummary(item: DraftItem, names: GitHubNames, tableNames: ReadonlyMap<string, string>) {
  if (!item.body) return `Configure ${triggerKindNames[item.kind].toLowerCase()} settings`;
  return item.body.kind === 'github' ? describeGitHubTrigger(item.body, names) : triggerLine(item.body, tableNames);
}

export function BuilderTriggers({
  workspaceId,
  value,
  prompt,
  onChange,
  onPromptChange,
  onIncompleteChange,
  disabled,
}: {
  workspaceId: string;
  value: BuilderTrigger[];
  prompt: string | undefined;
  onChange: (value: BuilderTrigger[]) => void;
  onPromptChange?: ((prompt: string | undefined) => void) | undefined;
  onIncompleteChange?: ((incomplete: boolean) => void) | undefined;
  disabled: boolean;
}) {
  const [items, setItems] = useState<DraftItem[]>(() => value.map(draftOf));
  const latestItems = useRef(items);
  const [open, setOpen] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const repositories = useWorkflowGitHubRepositories(
    workspaceId,
    items.some(item => item.kind === 'github'),
  );
  const repositoryList = repositories.state.kind === 'ready' ? repositories.state.data : [];
  const names = githubNames(repositoryList);
  const tableNames = useRowTableNames(workspaceId, items);
  const unattended = items.some(item => item.body && unattendedTrigger(item.body));
  const showCatalog = items.length === 0 || picking;
  const needle = query.trim().toLowerCase();
  const filteredGroups = triggerGroups
    .map(group => ({
      ...group,
      items: needle
        ? group.items.filter(
            item =>
              item.title.toLowerCase().includes(needle) ||
              item.subtitle.toLowerCase().includes(needle) ||
              item.keywords.includes(needle) ||
              group.label.toLowerCase().includes(needle),
          )
        : group.items,
    }))
    .filter(group => group.items.length > 0);

  const commit = (next: DraftItem[]) => {
    latestItems.current = next;
    setItems(next);
    const complete: BuilderTrigger[] = [];
    let incomplete = false;
    for (const item of next) {
      const problem = itemProblem(item);
      const parsed = problem ? null : toBuilderTrigger(item);
      if (parsed) complete.push(parsed);
      else incomplete = true;
    }
    onIncompleteChange?.(incomplete);
    onChange(complete);
  };

  const add = (kind: TriggerKind) => {
    const id = crypto.randomUUID();
    const next: DraftItem[] = [
      ...items,
      {
        id,
        kind,
        label: '',
        body: defaultTriggerBody(kind),
        ...(kind === 'github' ? { github: { repositories: [], events: [] } } : {}),
      },
    ];
    commit(next);
    setOpen(id);
    setPicking(false);
    setQuery('');
  };

  const update = (id: string, change: (item: DraftItem) => DraftItem) =>
    commit(latestItems.current.map(item => (item.id === id ? change(item) : item)));

  const remove = (id: string) => {
    const next = items.filter(item => item.id !== id);
    if (open === id) setOpen(null);
    commit(next);
  };

  return (
    <section aria-label="Triggers" className="grid min-w-0 gap-3 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Triggers</h2>
          <p className="text-xs text-muted-foreground">When this agent starts automatically</p>
        </div>
        {items.length > 0 && (
          <div className="shrink-0">
            <Button
              type="button"
              variant={picking ? 'ghost' : 'outline'}
              size="sm"
              state={
                disabled ? { kind: 'blocked', reason: 'Wait for the current request to finish.' } : { kind: 'ready' }
              }
              onClick={() => {
                setPicking(current => !current);
                setQuery('');
              }}
            >
              {picking ? (
                <>
                  <CloseIcon data-icon="inline-start" aria-hidden="true" />
                  Close
                </>
              ) : (
                <>
                  <AddIcon data-icon="inline-start" aria-hidden="true" />
                  Add
                </>
              )}
            </Button>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-background text-muted-foreground">
            <ChatIcon size="sm" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Direct chat</p>
            <p className="text-xs text-muted-foreground">Chat anytime in sidebar</p>
          </div>
        </div>
        <Badge variant="success">On</Badge>
      </div>

      {items.length > 0 && (
        <ol className="grid gap-2.5">
          {items.map(item => {
            const summary = itemSummary(item, names, tableNames);
            const title = triggerKindNames[item.kind];
            const issue = itemProblem(item);
            const expanded = open === item.id;
            return (
              <li key={item.id} className="overflow-hidden rounded-lg border border-border bg-background/60">
                <div className="grid grid-cols-1 gap-2 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0">
                        <TriggerIcon trigger={item} />
                      </span>
                      <span className="truncate text-sm font-medium text-foreground">{title}</span>
                      {issue && <Badge variant="warning">Needs setup</Badge>}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? 'Close' : 'Edit'} ${title}`}
                        disabled={disabled}
                        onClick={() => setOpen(expanded ? null : item.id)}
                      >
                        {expanded ? 'Done' : 'Edit'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost-destructive"
                        size="icon-xs"
                        aria-label={`Remove ${title}`}
                        disabled={disabled}
                        onClick={() => remove(item.id)}
                      >
                        <DeleteIcon size="xs" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                  {!expanded && <p className="text-xs leading-relaxed text-muted-foreground">{summary}</p>}
                  {expanded && (
                    <div className="grid gap-3 border-t border-border pt-3">
                      {item.kind === 'github' ? (
                        <GitHubSettings
                          read={repositories.state}
                          draft={item.github ?? { repositories: [], events: [] }}
                          disabled={disabled}
                          onChange={github =>
                            update(item.id, current => ({ ...current, github, body: githubBody(github) }))
                          }
                        />
                      ) : item.kind === 'provider' ? (
                        <ProviderSettings
                          workspaceId={workspaceId}
                          trigger={item.body?.kind === 'provider' ? item.body : null}
                          disabled={disabled}
                          onChange={body => update(item.id, current => ({ ...current, body }))}
                        />
                      ) : item.kind === 'gmail' ? (
                        <GmailSettings
                          workspaceId={workspaceId}
                          trigger={item.body?.kind === 'gmail' ? item.body : null}
                          disabled={disabled}
                          onChange={body => update(item.id, current => ({ ...current, body }))}
                          onValidityChange={(valid, reason) =>
                            update(item.id, current => ({ ...current, invalid: valid ? undefined : reason }))
                          }
                        />
                      ) : (
                        <TriggerSettings
                          workspaceId={workspaceId}
                          kind={item.kind}
                          minimumMinutes={agentTriggerMinimumMinutes}
                          trigger={item.body}
                          disabled={disabled}
                          onChange={body => update(item.id, current => ({ ...current, body }))}
                          onValidityChange={(valid, reason) =>
                            update(item.id, current => ({ ...current, invalid: valid ? undefined : reason }))
                          }
                        />
                      )}
                    </div>
                  )}
                </div>
                {issue && !(expanded && (item.kind === 'cron' || item.kind === 'interval')) && (
                  <p
                    role="alert"
                    className="border-t border-border bg-destructive/5 px-3 py-2 text-xs text-destructive"
                  >
                    {issue}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}

      {showCatalog && (
        <div className="grid min-w-0 gap-2.5 pt-1">
          <Input
            type="search"
            value={query}
            disabled={disabled}
            aria-label="Search triggers"
            placeholder="Search triggers…"
            onChange={event => setQuery(event.target.value)}
          />
          <div className="grid max-h-80 min-w-0 gap-3 overflow-x-hidden overflow-y-auto pr-0.5">
            {filteredGroups.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">No matching triggers.</p>
            ) : (
              filteredGroups.map(group => (
                <div key={group.label} className="grid min-w-0 gap-1.5">
                  <p className="text-xs font-medium text-muted-foreground">{group.label}</p>
                  <div className="grid min-w-0 gap-1.5">
                    {group.items.map(option => (
                      <div
                        key={option.kind}
                        className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <span className="shrink-0">
                            <TriggerIcon trigger={{ kind: option.kind }} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-foreground">{option.title}</p>
                            <p className="truncate text-xs text-muted-foreground">{option.subtitle}</p>
                          </div>
                        </div>
                        <div className="shrink-0">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={disabled}
                            aria-label={`Add ${option.title} trigger`}
                            onClick={() => add(option.kind)}
                          >
                            <AddIcon data-icon="inline-start" aria-hidden="true" />
                            Add
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {unattended && <p className="text-xs text-muted-foreground">Runs automatically using your workspace access.</p>}

      {items.length > 0 && onPromptChange && (
        <Disclosure title="Custom run prompt (optional)" defaultOpen={!!prompt?.trim()}>
          <Field
            id="agent-trigger-prompt"
            label="Task prompt"
            optional
            helper="Defaults to following the agent's instructions."
          >
            <Textarea
              rows={2}
              maxLength={8000}
              value={prompt ?? ''}
              placeholder={defaultTriggerPrompt}
              disabled={disabled}
              onChange={event => onPromptChange(event.target.value || undefined)}
            />
          </Field>
        </Disclosure>
      )}
    </section>
  );
}
