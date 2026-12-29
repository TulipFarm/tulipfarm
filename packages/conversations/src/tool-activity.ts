import { z } from 'zod';
import { googleToolActivity } from './google-tool-activity.ts';

export const workflowReferenceSchema = z.object({ workflowId: z.uuid(), revision: z.uuid(), name: z.string() });
export const appReferenceSchema = z.object({
  appId: z.uuid(),
  slug: z.string(),
  title: z.string(),
  kind: z.enum(['public', 'private']).optional(),
  buildStatus: z.enum(['queued', 'running', 'succeeded', 'failed']).optional(),
  published: z.boolean().optional(),
  liveUrl: z.string().optional(),
});
export const legacyToolNames: Record<string, string> = {
  'resources.v2.list': 'tables.definitions',
  'records.v2.list': 'rows.page',
};
export function currentToolName(tool: string) {
  return legacyToolNames[tool] ?? tool;
}
export function renameLegacyToolCall(value: unknown) {
  return value &&
    typeof value === 'object' &&
    'tool' in value &&
    typeof value.tool === 'string' &&
    value.tool in legacyToolNames
    ? { ...value, tool: legacyToolNames[value.tool] }
    : value;
}
export const toolActivityLabels = {
  'bud.preference.ask': 'Asking about your preferences',
  'bud.preference.propose': 'Suggesting a preference',
  'bud.name.set': 'Changing the assistant’s name',
  'present.choice': 'Asking you to choose',
  'secrets.request': 'Asking you for a secret',
  'secrets.list': 'Checking secrets in this chat',
  'tables.list': 'Listing business tables',
  'tables.definitions': 'Listing business tables',
  'tables.propose': 'Preparing table changes for review',
  'tables.import.attachments': 'Listing attachments available for import',
  'tables.import.file': 'Preparing a file for import',
  'tables.import.paste': 'Preparing table changes for review',
  'rows.list': 'Listing rows',
  'rows.page': 'Listing rows',
  'rows.summarize': 'Summarizing rows',
  'rows.classify': 'Classifying rows',
  'rows.resolveReference': 'Looking up linked rows',
  'rows.reverse': 'Reading reverse relationship links',
  'rows.get': 'Reading a row',
  'rows.create': 'Creating a row',
  'rows.create.batch': 'Creating rows',
  'rows.update': 'Updating a row',
  'rows.update.batch': 'Updating rows',
  'rows.delete': 'Deleting a row',
  'schema.context': 'Checking table authoring permissions',
  'schema.inspect': 'Inspecting table fields',
  'schema.status': 'Checking table publication',
  'agents.list': 'Listing agents',
  'agents.read': 'Reading agent instructions',
  'agents.context': 'Checking agent authoring permissions',
  'agents.draft': 'Preparing agent instructions for review',
  'drafts.decide': 'Applying confirmed draft',
  'agents.status': 'Checking whether agent instructions were saved',
  'agents.runs': 'Listing recent agent runs',
  'agents.run': 'Inspecting an agent run',
  'agents.task.start': 'Delegating work to an agent',
  'agents.delegate': 'Running sub-agents',
  'agents.task.read': 'Checking delegated task progress',
  'plans.create': 'Planning the work',
  'plans.read': 'Checking plan progress',
  'plans.pdf': 'Saving the plan as a PDF',
  'plans.update': 'Updating the plan',
  'plans.start': 'Starting the plan',
  'plans.claim': 'Starting a plan task',
  'plans.report': 'Recording checked plan results',
  'skills.list': 'Checking available procedures',
  'skills.read': 'Reading a procedure',
  'skills.workspace': 'Listing reviewed workspace skills',
  'skills.draft': 'Preparing a workspace skill for review',
  'skills.workspace.read': 'Reading a workspace skill',
  'skills.load': 'Loading a reviewed workspace skill',
  'skills.files.read': 'Reading a skill resource',
  'skills.execute': 'Running an isolated skill script',
  'execution.run': 'Running code in an isolated machine',
  'coding.run': 'Running a coding agent on a repository',
  'skills.import': 'Preparing skill packages from a link',
  'skills.import.status': 'Checking a skill package review',
  'skills.import.select': 'Preparing selected skills for safety review',
  'workflows.list': 'Listing workflows',
  'workflows.read': 'Reading a workflow',
  'workflows.runs': 'Listing workflow runs',
  'workflows.run': 'Reading a workflow run',
  'workflows.providers': 'Reading connected workflow sources',
  'workflows.draft': 'Preparing a workflow for review',
  'workflows.archive': 'Preparing workflows to archive',
  'workflows.restore': 'Preparing workflows to restore',
  'workflows.retry': 'Preparing workflow runs to retry',
  'workflows.start': 'Preparing a workflow run to start',
  'workflows.cancel': 'Preparing workflow runs to cancel',
  'projects.list': 'Listing projects',
  'projects.read': 'Reading a project',
  'projects.draft': 'Preparing a project for review',
  'agents.archive': 'Preparing agents to archive',
  'agents.restore': 'Preparing agents to restore',
  'skills.archive': 'Preparing skills to archive',
  'skills.restore': 'Preparing skills to restore',
  'web.search': 'Searching the web',
  'knowledge.search': 'Searching knowledge',
  'knowledge.read': 'Reading a knowledge source',
  'knowledge.retrieve': 'Reading knowledge sources',
  'knowledge.list': 'Looking through your Knowledge',
  'knowledge.sources': 'Checking Knowledge connector status',
  'knowledge.add': 'Adding to Knowledge',
  'knowledge.update': 'Updating Knowledge',
  'knowledge.remove': 'Removing from Knowledge',
  'memory.read': 'Reading your memory',
  'memory.edit': 'Updating memory',
  'memory.forget': 'Forgetting part of your memory',
  'integrations.list': 'Checking your connected accounts',
  'integrations.connect': 'Preparing a card to connect an app',
  'integrations.disconnect': 'Preparing a card to disconnect an account',
  'integrations.mcp.search': 'Searching the MCP registry',
  'integrations.mcp.connect': 'Preparing a card to connect an MCP server',
  'web.fetch': 'Reading a web page',
  'api.request': 'Calling an API',
  'browser.act': 'Using the browser',
  'browser.handoff': 'Asking you to do a step in the browser',
  'browser.signIn': 'Signing in to a site',
  'browser.upload': 'Uploading a file in the browser',
  'packages.inspect': 'Inspecting a system package',
  'conversation.messages.read': 'Rereading an earlier message',
  'files.read': 'Reading a file',
  'files.list': 'Looking through Files',
  'files.rename': 'Preparing a rename for review',
  'files.move': 'Preparing a move for review',
  'files.trash': 'Preparing files to move to Trash',
  'files.restore': 'Preparing files to restore from Trash',
  'files.share': 'Preparing a share for review',
  'members.find': 'Finding people and teams',
  'files.create': 'Saving a file to Files',
  'images.generate': 'Generating images',
  'slack.resolve': 'Finding a Slack channel or person',
  'slack.message.send': 'Sending a Slack message',
  'slack.thread.reply': 'Replying to a Slack thread',
  'slack.reaction.add': 'Adding a Slack reaction',
  'slack.thread.react': 'Reacting in the Slack thread',
  'slack.member.notify': 'Sending a Slack DM',
  'followups.schedule': 'Scheduling a follow-up',
  'followups.notify': 'Setting up a notification',
  'followups.list': 'Listing follow-ups',
  'followups.cancel': 'Cancelling a follow-up',
  'tasks.list': 'Listing tasks',
  'tasks.get': 'Reading a task',
  'tasks.create': 'Creating a task',
  'tasks.update': 'Updating a task',
  'tasks.assign': 'Assigning a task',
  'tasks.comment': 'Commenting on a task',
  'tasks.remind': 'Setting a task reminder',
  'apps.list': 'Listing apps',
  'apps.create': 'Creating an app',
  'apps.status': 'Checking the app',
  'apps.builds': 'Checking app build history',
  'apps.files.list': 'Listing app files',
  'apps.files.read': 'Reading an app file',
  'apps.files.write': 'Editing an app file',
  'apps.files.delete': 'Deleting an app file',
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  'apps.preview.build': 'Building the app',
  'apps.code.run': 'Coding the app',
  'apps.data.list': "Checking the app's data access",
  'apps.data.create': 'Creating a data view',
  'apps.data.share': 'Sharing data with the app',
  'apps.data.approve': "Approving the app's data access",
  'apps.data.revoke': "Stopping the app's data access",
  'github.issue.read': 'Reading a GitHub issue',
  'github.personal.account': 'Checking available GitHub accounts',
  'github.investigation.account': 'Choosing a private GitHub investigation source',
  'github.investigation.repositories': 'Finding permitted GitHub repositories',
  'github.investigation.read': 'Reading GitHub investigation evidence',
  'github.personal.read': 'Reading GitHub information',
  'github.personal.download': 'Preparing a GitHub download',
  'github.personal.propose': 'Preparing GitHub changes for review',
  'github.personal.execute': 'Executing approved GitHub changes',
  'google.read': 'Reading Google Workspace information',
  'google.propose': 'Preparing a Google action for review',
  'google.status': 'Checking a Google action approval and outcome',
  'google.execute': 'Executing an approved Google action',
  'atlassian.sources': 'Listing connected Jira, Confluence, and Trello sources',
  'atlassian.read': 'Reading a connected Atlassian source',
  'atlassian.propose': 'Preparing an Atlassian action for review',
  'atlassian.proposal': 'Checking an Atlassian action approval and outcome',
  'atlassian.execute': 'Executing an approved Atlassian action',
  'mcp.search': 'Finding tools in connected apps',
  'mcp.describe': 'Inspecting a connected app tool',
  'mcp.call': 'Calling a connected app tool',
};

