import { apiCallProblem, isInternalTool, toolPresentation } from '@tulipfarm/conversations/tool-activity';
import type { ConversationMessage } from './conversation-api';

type Tool = ConversationMessage['tools'][number];

export function isHiddenTool(tool: Tool) {
  return tool.tool.startsWith('plans.') || (tool.tool.startsWith('skills.') && isInternalTool(tool.tool));
}

export function progressLabel(tool: Tool) {
  if (tool.tool.startsWith('plans.') || tool.presentation?.label === 'Used a tool') return null;
  if (tool.tool === 'web.search') return 'Searching the web';
  if (tool.tool === 'web.fetch') return 'Reading a web page';
  return tool.activity?.trim() || tool.presentation?.label || toolPresentation(tool.tool).label;
}

function failedDetail(tool: string) {
  if (tool === 'members.find')
    return 'Couldn’t look up people and teams. Nothing changed. See them on the Members and Teams pages, or ask again.';
  if (/^(tables|rows|schema)\./.test(tool))
    return 'Failed or interrupted. Check current rows before sending a new request.';
  return 'Failed or interrupted. Check whether anything changed before you ask again.';
}

export type Viewer = { admin?: boolean };

const tableAccessStep = 'Ask a workspace admin to grant it to you or your team in Members & teams, then ask again.';
const rowPermissions: [RegExp, string][] = [
  [/^rows\.create/, 'Create rows'],
  [/^rows\.update/, 'Update rows'],
  [/^rows\.delete/, 'Delete rows'],
  [/^rows\./, 'Read rows'],
];

const adminTableDenial =
  'This step was refused, and it didn’t change anything. Your admin role already includes full access to tables, so your role isn’t the cause. We don’t know the exact reason. Start a new chat and ask again.';

function deniedDetail(tool: string, { admin = false }: Viewer = {}) {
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

function webProblem(tool: Tool, viewer: Viewer) {
  if (tool.status === 'blocked') return deniedDetail(tool.tool, viewer);
  const widened = tool.web?.widened ? ' Search widened from 24 hours to seven days.' : '';
  return `Public web retrieval failed. Retry or paste the text.${widened}`;
}

function knowledgeProblem(tool: Tool, status: string) {
  if (status === 'blocked')
    return {
      label: tool.activityDetail ? 'Knowledge retrieval not run' : 'Knowledge access denied',
      detail:
        tool.activityDetail ??
        'Access denied. You can’t read this knowledge source. Ask whoever shares it, or a workspace admin, to give you access, then ask again.',
    };
  if (status === 'failed' || tool.knowledge?.status === 'failed')
    return {
      label: 'Knowledge retrieval failed',
      detail: 'The read failed. Send a new message to search again.',
    };
  if (tool.knowledge?.status === 'unavailable')
    return {
      label: 'Knowledge source unavailable',
      detail: 'The source is no longer available to you. Choose an available source in a new message.',
    };
  return null;
}

export type ToolProblem = {
  label: string;
  detail: string;
  blockingWorkflows?: NonNullable<Tool['blockingWorkflows']>;
};

export function toolProblem(tool: Tool, viewer: Viewer = {}): ToolProblem | null {
  if (tool.activityStatus === 'cancelled') return null;
  const status =
    tool.web?.status === 'failed' && tool.status !== 'blocked' ? 'failed' : (tool.activityStatus ?? tool.status);
  if (tool.tool === 'knowledge.retrieve') return knowledgeProblem(tool, status);
  const blockingWorkflows = tool.blockingWorkflows?.length ? { blockingWorkflows: tool.blockingWorkflows } : {};
  const web = tool.tool === 'web.search' || tool.tool === 'web.fetch';
  const label =
    web && status === 'failed'
      ? tool.tool === 'web.search'
        ? 'Web search failed'
        : 'Page read failed'
      : (tool.presentation?.label ?? (tool.activity || toolPresentation(tool.tool).label));
  if (status !== 'blocked' && status !== 'failed' && status !== 'unknown')
    return tool.blockingWorkflows?.length && tool.activityDetail
      ? { label, detail: tool.activityDetail, ...blockingWorkflows }
      : null;
  const detail =
    tool.activityDetail ??
    (web && status !== 'unknown'
      ? webProblem(tool, viewer)
      : tool.tool === 'api.request' && status === 'failed'
        ? apiCallProblem(tool.api && 'error' in tool.api ? tool.api.error : undefined)
        : status === 'blocked'
          ? deniedDetail(tool.tool, viewer)
          : status === 'failed'
            ? failedDetail(tool.tool)
            : 'The outcome is unconfirmed. Check the action status before requesting it again.');
  return {
    label: tool.api && 'httpStatus' in tool.api ? `${label} · ${tool.api.httpStatus}` : label,
    detail: detail ?? failedDetail(tool.tool),
    ...blockingWorkflows,
  };
}
