import { BookOpenIcon, DatabaseIcon, GlobeIcon, PlugIcon, SparkleIcon, UsersIcon } from '@tulipfarm/icons';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import type { ToolActivityItem } from '@tulipfarm/sprout/tool-activity';
import type { ConversationMessage } from './conversation-api';
import { apiCallProblem, isInternalTool, toolPresentation } from '@tulipfarm/conversations/tool-activity';
import { knowledgeToolActivityItem, knowledgeToolLabel } from './knowledge-activity';
import { BlockingWorkflows, StepNarration } from './step-details';
import { ExecutionDetails } from './execution-activity';

type Tool = ConversationMessage['tools'][number];

const googleApps: [RegExp, Brand][] = [
  [/calendar|meeting|event|schedule/i, 'google-calendar'],
  [/sheet|spreadsheet/i, 'google-sheets'],
  [/mail|inbox|email/i, 'gmail'],
  [/slide|presentation/i, 'google-slides'],
  [/form/i, 'google-forms'],
  [/doc/i, 'google-docs'],
  [/drive|file|folder/i, 'google-drive'],
];

function brandOf(tool: string, label: string): Brand | null {
  if (tool.startsWith('google.')) return googleApps.find(([pattern]) => pattern.test(label))?.[1] ?? 'google';
  if (tool.startsWith('slack.')) return 'slack';
  if (tool.startsWith('github.')) return 'github';
  if (tool.startsWith('atlassian.')) return /confluence|page|space/i.test(label) ? 'confluence' : 'jira';
  return null;
}

export function toolVisual(tool: string, brand?: Brand | null) {
  if (brand) return <BrandIcon brand={brand} size="inline" />;
  if (/^(tables|rows|schema)\./.test(tool)) return <DatabaseIcon size="sm" />;
  if (tool.startsWith('skills.')) return <BookOpenIcon size="sm" />;
  if (tool.startsWith('knowledge.')) return <BookOpenIcon size="sm" />;
  if (tool.startsWith('agents.')) return <UsersIcon size="sm" />;
  if (tool === 'web.fetch' || tool === 'files.read') return <BookOpenIcon size="sm" />;
  if (tool.startsWith('web.') || tool.startsWith('browser.') || tool === 'api.request') return <GlobeIcon size="sm" />;
  if (tool.startsWith('mcp.')) return <PlugIcon size="sm" />;
  return <SparkleIcon size="sm" />;
}

export function toolLabel(tool: Tool) {
  if (tool.tool === 'knowledge.retrieve') return knowledgeToolLabel(tool);
  if (tool.tool === 'web.search' || tool.tool === 'web.fetch') {
    const search = tool.tool === 'web.search';
    const status = tool.activityStatus ?? tool.status;
    if (status === 'failed' || tool.web?.status === 'failed') return search ? 'Web search failed' : 'Page read failed';
    if (status === 'running') return search ? 'Searching the web' : 'Reading a web page';
    if (status === 'completed') return search ? 'Searched the web' : 'Read a web page';
    return search ? 'Web search' : 'Page read';
  }
  const label = tool.presentation?.label ?? (tool.activity || toolPresentation(tool.tool).label);
  return tool.api && 'httpStatus' in tool.api ? `${label} · ${tool.api.httpStatus}` : label;
}

export function failedDetail(tool: string) {
  if (tool === 'members.find')
    return 'Couldn’t look up people and teams. Nothing changed. See them on the Members and Teams pages, or ask again.';
  if (/^(tables|rows|schema)\./.test(tool))
    return 'Failed or interrupted. Check current rows before sending a new request.';
  return 'Failed or interrupted. Check whether anything changed before you ask again.';
}

export type Viewer = { admin?: boolean; uncertain?: boolean };

const tableAccessStep = 'Ask a workspace admin to grant it to you or your team in Members & teams, then ask again.';
const rowPermissions: [RegExp, string][] = [
  [/^rows\.create/, 'Create rows'],
  [/^rows\.update/, 'Update rows'],
  [/^rows\.delete/, 'Delete rows'],
  [/^rows\./, 'Read rows'],
];

const adminTableDenial =
  'This step was refused, and it didn’t change anything. Your admin role already includes full access to tables, so your role isn’t the cause. We don’t know the exact reason. Start a new chat and ask again.';