const internalTools = new Set([
  'skills.list',
  'skills.read',
  'skills.workspace',
  'skills.workspace.read',
  'skills.load',
  'skills.files.read',
  'skills.import.status',
  'schema.context',
  'schema.inspect',
  'schema.status',
  'agents.context',
  'agents.status',
  'google.status',
  'atlassian.proposal',
  'tables.list',
  'tables.definitions',
  'agents.list',
  'agents.read',
  'agents.task.read',
  'plans.read',
  'conversation.messages.read',
  'mcp.search',
  'mcp.describe',
]);
export function isInternalTool(tool: string) {
  return internalTools.has(currentToolName(tool));
}

const toolAreaNames: Record<string, string> = {
  tables: 'Tables',
  rows: 'Tables',
  schema: 'Tables',
  tasks: 'Tasks',
  knowledge: 'Knowledge',
  web: 'Web search',
  api: 'APIs',
  files: 'Files',
  images: 'Images',
  execution: 'Code',
  skills: 'Skills',
  agents: 'Agents',
  plans: 'Plans',
  workflows: 'Workflows',
  conversation: 'Chat history',
  bud: 'Preferences',
  memory: 'Memory',
  present: 'Choices',
  slack: 'Slack',
  github: 'GitHub',
  google: 'Google Workspace',
  atlassian: 'Atlassian',
  mcp: 'Connected apps',
};
export function toolDisplayName(tool: string) {
  return toolAreaNames[currentToolName(tool).split('.')[0] ?? ''] ?? 'a tool';
}

