import { useState } from 'react';
import {
  BookOpenIcon,
  BotIcon,
  ChevronDownIcon,
  DatabaseIcon,
  GlobeIcon,
  MoreIcon,
  PlugIcon,
  ScrollTextIcon,
  WrenchIcon,
} from '@tulipfarm/icons';
import { agentToolRuntimeDescription, toolNameSchema } from '@tulipfarm/agents/contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { ChoiceGroup } from '@tulipfarm/sprout/field';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { toolLabels } from './labels';

export type ToolName = ReturnType<typeof toolNameSchema.parse>;

export const changingTools = new Set<ToolName>([
  'present.choice',
  'bud.preference.ask',
  'bud.preference.propose',
  'bud.name.set',
  'api.request',
  'coding.run',
  'secrets.request',
  'images.generate',
  'browser.act',
  'browser.handoff',
  'browser.signIn',
  'browser.upload',
  'skills.execute',
  'rows.create',
  'rows.update',
  'rows.delete',
  'rows.create.batch',
  'rows.update.batch',
  'agents.task.start',
  'github.personal.propose',
  'github.personal.execute',
  'google.propose',
  'google.execute',
  'slack.message.send',
  'slack.thread.reply',
  'slack.reaction.add',
  'slack.thread.react',
  'mcp.call',
  'atlassian.propose',
  'atlassian.execute',
  'execution.run',
  'tables.propose',
  'tables.import.paste',
  'tables.import.file',
  'agents.draft',
  'agents.archive',
  'agents.restore',
  'agents.delegate',
  'drafts.decide',
  'skills.draft',
  'skills.import',
  'skills.import.select',
  'skills.archive',
  'skills.restore',
  'workflows.retry',
  'workflows.start',
  'workflows.cancel',
  'workflows.draft',
  'workflows.archive',
  'workflows.restore',
  'projects.draft',
  'files.create',
  'files.rename',
  'files.move',
  'files.trash',
  'files.restore',
  'files.share',
  'knowledge.add',
  'knowledge.update',
  'knowledge.remove',
  'memory.edit',
  'memory.forget',
  'integrations.connect',
  'integrations.disconnect',
  'integrations.mcp.connect',
  'plans.create',
  'plans.pdf',
  'plans.update',
  'plans.claim',
  'plans.report',
  'plans.start',
  'followups.schedule',
  'followups.notify',
  'followups.cancel',
  'tasks.create',
  'tasks.update',
  'tasks.assign',
  'tasks.comment',
  'tasks.remind',
  'apps.create',
  'apps.files.write',
  'apps.files.delete',
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  'apps.preview.build',
  'apps.code.run',
  'apps.data.create',
  'apps.data.share',
  'apps.data.approve',
  'apps.data.revoke',
]);
export const suggestedTools: readonly ToolName[] = [
  'tables.list',
  'schema.inspect',
  'rows.list',
  'rows.get',
  'rows.summarize',
];

const apps = [
  { key: 'tables', label: 'Tables', prefixes: ['tables', 'schema', 'rows'] },
  { key: 'tasks', label: 'Tasks', prefixes: ['tasks'] },
  { key: 'workflows', label: 'Workflows', prefixes: ['workflows'] },
  { key: 'projects', label: 'Projects', prefixes: ['projects'] },
  { key: 'files', label: 'Files and members', prefixes: ['files', 'members'] },
  { key: 'knowledge', label: 'Knowledge and web', prefixes: ['knowledge', 'web'] },
  { key: 'memory', label: 'Memory', prefixes: ['memory'] },
  { key: 'skills', label: 'Skills', prefixes: ['skills'] },
  { key: 'agents', label: 'Other agents', prefixes: ['agents'] },
  { key: 'plans', label: 'Plans and follow-ups', prefixes: ['plans', 'followups'] },
  { key: 'apps', label: 'Apps', prefixes: ['apps'] },
  { key: 'slack', label: 'Slack', prefixes: ['slack'] },
  { key: 'google', label: 'Google Workspace', prefixes: ['google'] },
  { key: 'github', label: 'GitHub', prefixes: ['github'] },
  { key: 'atlassian', label: 'Atlassian', prefixes: ['atlassian'] },
  { key: 'mcp', label: 'MCP and integrations', prefixes: ['mcp', 'integrations'] },
  { key: 'browser', label: 'Browser', prefixes: ['browser'] },
] as const;

const appOf = (tool: ToolName) =>
  apps.find(app => (app.prefixes as readonly string[]).includes(tool.split('.')[0] ?? ''))?.key ?? 'other';
export const toolApps = [...apps, { key: 'other', label: 'Other actions', prefixes: [] }]
  .map(app => {
    const tools = toolNameSchema.options.filter(tool => appOf(tool) === app.key);
    return {
      key: app.key,
      label: app.label,
      read: tools.filter(tool => !changingTools.has(tool)),
      change: tools.filter(tool => changingTools.has(tool)),
    };
  })
  .filter(app => app.read.length + app.change.length > 0);

