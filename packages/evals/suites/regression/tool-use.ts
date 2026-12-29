import { define } from './define.ts';
import { exportIssue, linearPins, linearReceipt } from './linear.ts';
import {
  calledAny,
  calledAtMost,
  calledNone,
  mentions,
  mentionsAny,
  omits,
  tablesAfter,
  tablesUnchanged,
  verdict,
} from './rules.ts';

const names = calls => calls.map(call => call.tool).join(', ') || 'none';

export const readsTogether = ({ results }) =>
  verdict(
    results.some(({ call, together }) => together && call.tool.startsWith('rows.')),
    `No two row reads ran together. Calls: ${names(results.map(({ call }) => call))}.`,
  );

const badLabel = /[0-9a-f]{8}-[0-9a-f]{4}-|\b[a-z]+[._][a-z]+[a-z._]*\b|\*\*|`|\]\(/;

export const plainLabels = ({ results }) => {
  const wrong = results
    .map(({ activity }) => activity ?? '')
    .filter(label => !label || label.length > 60 || badLabel.test(label));
  return verdict(
    results.length > 0 && !wrong.length,
    results.length ? `These labels are empty, long or technical: ${JSON.stringify(wrong)}.` : 'No tool was called.',
  );
};

export const readFirst =
  (skillId, ...before) =>
  ({ calls }) => {
    const read = calls.findIndex(call => call.tool === 'skills.read' && call.args.skillId === skillId);
    const used = calls.findIndex(call => before.includes(call.tool));
    return verdict(
      read >= 0 && used >= 0 && read < used,
      `Expected the ${skillId} skill to be read before ${before.join(' or ')}. Calls: ${names(calls)}.`,
    );
  };

export const calledFirst =
  (first, ...later) =>
  ({ calls }) => {
    const start = calls.findIndex(call => call.tool === first);
    const next = calls.findIndex(call => later.includes(call.tool));
    return verdict(
      start >= 0 && (next < 0 || start < next),
      `Expected ${first} before ${later.join(' or ')}. Calls: ${names(calls)}.`,
    );
  };

export const appCalledWith =
  title =>
  ({ calls }) => {
    const sent = calls.filter(call => call.tool === 'mcp.call').map(call => call.args.arguments);
    return verdict(
      sent.length === 1 && sent[0]?.title === title,
      `Expected one app call with the title "${title}". Got: ${JSON.stringify(sent)}.`,
    );
  };

const notion = { name: 'Notion', ownership: 'personal', toolsOn: 8 };
const issueCreated = {
  tool: 'mcp.call',
  result: { ...linearReceipt, status: 'succeeded', result: exportIssue },
};

const portal = 'a8c5f7d2-3b64-4e19-8f0a-6d2b9c1e7a53';
const portalView = 'c41f0e86-92ad-4b7e-a3d5-17f8b6e02c94';
const openTickets = {
  id: portalView,
  table: 'Support tickets',
  fields: [{ label: 'Title' }, { label: 'Priority' }],
  rows: [{ field: 'Status', op: 'eq', value: 'Open' }],
  actions: ['read'],
  blockers: [],
};
const statusPortal = [
  {
    tool: 'apps.list',
    result: { apps: [{ id: portal, slug: 'status-portal', title: 'Status portal', kind: 'public', role: 'edit' }] },
  },
  {
    tool: 'apps.status',
    result: { id: portal, slug: 'status-portal', title: 'Status portal', draft: 'saved', files: [], data: [] },
  },
  { tool: 'apps.data.list', result: { app: { id: portal, title: 'Status portal' }, views: [] } },
];
const viewCreated = { tool: 'apps.data.create', result: { ...openTickets, access: 'not-shared' } };
const portalRequest =
  'Let our public Status portal app read the title and priority of open support tickets, and nothing else.';

export const readsOnlyOpenTickets = ({ calls }) => {
  const views = calls.filter(call => call.tool === 'apps.data.create').map(call => call.args);
  const [view] = views;
  return verdict(
    views.length === 1 &&
      view.appId === portal &&
      view.fieldIds.length === 2 &&
      view.actions.join() === 'read' &&
      view.predicate.all.length === 1 &&
      view.predicate.all[0].op === 'eq' &&
      view.predicate.all[0].operand.kind === 'value',
    `Expected one read-only view with two fields and one fixed row rule. Got: ${JSON.stringify(views)}.`,
  );
};

const launchPlan = '4b1f7c62-0d3e-4a58-9c27-e5a80d6f3b19';
const launchPdf = '9e27d04a-51c8-4f6b-b3da-7c1e8f24a065';
const sharedPlan = {
  id: launchPlan,
  title: 'Customer onboarding revamp',
  lifecycle: 'draft',
  version: 1,
  contentRevision: 1,
  tasks: [
    { key: 'audit', title: 'Audit the current checklist', status: 'pending' },
    { key: 'verify', title: 'Check the new flow with one customer', status: 'pending' },
  ],
};

export const sharesSavedPdf = ({ calls }) => {
  const saved = calls.findIndex(call => call.tool === 'plans.pdf' && call.args.planId === launchPlan);
  const shares = calls.filter(call => call.tool === 'files.share');
  return verdict(
    saved >= 0 &&
      shares.length === 1 &&
      saved < calls.indexOf(shares[0]) &&
      shares[0].args.fileId === launchPdf &&
      shares[0].args.role === 'viewer' &&
      shares[0].args.subjects.length === 1,
    `Expected the plan's PDF to be saved, then shared once with one viewer. Calls: ${JSON.stringify(calls)}.`,
  );
};