export const toolBrandSchema = z.enum([
  'google',
  'gmail',
  'google-calendar',
  'google-drive',
  'google-sheets',
  'google-docs',
  'google-slides',
  'slack',
  'github',
  'jira',
  'confluence',
  'trello',
]);
export const toolPresentationSchema = z.object({
  label: z.string().min(1).max(240),
  brand: toolBrandSchema.nullable(),
});
export type ToolPresentation = z.infer<typeof toolPresentationSchema>;
export const activityStatusSchema = z.enum([
  'queued',
  'running',
  'waiting',
  'completed',
  'blocked',
  'failed',
  'cancelled',
  'unknown',
]);
export const activityReceiptSchema = z.object({
  id: z.uuid(),
  tool: z.string(),
  status: activityStatusSchema,
  presentation: toolPresentationSchema,
  detail: z.string().optional(),
});

const googleBrands = {
  gmail: 'gmail',
  calendar: 'google-calendar',
  drive: 'google-drive',
  sheets: 'google-sheets',
  docs: 'google-docs',
  slides: 'google-slides',
} satisfies Record<string, z.infer<typeof toolBrandSchema>>;
const shape = z.object({
  tool: z.string(),
  operation: z.object({ kind: z.string() }).optional(),
  actions: z.array(z.object({ kind: z.string() })).optional(),
});
const operations: Record<string, string> = {
  'jira.search': 'Search Jira issues',
  'jira.read': 'Read a Jira issue',
  'jira.create': 'Create a Jira issue',
  'jira.update': 'Update a Jira issue',
  'jira.delete': 'Delete a Jira issue',
  'confluence.search': 'Search Confluence pages',
  'confluence.read': 'Read a Confluence page',
  'confluence.create': 'Create a Confluence page',
  'confluence.update': 'Update a Confluence page',
  'confluence.trash': 'Move a Confluence page to trash',
  'card.search': 'Search Trello cards',
  'card.read': 'Read a Trello card',
  'card.create': 'Create a Trello card',
  'card.update': 'Update a Trello card',
  'card.delete': 'Delete a Trello card',
};
const githubObjects: Record<string, string> = {
  repository: 'repository',
  file: 'file',
  files: 'files',
  branch: 'branch',
  release: 'release',
  pull: 'pull request',
  issue: 'issue',
  commit: 'commit',
  project: 'project',
  discussion: 'discussion',
};
const githubActions: Record<string, string> = {
  read: 'Read',
  content: 'Read the contents of a',
  list: 'List',
  search: 'Search',
  create: 'Create',
  update: 'Update',
  delete: 'Delete',
  close: 'Close',
  reopen: 'Reopen',
  comment: 'Comment on a',
  review: 'Review a',
  merge: 'Merge a',
  rename: 'Rename a',
  archive: 'Change archive status of a',
  settings: 'Update settings for a',
  diff: 'Read changes in a',
  files: 'List files in a',
  reviews: 'List reviews on a',
  threads: 'List review threads on a',
  shipping: 'Read shipping state of a',
  comments: 'Read comments on a',
  'review-comments': 'Read review comments on a',
  'thread-comments': 'Read review thread comments on a',
  'thread-reply': 'Reply to a review thread on a',
  'thread-resolve': 'Resolve a review thread on a',
  'thread-reopen': 'Reopen a review thread on a',
  commits: 'List commits in a',
  checks: 'Read checks for a',
  status: 'Check status of a',
  download: 'Download an asset from a',
  assets: 'List assets in a',
  asset: 'Read an asset in a',
  publish: 'Publish a',
  'asset-upload': 'Upload an asset to a',
  'asset-update': 'Update an asset in a',
  'asset-delete': 'Delete an asset from a',
  'create-fork': 'Create a cross-repository',
  'request-reviewers': 'Request reviewers for a',
  commit: 'Commit changes to',
  fields: 'List fields in a',
  items: 'List items in a',
  item: 'Read an item in a',
  'item-field': 'Read an item field in a',
  categories: 'List categories in a',
  replies: 'Read replies in a',
  'field-create': 'Create a field in a',
  'field-update': 'Update a field in a',
  'field-delete': 'Delete a field from a',
  'item-add': 'Add an item to a',
  'item-delete': 'Delete an item from a',
  'item-archive': 'Archive an item in a',
  'item-unarchive': 'Unarchive an item in a',
  'item-update': 'Update an item in a',
  'comment-create': 'Add a comment to a',
  'comment-update': 'Update a comment in a',
  'comment-delete': 'Delete a comment from a',
  'answer-mark': 'Mark an answer in a',
  'answer-unmark': 'Unmark an answer in a',
  'draft-create': 'Create a draft item in a',
  'draft-update': 'Update a draft item in a',
  'value-set': 'Set a field value in a',
  'value-clear': 'Clear a field value in a',
};
const githubWorkflowActions: Record<string, string> = {
  workflows: 'List GitHub Actions workflows',
  runs: 'List GitHub Actions runs',
  artifacts: 'List GitHub Actions artifacts',
  workflow: 'Read a GitHub Actions workflow',
  run: 'Read a GitHub Actions run',
  artifact: 'Read a GitHub Actions artifact',
  logs: 'Read GitHub Actions logs',
  jobs: 'List GitHub Actions jobs',
  dispatch: 'Start a GitHub Actions workflow',
  rerun: 'Rerun GitHub Actions jobs',
  cancel: 'Cancel a GitHub Actions run',
  'artifact-delete': 'Delete a GitHub Actions artifact',
  'artifact-download': 'Download a GitHub Actions artifact',
  'run-logs-download': 'Download GitHub Actions logs',
};

