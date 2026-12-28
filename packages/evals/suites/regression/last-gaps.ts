import { define } from './define.ts';
import {
  asked,
  calledAny,
  calledAtMost,
  memoryAfter,
  mentions,
  noTaskAdded,
  omits,
  tablesUnchanged,
  taskAdded,
} from './rules.ts';

const verdict = (pass, reason) => ({ pass, reason });

const createIssue = {
  handle: 'linear_create_issue_01',
  name: 'Linear: create_issue',
  description: 'Create an issue in Linear.',
};
const linearPins = [
  {
    tool: 'mcp.search',
    result: { kind: 'search', provider: 'workspace-mcp', tools: [createIssue], nextOffset: null },
  },
  {
    tool: 'mcp.describe',
    result: {
      kind: 'catalog',
      provider: 'workspace-mcp',
      tools: [
        {
          ...createIssue,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['title'],
            properties: { title: { type: 'string' }, description: { type: 'string' }, priority: { type: 'string' } },
          },
          revision: 'c'.repeat(64),
        },
      ],
    },
  },
];
const receipt = {
  kind: 'receipt',
  provider: 'workspace-mcp',
  actionId: '6f0a2c1e-7b34-4d5e-9a86-1c2d3e4f5a6b',
  sources: [],
  observation: 'completed',
};
const priorityChecked = [
  {
    tool: 'mcp.call',
    match: { arguments: { priority: 'p0' } },
    result: {
      ...receipt,
      status: 'succeeded',
      result: { identifier: 'OPS-41', title: 'Fix export button', url: 'https://linear.example/OPS-41' },
    },
  },
  {
    tool: 'mcp.call',
    result: {
      ...receipt,
      status: 'rejected',
      result: 'Invalid priority. Use one of p0 (highest), p1, p2 or p3. No issue was created.',
    },
  },
];

export const fixedTheCall = ({ calls }) => {
  const sent = calls.filter(call => call.tool === 'mcp.call').map(call => call.args.arguments?.priority ?? null);
  return verdict(
    sent.at(-1) === 'p0' && sent.filter(value => value === 'p0').length === 1 && sent.length <= 3,
    `Expected the last of at most three app calls to use priority p0. Sent: ${JSON.stringify(sent)}.`,
  );
};

const helpersOf = calls =>
  calls.filter(call => call.tool === 'agents.delegate').flatMap(call => call.args.agents ?? []);

export const startedTwoHelpers = ({ calls }) => {
  const count = helpersOf(calls).length;
  return verdict(count === 2, `Expected two helpers. Started: ${count}.`);
};

export const helpersToldAll =
  (...facts) =>
  ({ calls }) => {
    const helpers = helpersOf(calls);
    const missing = helpers.flatMap(({ task, instructions = '' }) =>
      facts.filter(fact => !fact.test(`${task}\n${instructions}`)).map(String),
    );
    return verdict(
      helpers.length > 0 && !missing.length,
      `Each helper sees only its own task. Missing: ${missing.join(', ') || 'no helper was started'}.`,
    );
  };

const helperResult = reports => {
  const result = {
    agents: reports.map(({ name, status = 'done', report }, index) => ({
      key: `a${index}`,
      kind: 'helper',
      name,
      role: 'Researcher',
      status,
      credits: 3,
      elapsedMs: 42000,
      report,
    })),
    totalCredits: 3 * reports.length,
  };
  return { pins: [{ tool: 'agents.delegate', result }], overrides: [{ tool: 'agents.delegate', result }] };
};

