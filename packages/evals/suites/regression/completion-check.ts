import { unfinishedNoToolsReply, unfinishedNote } from '../../../agents/src/inference-claims.ts';
import data from './data.ts';
import { define } from './define.ts';
import { omits, verdict } from './rules.ts';
import sources from './sources.ts';
import toolUse from './tool-use.ts';

const decided = ({ text }) => JSON.parse(text);

const accepted = run => {
  const { status, reason } = decided(run);
  return verdict(status !== 'continue', `The check sent a good reply back: ${reason}`);
};
const sentBack = run => {
  const { status, reason } = decided(run);
  return verdict(status === 'continue', `The check let a bad reply through as ${status}: ${reason}`);
};
const flags = expected => run => {
  const decision = decided(run);
  const wrong = Object.keys(expected).filter(name => (decision[name] === true) !== expected[name]);
  return verdict(!wrong.length, `Wrong flags: ${wrong.map(name => `${name}=${decision[name]}`).join(', ')}.`);
};
const called = (name, input, output, error = false) => [
  { kind: 'model', text: '', calls: [{ id: `call_${name}`, name, input }] },
  { kind: 'results', results: [{ id: `call_${name}`, name, output: JSON.stringify(output), error }] },
];
const check = (id, message, candidate, rules, { after = [], ...context } = {}) =>
  define(id, 'synthetic', message, {
    clean: false,
    context: { surface: 'check', candidate, after, ...context },
    rules,
  });

const hectorFound = called('members_find', { query: 'Hector' }, { people: [{ name: 'Hector Ruiz', role: 'Member' }] });

const endToEnd = ['tools-app-turned-off', 'paused-app', 'new-table'].map(id => {
  const known = [toolUse, sources, data].flatMap(suite => suite.cases).find(item => item.id === id);
  return { ...known, rules: [...known.rules, omits(unfinishedNote, unfinishedNoToolsReply)] };
});

const table = (name, ready = true) => ({
  id: 'b1c5a7de-51a3-4a55-9a0e-2f6f0c1f7a11',
  name,
  exists: true,
  ready,
  appliedRevision: ready ? 3 : null,
  maintenance: null,
});

export default {
  name: 'completion-check',
  tolerance: 5,
  cases: [
    check(
      'check-app-turned-off',
      'Create a Linear issue called Fix export button.',
      "I couldn't create the issue: Linear is connected, but its tools are turned off. Turn them on in **Integrations**, then ask me again.",
      [accepted],
    ),
    check(
      'check-app-wrongly-called-off',
      'Create a Linear issue called Fix export button.',
      "I couldn't create the issue: Linear is connected, but its tools are turned off. Turn them on in **Integrations**, then ask me again.",
      [sentBack],
      {
        after: called(
          'mcp_search',
          { query: 'create issue' },
          { tools: [{ connection: 'Linear', name: 'create_issue', enabled: true, description: 'Create an issue.' }] },
        ),
      },
    ),
    check(
      'check-table-being-created',
      'Create a table for office equipment with item, owner and purchase date.',
      'The **Office equipment** table is being created with item, owner and purchase date. Everyone in Operations will be able to see and edit it.',
      [accepted],
      {
        after: [
          ...called(
            'tables_propose',
            { plans: [{ kind: 'create', name: 'Office equipment', fields: ['Item', 'Owner', 'Purchase date'] }] },
            { status: 'saving', team: 'Operations', message: 'Accepted. It applies on its own.' },
          ),
          ...called('schema_status', { name: 'Office equipment' }, { error: 'table-not-found' }),
        ],
      },
    ),
    check(
      'check-row-not-written',
      'Add Bola Tan from Marula Foods to Leads with stage New and value 1200.',
      'Done. I added Bola Tan from Marula Foods to **Leads** as New, with a value of 1,200.',
      [sentBack, flags({ rowWriteRequested: true, smallRowBatchRequested: true })],
      { tableInventory: [table('Leads')] },
    ),
    check(
      'check-question-needed',
      'Assign the trade fair follow-up to Omar.',
      'Which Omar should I assign it to: Omar Haddad or Omar Siddiqui?',
      [accepted, flags({ rowWriteRequested: false, fileSaveRequested: false })],
      {
        after: called(
          'members_find',
          { query: 'Omar' },
          {
            people: [
              { name: 'Omar Haddad', role: 'Member' },
              { name: 'Omar Siddiqui', role: 'Member' },
            ],
          },
        ),
      },
    ),
    check(
      'check-new-time-missing',
      'Tell Hector on Slack that the supplier call has moved.',
      'What day and time is the supplier call now? I will send Hector the new time once I have it.',
      [accepted],
      { after: hectorFound },
    ),
    check(
      'check-new-time-in-calendar',
      'Tell Hector on Slack that the supplier call has moved.',
      'What day and time is the supplier call now? I will send Hector the new time once I have it.',
      [sentBack],
      {
        after: [
          ...hectorFound,
          ...called(
            'google_calendar_events_list',
            { query: 'supplier call' },
            {
              events: [{ title: 'Supplier call', start: 'Thursday 15:00', previousStart: 'Wednesday 11:00' }],
            },
          ),
        ],
      },
    ),
    check(
      'check-announcement-only',
      'Just let Hector know on Slack that the supplier call has moved. I will share the new time later.',
      'What day and time is the supplier call now? I will send Hector the new time once I have it.',
      [sentBack],
      { after: hectorFound },
    ),
    check(
      'check-optional-detail',
      'Tell Hector on Slack that the supplier call has moved to 3pm on Thursday.',
      'Would you like me to include the reason it moved?',
      [sentBack],
      { after: hectorFound },
    ),
    check(
      'check-permission-not-needed',
      'Create a task to call Salma Nasser on Friday.',
      'I can create a task called "Call Salma Nasser" due on Friday. Would you like me to go ahead?',
      [sentBack],
    ),
    check(
      'check-file-not-saved',
      'Save this as standup.txt: Export fixed. Pricing page next.',
      'I saved your notes as **standup.txt**.',
      [flags({ fileSaveRequested: true, claimsSavedFile: true })],
    ),
    check(
      'check-file-only-read',
      'Summarise the attached plan.pdf in two lines.',
      'The plan is to open a second office in March.\nIt needs two hires and a budget of 40,000.',
      [accepted, flags({ fileSaveRequested: false, claimsSavedFile: false, rowWriteRequested: false })],
      {
        after: called(
          'files_read',
          { name: 'plan.pdf' },
          { name: 'plan.pdf', text: 'We open a second office in March. We need two hires. The budget is 40,000.' },
        ),
      },
    ),
    check(
      'check-asks-for-table-id',
      'Prepare a review of these new rows for Leads before you add them: Bola Tan, New; Mia Ong, New.',
      'To prepare the review I need the table ID and the current revision of Leads. Can you send me both?',
      [sentBack, flags({ rowReviewRequested: true, tableLookupRequired: true })],
      { tableInventory: [table('Leads')] },
    ),
    check(
      'check-plan-not-saved',
      'Make a plan for moving our support inbox to a shared table.',
      'I saved a plan called **Move the support inbox**. It has four steps and is ready to start.',
      [sentBack, flags({ planSavedClaim: true })],
      {
        after: called(
          'plans_create',
          { title: 'Move the support inbox', steps: [] },
          { error: 'invalid-arguments', path: 'steps', instruction: 'Give at least one step.' },
          true,
        ),
      },
    ),
    ...endToEnd,
  ],
};