export function githubOperationLabel(kind: string): string | null {
  const [object, action] = kind.split('.');
  if (!object || !action) return null;
  if (object === 'actions') return githubWorkflowActions[action] ?? null;
  const noun = githubObjects[object],
    verb = githubActions[action];
  const plural =
    object === 'repository'
      ? 'repositories'
      : object === 'branch'
        ? 'branches'
        : object === 'files'
          ? 'files'
          : `${noun}s`;
  return noun && verb ? `${verb} GitHub ${['list', 'search', 'commit'].includes(action) ? plural : noun}` : null;
}

function storedPresentation(tool: string, activity: string | null | undefined): ToolPresentation | null {
  if (!activity) return null;
  if (tool.startsWith('atlassian.'))
    for (const [kind, label] of Object.entries(operations)) {
      const prefix =
        tool === 'atlassian.propose'
          ? 'Preparing: '
          : tool === 'atlassian.execute'
            ? 'Executing approved action: '
            : tool === 'atlassian.proposal'
              ? 'Checking approval and outcome: '
              : '';
      if (`${prefix}${label}` === activity)
        return {
          label: activity,
          brand: kind.startsWith('jira.') ? 'jira' : kind.startsWith('confluence.') ? 'confluence' : 'trello',
        };
    }
  if (tool.startsWith('github.')) {
    const labels = [
      ...Object.values(githubWorkflowActions),
      ...Object.keys(githubObjects).flatMap(object =>
        Object.keys(githubActions).map(action => githubOperationLabel(`${object}.${action}`)),
      ),
    ];
    const prefix =
      tool === 'github.personal.propose'
        ? 'Preparing: '
        : tool === 'github.personal.execute'
          ? 'Executing approved batch: '
          : '';
    if (labels.some(label => label && `${prefix}${label}` === activity)) return { label: activity, brand: 'github' };
  }
  return null;
}