export function deniedDetail(tool: string, { admin = false }: Viewer = {}) {
  if (admin && /^(tables|schema|rows)\./.test(tool)) return adminTableDenial;
  if (tool === 'files.read')
    return 'Access denied. You can’t open this file. Ask its owner to share it with you, then ask again.';
  if (admin)
    return 'This step was refused, so it wasn’t completed. We don’t know the exact reason. Start a new chat and ask again.';
  if (tool === 'tables.propose' || tool.startsWith('tables.import.'))
    return `Access denied. This change needs a table permission you don’t have, such as Create tables for the owning team, or Manage schema, Read rows, Create rows, Update rows or Delete rows on the table. ${tableAccessStep}`;
  const rows = rowPermissions.find(([pattern]) => pattern.test(tool))?.[1];
  if (rows) return `Access denied. This step needs ${rows} on the table. ${tableAccessStep}`;
  if (/^(tables|schema)\./.test(tool)) return `Access denied. This step needs access to the table. ${tableAccessStep}`;
  return 'This step was refused, so it wasn’t completed. We don’t know the exact reason, but it may be your access. Ask a workspace admin to check that you have the access this step needs. If you do, start a new chat and ask again.';
}

function webDetail(tool: Tool, viewer: Viewer) {
  if (tool.status === 'blocked') return deniedDetail(tool.tool, viewer);
  const widened = tool.web?.widened ? ' Search widened from 24 hours to seven days.' : '';
  if (tool.status === 'failed' || tool.web?.status === 'failed')
    return `Public web retrieval failed. Retry or paste the text.${widened}`;
  if (tool.web?.status === 'partial')
    return `Some retrieval failed. Available sources are shown; retry for missing coverage.${widened}`;
  if (tool.web?.status === 'empty')
    return tool.tool === 'web.search'
      ? `No usable results. Try a different search.${widened}`
      : 'No page content was returned. Retry or paste the text.';
  return widened.trim() || undefined;
}

export function visibleActivityTools(tools: Tool[]): Tool[] {
  return tools.filter(tool => !tool.tool.startsWith('skills.') || !isInternalTool(tool.tool));
}

const recovered = new Set(['completed', 'waiting']);

export function toolActivityItems(tools: Tool[], viewer: Viewer = {}): ToolActivityItem[] {
  const visible = visibleActivityTools(tools);
  const items = visible.map(tool => {
    const item = toolActivityItem(tool, viewer);
    return viewer.uncertain && (item.status === 'running' || item.status === 'queued')
      ? { ...item, status: 'unknown' as const, detail: "We couldn't confirm whether this step finished." }
      : item;
  });
  const retried = new Set<number>();
  const denied = new Set<number>();
  items.forEach((item, index) => {
    if (item.status !== 'blocked') return;
    const retry = items.findIndex(
      (later, at) => at > index && visible[at]?.tool === visible[index]?.tool && recovered.has(later.status),
    );
    if (retry === -1) return;
    denied.add(index);
    retried.add(retry);
  });
  return items.flatMap((item, index) =>
    denied.has(index)
      ? []
      : retried.has(index)
        ? [
            {
              ...item,
              detail: [item.detail, 'An earlier attempt was denied; this one went through.'].filter(Boolean).join(' '),
            },
          ]
        : [item],
  );
}

function toolActivityItem(tool: Tool, viewer: Viewer): ToolActivityItem {
  if (tool.tool === 'knowledge.retrieve') return knowledgeToolActivityItem(tool, toolVisual(tool.tool));
  const label = toolLabel(tool);
  const brand = tool.presentation ? tool.presentation.brand : brandOf(tool.tool, label);
  const status =
    tool.web?.status === 'failed' && tool.status !== 'blocked' ? 'failed' : (tool.activityStatus ?? tool.status);
  return {
    id: tool.id,
    label,
    status,
    visual: toolVisual(tool.tool, brand),
    detail: tool.activityDetail
      ? tool.activityDetail
      : tool.tool.startsWith('web.')
        ? webDetail(tool, viewer)
        : tool.tool === 'api.request' && status === 'failed'
          ? apiCallProblem(tool.api && 'error' in tool.api ? tool.api.error : undefined)
          : status === 'blocked'
            ? deniedDetail(tool.tool, viewer)
            : status === 'failed'
              ? failedDetail(tool.tool)
              : status === 'unknown'
                ? 'The outcome is unconfirmed. Check the action status before requesting it again.'
                : status === 'waiting'
                  ? tool.tool === 'api.request' || tool.tool === 'mcp.call'
                    ? 'Waiting for your approval.'
                    : 'Waiting for approval or another action. Review the action details below.'
                  : undefined,
    ...(tool.web
      ? { urls: tool.web.urls, failedUrls: tool.web.failedUrls, sources: tool.web.sources, query: tool.web.query }
      : {}),
    ...(tool.execution
      ? { details: <ExecutionDetails execution={tool.execution} narration={tool.narration ?? null} /> }
      : tool.blockingWorkflows?.length || tool.narration
        ? {
            details: (
              <div className="grid gap-1">
                {tool.blockingWorkflows?.length ? <BlockingWorkflows workflows={tool.blockingWorkflows} /> : null}
                {tool.narration && <StepNarration text={tool.narration} />}
              </div>
            ),
          }
        : {}),
  };
}