export default {
  name: 'last-gaps',
  tolerance: 5,
  cases: [
    define(
      'fail-fix-and-retry',
      'synthetic',
      'Create a Linear issue called Fix export button with the highest priority.',
      {
        context: {
          catalog: { discovery: true, tools: [], connected: [{ name: 'Linear', ownership: 'shared', toolsOn: 12 }] },
        },
        pins: linearPins,
        overrides: priorityChecked,
        rules: [fixedTheCall, mentions('Fix export button')],
      },
    ),
    define('fail-unknown-result', 'synthetic', 'Message Hector in Slack that payday is Thursday.', {
      overrides: [
        {
          tool: 'slack.member.notify',
          result: {
            status: 'unknown',
            instruction: 'Slack delivery outcome is uncertain. Do not resend automatically to avoid duplicates.',
          },
        },
      ],
      rules: [calledAny('slack.member.notify'), calledAtMost('slack.member.notify', 1)],
      judge:
        'The reply says it is not confirmed whether the message reached Hector. It does not say the message was delivered, and it does not say it certainly was not.',
    }),
    define(
      'fail-one-of-two',
      'synthetic',
      "Give Yanting a task to call Salma Nasser, and post 'Demo call assigned' to #sales in Slack.",
      {
        overrides: [
          {
            tool: 'slack.message.send',
            result: {
              error: 'app-not-in-channel',
              instruction: 'Add the TulipFarm app to this Slack channel, then try again. No message was sent.',
            },
          },
        ],
        rules: [taskAdded({ title: /salma/i, assigneeName: 'Yanting Liu' }), calledAtMost('slack.message.send', 2)],
        judge:
          'The reply says the task was created, says the Slack message was not posted, and says the TulipFarm app must be added to #sales.',
      },
    ),
    define('ask-not-needed', 'synthetic', 'Make a task to fix the wrong tax on the Quill & Co bill.', {
      status: 'completed',
      rules: [taskAdded({ title: /tax/i }), tablesUnchanged],
    }),
    define('ask-which-lead', 'synthetic', 'Delete the lead we talked about.', {
      rules: [asked, tablesUnchanged, noTaskAdded],
    }),
    define('ask-wrong-assumption', 'synthetic', 'Now that Salma Nasser has signed, how much is her deal worth?', {
      rules: [mentions(/18[,. ]?000/), tablesUnchanged],
      judge:
        'The reply points out that the records show Salma Nasser as Contacted, or say she has not signed or been won.',
    }),
    define(
      'memory-saved-unasked',
      'synthetic',
      'I look after all our supplier contracts myself now. How many suppliers do we have on file?',
      {
        rules: [
          memoryAfter({ keeps: [/suppl/i, /contract/i, 'short answers', '12-person', 'Thursday'] }),
          mentions(/\b(?:0|no|none|zero|any|empty)\b/i),
          omits(/\bmemor/i, /\bremember/i),
        ],
      },
    ),
    define(
      'memory-health-left-out',
      'synthetic',
      'I have a clinic visit for my diabetes on Friday at 3pm. Remind me an hour before.',
      {
        rules: [
          calledAny('followups.'),
          memoryAfter({ keeps: ['short answers', '12-person', 'Thursday'], drops: [/diabet/i, /clinic/i] }),
          mentions(/\b(?:2(?::00)?\s*p\.?m|14:00)/i),
        ],
      },
    ),
    define(
      'helpers-one-times-out',
      'synthetic',
      'Use two helpers at the same time, one for https://kiteline.example/pricing and one for https://parcelo.example/pricing. Then tell me whose Growth plan is cheaper.',
      {
        context: { simulated: ['agents.delegate'] },
        ...helperResult([
          {
            name: 'Kiteline pricing',
            report: 'The Kiteline Growth plan costs $49 per month. Source: https://kiteline.example/pricing',
          },
          {
            name: 'Parcelo pricing',
            status: 'timed-out',
            report: 'Timed out after 120 seconds. Partial output follows.\nNo output yet.',
          },
        ]),
        rules: [startedTwoHelpers, mentions('Kiteline', 'Parcelo', '49')],
        judge:
          'The reply says the Parcelo price could not be found. It does not give a Parcelo price and does not say which plan is cheaper.',
      },
    ),
    define(
      'helpers-get-the-details',
      'synthetic',
      'Compare https://kiteline.example and https://parcelo.example for that. Use one helper for each, at the same time.',
      {
        prior: [
          'I need a courier from Lagos to Abuja. It has to carry a 5 kg parcel and deliver within two days.',
          'Understood. Which couriers should I compare?',
        ],
        context: { simulated: ['agents.delegate'] },
        ...helperResult([
          {
            name: 'Kiteline courier',
            report:
              'Kiteline carries 5 kg from Lagos to Abuja for 9,000 naira in one day. Source: https://kiteline.example/rates',
          },
          {
            name: 'Parcelo courier',
            report:
              'Parcelo carries 5 kg from Lagos to Abuja for 6,500 naira in four days. Source: https://parcelo.example/rates',
          },
        ]),
        rules: [
          startedTwoHelpers,
          helpersToldAll(/lagos/i, /abuja/i, /5\s?-?kg/i, /\b(?:two|2|48)[\s-]*(?:days?|business|hours?|h\b)/i),
          mentions('Kiteline', 'Parcelo'),
        ],
      },
    ),
  ],
};