const option = (tool: ToolName) => ({
  value: tool,
  label: toolLabels[tool],
  description: agentToolRuntimeDescription(tool),
});

function ToolAppIcon({ app }: { app: string }) {
  if (app === 'slack' || app === 'google' || app === 'github') return <BrandIcon brand={app} size="inline" />;
  const Icon =
    app === 'tables'
      ? DatabaseIcon
      : app === 'knowledge'
        ? BookOpenIcon
        : app === 'skills'
          ? ScrollTextIcon
          : app === 'agents'
            ? BotIcon
            : app === 'mcp'
              ? PlugIcon
              : app === 'browser'
                ? GlobeIcon
                : WrenchIcon;
  return (
    <span className="shrink-0">
      <Icon aria-hidden="true" size={16} />
    </span>
  );
}

function CustomActions({
  app,
  value,
  disabled,
  error,
  searching,
  replace,
}: {
  app: (typeof toolApps)[number];
  value: readonly ToolName[];
  disabled: boolean;
  error: string | undefined;
  searching: boolean;
  replace: (tools: readonly ToolName[], next: readonly ToolName[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const forced = searching || !!error;
  return (
    <Collapsible open={forced || open} onOpenChange={setOpen}>
      {!forced && (
        <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
          Customize actions
          <ChevronDownIcon aria-hidden="true" className={open ? 'size-4 rotate-180' : 'size-4'} />
        </CollapsibleTrigger>
      )}
      <CollapsibleContent>
        <div className="grid gap-4 pt-2">
          {(['read', 'change'] as const).map(kind => {
            const tools = app[kind];
            if (!tools.length) return null;
            const selected = value.filter(tool => tools.includes(tool));
            return (
              <ChoiceGroup
                key={kind}
                type="checkbox"
                optional
                disabled={disabled}
                legend={kind === 'read' ? 'Read and inspect' : 'Create or change data'}
                warning={kind === 'change' ? 'Changes data' : undefined}
                error={selected.length ? error : undefined}
                options={tools.map(option)}
                value={selected}
                onValueChange={next => replace(tools, next)}
              />
            );
          })}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function AgentToolPicker({
  value,
  onChange,
  error,
  disabled,
  suggestions = true,
}: {
  value: readonly ToolName[];
  onChange: (tools: ToolName[], manuallyPicked?: readonly ToolName[]) => void;
  error: string | undefined;
  disabled: boolean;
  suggestions?: boolean;
}) {
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(true);
  const [presetError, setPresetError] = useState(false);
  const [open, setOpen] = useState(
    () =>
      new Set(
        toolApps.filter(app => [...app.read, ...app.change].some(tool => value.includes(tool))).map(app => app.key),
      ),
  );
  const missing = suggestedTools.filter(tool => !value.includes(tool));
  const toggle = (key: string, next: boolean) =>
    setOpen(current => {
      const copy = new Set(current);
      if (next) copy.add(key);
      else copy.delete(key);
      return copy;
    });
  const replace = (tools: readonly ToolName[], next: readonly ToolName[], preset = false) => {
    const selection = [
      ...value.filter(tool => !tools.includes(tool) || next.includes(tool)),
      ...next.filter(tool => !value.includes(tool)),
    ];
    if (preset && selection.length > 200) {
      setPresetError(true);
      return;
    }
    setPresetError(false);
    onChange(selection, preset ? next : next.filter(tool => !value.includes(tool)));
  };
  const matches = (tool: ToolName, app: string) =>
    (!!error && value.includes(tool)) ||
    `${app} ${toolLabels[tool]} ${agentToolRuntimeDescription(tool)}`
      .toLowerCase()
      .includes(search.trim().toLowerCase());
  const shown = toolApps.filter(app => [...app.read, ...app.change].some(tool => matches(tool, app.label)));
  const catalogOpen = adding || !!error;
  return (
    <div className="grid gap-4">
      {presetError && (
        <p role="alert" className="text-sm text-destructive">
          Choose no more than 200 actions.
        </p>
      )}
      {value.length ? (
        <ul aria-label="Chosen actions" className="grid divide-y rounded-lg border">
          {value.map(tool => (
            <li key={tool} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
              <span className="flex min-w-0 flex-1 basis-48 items-start gap-2.5">
                <ToolAppIcon app={appOf(tool)} />
                <span className="grid min-w-0 gap-0.5">
                  <span className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                    {toolLabels[tool]}
                    {changingTools.has(tool) && <Badge variant="warning">Changes data</Badge>}
                  </span>
                  <span className="text-xs text-muted-foreground">{agentToolRuntimeDescription(tool)}</span>
                </span>
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-label={`Remove ${toolLabels[tool]}`}
                onClick={() => onChange(value.filter(item => item !== tool))}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">
          No actions chosen. Without actions, the agent can only reply with text. Add the actions its job needs.
        </p>
      )}
      <Collapsible open={catalogOpen} onOpenChange={setAdding}>
        <div>
          <CollapsibleTrigger render={<Button variant="outline" disabled={!!error} />}>
            <MoreIcon size="md" aria-hidden="true" />
            {catalogOpen ? 'Hide more actions' : 'More actions'}
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <div className="mt-4 grid gap-4">
            {suggestions && (
              <section
                aria-labelledby="agent-suggested-actions-title"
                className="grid gap-3 rounded-lg border bg-muted/40 p-4"
              >
                <div className="grid gap-1">
                  <h3 id="agent-suggested-actions-title" className="text-sm font-medium text-foreground">
                    Suggested start: read tables
                  </h3>
                  <p className="text-sm text-muted-foreground">
                    These let the agent find tables, read their fields, and find, read, and total rows. They cannot
                    change data, and the agent only reaches the tables a manager allows when activating it. Add more
                    below only when the job needs them.
                  </p>
                </div>
                <ul aria-label="Suggested actions" className="flex flex-wrap gap-1.5">
                  {suggestedTools.map(tool => (
                    <li key={tool}>
                      <Badge variant={value.includes(tool) ? 'secondary' : 'outline'}>{toolLabels[tool]}</Badge>
                    </li>
                  ))}
                </ul>
                <div>
                  <Button
                    variant="outline"
                    disabled={disabled || !missing.length}
                    onClick={() => {
                      onChange([...value, ...missing]);
                      toggle('tables', true);
                    }}
                  >
                    {missing.length
                      ? `Add ${missing.length} suggested read action${missing.length === 1 ? '' : 's'}`
                      : 'Suggested actions added'}
                  </Button>
                </div>
              </section>
            )}
            <SearchField
              id="agent-action-search"
              label="Find actions"
              placeholder="Search apps and actions"
              value={search}
              maxLength={120}
              onChange={setSearch}
            />
            {!shown.length && (
              <div className="grid gap-2">
                <p className="text-sm text-muted-foreground">No actions match this search. Your selections are kept.</p>
                <div>
                  <Button variant="outline" onClick={() => setSearch('')}>
                    Clear search
                  </Button>
                </div>
              </div>
            )}
            <ul aria-label="Actions by app" className="grid divide-y rounded-lg border">
              {shown.map(app => {
                const tools = [...app.read, ...app.change];
                const selected = tools.filter(tool => value.includes(tool));
                const changing = selected.filter(tool => changingTools.has(tool)).length;
                const flagged = error && selected.length ? error : undefined;
                const expanded = open.has(app.key) || !!flagged || !!search.trim();
                const reads = app.read.filter(tool => matches(tool, app.label));
                const changes = app.change.filter(tool => matches(tool, app.label));
                return (
                  <li key={app.key}>
                    <section aria-label={`${app.label} actions`}>
                      <Collapsible open={expanded} onOpenChange={next => toggle(app.key, next)}>
                        <h3 id={`agent-tools-${app.key}`} className="grid">
                          <CollapsibleTrigger render={<Button variant="ghost" size="lg" />}>
                            <span className="flex min-w-0 flex-1 items-center gap-2.5">
                              <ToolAppIcon app={app.key} />
                              {app.label}
                            </span>
                            <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
                              <span>
                                {selected.length
                                  ? `${selected.length} of ${tools.length} selected${changing ? `, ${changing} change data` : ''}`
                                  : `${tools.length} available`}
                              </span>
                              <ChevronDownIcon
                                aria-hidden="true"
                                className={expanded ? 'size-4 rotate-180' : 'size-4'}
                              />
                            </span>
                          </CollapsibleTrigger>
                        </h3>
                        <CollapsibleContent keepMounted>
                          <div className="grid gap-4 px-3 pb-4 pt-1">
                            <div className="flex flex-wrap gap-2">
                              {app.read.length > 0 && (
                                <Button
                                  variant="outline"
                                  disabled={disabled}
                                  aria-label={`${app.label}: read only`}
                                  onClick={() => replace(tools, app.read, true)}
                                >
                                  Read only
                                </Button>
                              )}
                              {app.change.length > 0 && (
                                <Button
                                  variant="outline"
                                  disabled={disabled}
                                  aria-label={
                                    app.key === 'tables'
                                      ? 'Read and change rows'
                                      : `${app.label}: all actions, including actions that change data`
                                  }
                                  onClick={() => replace(tools, tools, true)}
                                >
                                  {app.key === 'tables' ? 'Read and change rows' : 'All actions'}
                                </Button>
                              )}
                            </div>
                            {app.key === 'tables' && app.change.length > 0 && (
                              <p className="text-sm text-muted-foreground">
                                In agent runs, row changes are saved right away without a review.
                              </p>
                            )}
                            <CustomActions
                              app={{ ...app, read: reads, change: changes }}
                              value={value}
                              disabled={disabled}
                              error={flagged}
                              searching={!!search.trim()}
                              replace={replace}
                            />
                          </div>
                        </CollapsibleContent>
                      </Collapsible>
                    </section>
                  </li>
                );
              })}
            </ul>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