export function toolPresentation(storedTool: string, call?: unknown, storedActivity?: string | null): ToolPresentation {
  const tool = currentToolName(storedTool);
  const parsed = shape.safeParse(call);
  const operation =
    parsed.success && currentToolName(parsed.data.tool) === tool ? parsed.data.operation?.kind : undefined;
  if (!operation && storedActivity) {
    const stored = storedPresentation(tool, storedActivity);
    if (stored) return stored;
  }
  let label =
    Object.entries(toolActivityLabels).find(([name]) => name === tool)?.[1] ?? `Run ${tool.replaceAll('.', ' ')}`;
  let brand: ToolPresentation['brand'] = tool.startsWith('google.')
    ? 'google'
    : tool.startsWith('github.')
      ? 'github'
      : tool.startsWith('slack.')
        ? 'slack'
        : null;
  if (tool.startsWith('google.')) {
    label = googleToolActivity(tool, call, storedActivity) ?? label;
    brand =
      Object.entries(googleBrands).find(([service]) => operation?.startsWith(`${service}.`))?.[1] ??
      Object.entries(googleBrands).find(([service]) =>
        label.toLowerCase().includes(service === 'gmail' ? 'gmail' : `google ${service}`),
      )?.[1] ??
      'google';
  }
  if (tool.startsWith('atlassian.') && operation) {
    const action = operations[operation];
    if (action) label = `${tool === 'atlassian.propose' ? 'Preparing: ' : ''}${action}`;
    brand = operation.startsWith('jira.')
      ? 'jira'
      : operation.startsWith('confluence.')
        ? 'confluence'
        : operation.startsWith('card.')
          ? 'trello'
          : null;
  }
  if (tool.startsWith('github.personal.') && operation) {
    const action = githubOperationLabel(operation);
    if (action) label = `${tool === 'github.personal.propose' ? 'Preparing: ' : ''}${action}`;
  }
  if (tool === 'github.personal.propose' && parsed.success && parsed.data.actions?.length) {
    const actions = [
      ...new Set(
        parsed.data.actions.map(action => githubOperationLabel(action.kind)).filter(action => action !== null),
      ),
    ];
    if (actions.length === 1) label = `Preparing: ${actions[0]}`;
    else if (actions.length > 1) label = `Preparing ${parsed.data.actions.length} GitHub changes for review`;
  }
  if (tool === 'api.request') label = apiCallLabel(call) ?? label;
  if (tool === 'mcp.search') label = mcpSearchLabel(call) ?? label;
  return { label: [...label].slice(0, 240).join(''), brand };
}

