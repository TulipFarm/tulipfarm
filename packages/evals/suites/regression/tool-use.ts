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
  ],
};