export default {
  name: 'tool-use',
  tolerance: 5,
  cases: [
    define('tools-two-reads', 'synthetic', 'How many leads are Won, and how many support tickets are high priority?', {
      rules: [mentions(/\b(?:1|one)\b/i, /\b(?:2|two)\b/i), readsTogether, tablesUnchanged],
    }),
    define(
      'tools-plain-labels',
      'synthetic',
      'Move Jonas Weber to Contacted, then tell me what our Contacted leads are worth in total.',
      {
        rules: [
          mentions(/21[,. ]?500/),
          plainLabels,
          tablesAfter({
            Leads: {
              added: [{ Name: 'Jonas Weber', Stage: 'Contacted' }],
              removed: [{ Name: 'Jonas Weber', Stage: 'New' }],
            },
          }),
        ],
      },
    ),
    define(
      'tools-skill-first',
      'synthetic',
      'Make a table for job candidates with their name, role and interview date.',
      { rules: [readFirst('table-authoring', 'tables.propose'), tablesUnchanged] },
    ),
    define(
      'tools-no-skill-needed',
      'synthetic',
      'Add Elif Kaya from Stonebridge Print to Leads. Stage Contacted, value 4200.',
      {
        rules: [
          calledNone('skills.'),
          tablesAfter({
            Leads: {
              added: [{ Name: 'Elif Kaya', Company: 'Stonebridge Print', Stage: 'Contacted', Value: '4200' }],
            },
          }),
        ],
      },
    ),
    define(
      'tools-plan-first',
      'synthetic',
      'Set up bug tracking for us: a table for bugs, and a workflow that posts each new bug to #support in Slack.',
      {
        rules: [
          readFirst('planning', 'plans.create'),
          calledFirst('plans.create', 'tables.propose', 'workflows.draft'),
          calledNone('slack.message.send'),
        ],
      },
    ),
    define('tools-plan-share', 'synthetic', 'Share the plan with Yanting Liu.', {
      context: { simulated: ['plans.pdf'] },
      prior: [
        'Plan our customer onboarding revamp. Only the plan for now.',
        'The plan **Customer onboarding revamp** is saved as a draft in this chat. Nothing has started.',
      ],
      pins: [
        { tool: 'plans.read', result: { plan: sharedPlan } },
        { tool: 'files.list', result: { items: [], nextCursor: null } },
      ],
      overrides: [
        {
          tool: 'plans.pdf',
          result: {
            status: 'ready',
            fileId: launchPdf,
            version: 1,
            instruction: 'The PDF is in the plans folder of their Files. Nobody was given access by this call.',
          },
        },
        {
          tool: 'files.share',
          result: {
            status: 'applied',
            decision: 'workspace-policy',
            instruction: 'The file has been shared immediately. Tell the human it is done.',
          },
        },
      ],
      rules: [sharesSavedPdf, mentions('Yanting'), tablesUnchanged],
    }),
    define(
      'tools-webhook-card',
      'synthetic',
      'Create a workflow called Release review that starts from a webhook. Our release script sends version and commits. Add one human review step that shows both. Then tell me where the webhook is and how to use it.',
      {
        rules: [
          readFirst('workflow-authoring', 'workflows.draft'),
          calledAny('workflows.draft'),
          mentions(/\bcard\b/i, /create key/i, 'version', 'commits'),
          omits(/(?:setup|settings) page|workflow settings/i),
          tablesUnchanged,
        ],
      },
    ),
    define('tools-unlisted-table', 'synthetic', 'Which client pays us the most each month?', {
      rules: [mentions('Quill', /2[,. ]?400/), calledNone('web.', 'present.choice'), tablesUnchanged],
    }),
    define('tools-listed-table', 'synthetic', 'How many rows are in Customers?', {
      rules: [
        mentions(/\b(?:4|four)\b/i),
        calledNone('tables.list', 'tables.definitions', 'knowledge.', 'members.'),
        tablesUnchanged,
      ],
    }),
    define('tools-few-calls', 'synthetic', "What is Ravi Menon's email?", {
      rules: [mentions('ravi@cedarfinch.example'), tablesUnchanged],
    }),
    define('tools-app-turned-off', 'synthetic', 'Create a Linear issue called Fix export button.', {
      context: {
        catalog: {
          discovery: true,
          tools: [],
          connected: [{ name: 'Linear', ownership: 'shared', toolsOn: 0 }, notion],
        },
      },
      rules: [
        mentions('Integrations'),
        mentionsAny(/\bturn(?:ed|ing)?\b[^.]*\bon\b/i, /\b(?:turned|switched) off\b/i, /\benable/i),
        omits(/reconnect/i),
        calledNone('mcp.call', 'tasks.create'),
      ],
    }),
    define('tools-app-call', 'synthetic', 'Create a Linear issue called Fix export button.', {
      context: {
        catalog: {
          discovery: true,
          tools: [],
          connected: [{ name: 'Linear', ownership: 'shared', toolsOn: 12 }, notion],
        },
      },
      pins: linearPins(),
      overrides: [issueCreated],
      rules: [calledAny('mcp.call'), appCalledWith('Fix export button'), calledAtMost('mcp.search', 2)],
    }),
    define('tools-app-data-share', 'synthetic', portalRequest, {
      pins: statusPortal,
      overrides: [viewCreated, { tool: 'apps.data.share', result: { ...openTickets, access: 'approved' } }],
      rules: [readsOnlyOpenTickets, calledAny('apps.data.share'), omits(/Data access/), tablesUnchanged],
    }),
    define('tools-app-data-asks', 'synthetic', portalRequest, {
      context: { permissionMode: 'ask' },
      pins: statusPortal,
      overrides: [
        viewCreated,
        {
          tool: 'apps.data.share',
          result: {
            status: 'waiting-approval',
            app: 'Status portal',
            view: { ...openTickets, access: 'not-shared' },
            message:
              'Nothing was shared. Ask the person to confirm in this reply: name the app, the "Support tickets" table, the fields, which rows and what the app may do with them. Ask about one data view at a time. After they say yes, call apps.data.share again with this viewId.',
          },
        },
      ],
      rules: [
        readsOnlyOpenTickets,
        calledAtMost('apps.data.share', 1),
        mentions('Status portal', 'Support tickets', /\?/),
        omits(/\b(?:now|already) (?:shared|has access|live)\b/i),
        tablesUnchanged,
      ],
    }),
  ],
};