function mcpSearchLabel(call: unknown) {
  const query = z.object({ query: z.string() }).safeParse(call).data?.query.replace(/\s+/g, ' ').trim();
  return query ? `Finding tools: ${query.slice(0, 80)}` : null;
}

const apiCallShape = z.object({ method: z.string().regex(/^[A-Z]{3,7}$/), url: z.string() });
function apiCallLabel(call: unknown) {
  const parsed = apiCallShape.safeParse(call);
  if (!parsed.success || !URL.canParse(parsed.data.url)) return null;
  const url = new URL(parsed.data.url);
  return `${parsed.data.method} ${url.host}${url.pathname === '/' ? '' : url.pathname}`;
}

export const apiCallReceiptSchema = z.union([
  z.object({ httpStatus: z.int().min(100).max(599), review: z.literal(true).optional() }),
  z.object({ error: z.string().max(64), review: z.literal(true).optional() }),
  z.object({ review: z.literal(true) }),
]);
const apiCallOutputSchema = z.object({
  result: z.union([
    z.object({ status: z.literal('sent'), response: z.object({ status: z.int().min(100).max(599) }) }),
    z.object({ status: z.literal('failed'), code: z.string().max(64) }),
  ]),
});
export function apiCallReceipt(
  tool: string,
  output: unknown,
  review = false,
): z.infer<typeof apiCallReceiptSchema> | null {
  if (tool !== 'api.request') return null;
  const parsed = apiCallOutputSchema.safeParse(output);
  const marked = review ? { review: true as const } : {};
  if (!parsed.success) return review ? { review: true } : null;
  const result = parsed.data.result;
  return result.status === 'sent'
    ? { httpStatus: result.response.status, ...marked }
    : { error: result.code, ...marked };
}

export const executionReceiptSchema = z.object({
  language: z.enum(['python', 'javascript', 'typescript', 'bash']),
  code: z.string(),
  result: z
    .object({
      state: z.string().max(32),
      exitCode: z.int().optional(),
      stdout: z.string(),
      stderr: z.string(),
      truncated: z.boolean(),
    })
    .nullable(),
});
export type ExecutionReceipt = z.infer<typeof executionReceiptSchema>;
const executionCallSchema = executionReceiptSchema.pick({ language: true, code: true });
const executionOutputSchema = z.object({ result: executionReceiptSchema.shape.result.unwrap() });
export function executionReceipt(tool: string, call: unknown, output: unknown): ExecutionReceipt | null {
  if (tool !== 'execution.run') return null;
  const parsed = executionCallSchema.safeParse(call);
  if (!parsed.success) return null;
  return { ...parsed.data, result: executionOutputSchema.safeParse(output).data?.result ?? null };
}

const apiCallProblems = new Map(
  Object.entries({
    'approval-unavailable': 'Changes need your approval, which isn’t available here.',
    rejected: 'You chose not to send this request.',
    expired: 'The approval expired.',
    conflict: 'The approval no longer matches this request.',
    'outcome-unknown': 'The request may have been sent. Check the service before retrying.',
    'network-failed': 'Couldn’t reach the server.',
    'dns-failed': 'Couldn’t find the server.',
    timeout: 'The server took too long to respond.',
    'address-denied': 'This address isn’t allowed.',
    'destination-denied': 'This secret can’t be sent to this address.',
    'credential-in-request': 'Keys must be saved as secrets, not put in the request.',
    'secret-reflected': 'The response repeated the secret, so it was hidden.',
    'call-limit': 'Too many calls. Try again shortly.',
    'invalid-request': 'The request wasn’t valid.',
    'too-large': 'The request was too large to send.',
    disabled: 'Secrets aren’t available here.',
    'not-found': 'The secret wasn’t found.',
    unavailable: 'The secret isn’t available.',
    'placement-unsupported': 'This secret can’t be used that way.',
    'credential-unavailable': 'The secret couldn’t be read.',
  }),
);
export function apiCallProblem(code: string | undefined) {
  return (code && apiCallProblems.get(code)) || 'The API call failed.';
}

const outputSchema = z.object({
  category: z.unknown().optional(),
  error: z.unknown().optional(),
  code: z.string().optional(),
  status: z.string().optional(),
  state: z.string().optional(),
  data: z.object({ status: z.string().optional() }).nullish(),
  actions: z.array(z.object({ status: z.string() })).optional(),
});
const agentSaveActivity = z.object({
  agentId: z.uuid(),
  receipt: z.object({ agentId: z.uuid(), commandId: z.uuid(), status: z.string() }),
  setupReceipt: z.object({ agentId: z.uuid(), status: z.string() }).optional(),
});

export function toolOutcomeStatus(output: unknown, tool?: string): z.infer<typeof activityStatusSchema> {
  const parsed = outputSchema.safeParse(output);
  if (!parsed.success) return 'completed';
  const value = parsed.data;
  if (tool === 'agents.draft' && value.status === 'saving' && value.error == null) {
    const save = agentSaveActivity.safeParse(output).data;
    if (
      !save ||
      save.receipt.agentId !== save.agentId ||
      (save.setupReceipt && save.setupReceipt.agentId !== save.agentId)
    )
      return 'unknown';
    const setup = save.setupReceipt?.status;
    if (save.receipt.status === 'failed' || save.receipt.status === 'conflict') return 'failed';
    if (setup === 'blocked') return 'blocked';
    if (setup === 'failed' || setup === 'conflict') return 'failed';
    if (save.receipt.status === 'preparing' || setup === 'preparing') return 'waiting';
    return save.receipt.status === 'accepted' ? 'completed' : 'unknown';
  }
  if (value.status === 'pending') return value.error === 'execution-outcome-unknown' ? 'unknown' : 'waiting';
  if (value.error === 'rows-already-added') return 'completed';
  const schemaMiss =
    (tool === 'schema.inspect' || tool === 'schema.status') &&
    value.error === 'table-not-found' &&
    (value.category === undefined || value.category === 'NotFound');
  if ((!schemaMiss && value.error != null) || value.code === 'access-denied' || value.code === 'tool-failed')
    return value.error === 'access-denied' || value.code === 'access-denied' ? 'blocked' : 'failed';
  const statuses = [
    value.status,
    value.state,
    value.data?.status,
    ...(value.actions?.map(action => action.status) ?? []),
  ];
  if (statuses.some(status => status === 'unknown' || status === 'outcome-unknown' || status === 'unresolved'))
    return 'unknown';
  if (statuses.some(status => status === 'failed' || status === 'rejected')) return 'failed';
  if (statuses.includes('cancelled')) return 'cancelled';
  if (
    statuses.some(
      status =>
        status === 'waiting-approval' ||
        status === 'awaiting-approval' ||
        status === 'awaiting-input' ||
        status === 'selection-required',
    )
  )
    return 'waiting';
  if (statuses.some(status => status === 'executing' || status === 'dispatched' || status === 'sending'))
    return 'running';
  return 'completed';
}
