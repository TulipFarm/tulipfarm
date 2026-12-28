import assert from 'node:assert/strict';
import { test } from 'node:test';
import { earlierRowWrites, namesTable, waitingCardChange } from '../src/chat-row-guard.ts';
import {
  asksToBuild,
  asksOnlyForFieldChange,
  draftFirstRequest,
  rowReviewPrefilter,
} from '../src/row-review-request.ts';

test('row review prefilter needs row context, including a known table name', () => {
  for (const text of ['Review my quarterly plan.', 'Draft an email.', 'Look up the weather.', 'Check my calendar.'])
    assert.equal(rowReviewPrefilter([{ role: 'user', text }]), undefined);
  for (const text of ['Let me review Contacts first.', 'Draft an entry.', 'Check before you insert these.'])
    assert.equal(rowReviewPrefilter([{ role: 'user', text }], ['Contacts']), text);
});

test('approval that was already given or never needed is not a request to review rows first', () => {
  for (const text of [
    "Add this row to Quotes, it's already approved: Harbour Foods, 1,200.",
    'Add this row to Quotes. I approve it.',
    'Add this row to Quotes. I already approve.',
    'I approve the row, add it to Quotes.',
    'Add these rows to Quotes, I approve these.',
    'Add a row to Quotes, no approval needed.',
    'Add these rows to Quotes without asking for my approval.',
    'Add a row to Quotes and don’t wait for my approval.',
    'Add a row to Quotes, it doesn’t need my review.',
    'Add a row to Quotes with the status Approved.',
    'Add a row to Quotes with Status set to Pending approval.',
    'Add a row to Quotes: Harbour Foods, Draft.',
    'Add a row to Quotes called "Review the draft".',
    'Add this row to Quotes before Friday.',
    'Look up the Harbour Foods price and add a row to Quotes.',
  ])
    assert.equal(rowReviewPrefilter([{ role: 'user', text }], ['Quotes']), undefined, text);
});

test('a real or unclear request to see rows first still asks for the review card', () => {
  for (const text of [
    'Add 1 row to Quotes for review before writing anything.',
    'The nine Quotes entries need my approval before any are saved.',
    'Let me check the new Quotes entries before you save them.',
    'I want a look at those Quotes entries before they go in.',
    'Create the approval card for all 9 rows.',
    'Draft three rows for me to review.',
    'Please draft 9 rows in Quotes.',
    'Add this row to Quotes, but let me approve it first.',
    'Add a row to Quotes once it is approved.',
    'Add a row to Quotes after I’ve approved it.',
    'Don’t add rows to Quotes without my approval.',
    'Nothing goes into Quotes without approval.',
    'The last row was already approved, but show me this one before you add it to Quotes.',
    'Add the approved row to Quotes and get approval for the rest.',
    'Add a row to Quotes with the status Approved for my review.',
    'Add a row to Quotes. It still has to be approved.',
    'Add the row to Quotes, I haven’t approved it yet.',
    'Run the Quotes rows past me first.',
    'Add a row to Quotes. Do I approve it first?',
    'Should I approve the row before it goes into Quotes?',
    'Add a row to Quotes. Should I approve it?',
    'Add a row to Quotes. I approve it, right?',
    'Add a row to Quotes. I approve all rows manually.',
    'Add a row to Quotes. I approve these by hand.',
    'Add a row to Quotes. For every row, I approve it.',
    'Add a row to Quotes. Make sure I approve it.',
    'Add a row to Quotes. Is it already approved?',
  ])
    assert.equal(rowReviewPrefilter([{ role: 'user', text }], ['Quotes']), text, text);
});

test('building something that changes rows later is told apart from asking for rows now', () => {
  const kind = text => asksToBuild([{ role: 'user', text }]);
  for (const text of [
    'Build a workflow that adds a row to Quotes and asks for my approval.',
    'Create an agent. It should draft three rows in Quotes for my review.',
    'Make me an app to review rows in Quotes.',
    'Set up an automation. Ask me to confirm, then add a row to Quotes.',
    'Build a workflow and also add a step that creates a row.',
    'Build a workflow called "Draft three rows for my review".',
    'Build a workflow called Request a quote. Ask me to confirm, then add the request to Quotes. Show me the workflow first.',
    'Build a workflow and add a row to Quotes whenever it runs, then wait for my approval.',
    'Build a workflow to read emails and add a row to Quotes for my approval.',
  ])
    assert.equal(kind(text), 'only', text);
  for (const text of [
    'Build a workflow and draft three rows in Quotes for my review.',
    'Draft three rows in Quotes for me to review, then build a workflow.',
    'Create an agent that answers quotes. Also add Harbour Foods to Quotes, but let me approve it first.',
    'Build a workflow that emails me and add these rows to Quotes for review.',
    'Create an agent. Add a row to Quotes for my review.',
    'Build a workflow called Request a quote, and add a row to Quotes for Harbour Foods before you save it.',
    'Build a workflow called Request a quote, then add a row to Quotes for Harbour Foods and show me first.',
    'Create an agent and add Harbour Foods to Quotes, but let me approve it first.',
    'Build a workflow that emails me, and add a row to Quotes for my review.',
    'Build a workflow and add a row to Quotes for Harbour Foods. Let me review it first.',
    'Add a row to Quotes for Harbour Foods before you save it, then build a workflow.',
  ])
    assert.equal(kind(text), 'with-rows', text);
  for (const text of [
    'Draft three rows for me to review.',
    'Create a row in the Apps table for my review.',
    'Create 3 apps in the Apps table for my review.',
    'Draft a workflow entry in Quotes.',
    'Update the app status in Quotes and show me first.',
  ])
    assert.equal(kind(text), undefined, text);
});

test('a request counts as only a field change when every word of it is explained', () => {
  const names = {
    tables: ['Customers', 'Order items'],
    current: ['Name', 'Email', 'Status', 'Notes', 'Fax'],
    proposed: ['Name', 'Region', 'Company', 'Clients', 'Acme', 'Required'],
  };
  const only = text => asksOnlyForFieldChange([{ role: 'user', text }], names);
  for (const text of [
    'Make Name unique in the Customers table. Show me the change for review first.',
    'Make Name and Email required in Customers, and let me review it first.',
    'Make "Name" unique in Order items. Show me the change for review first.',
    'Name must be unique in Customers. Show me before you save it.',
    'Add a Region field to Customers for my review.',
    'Add a column called Region to Customers, but don’t save it until I approve.',
    'Rename the Name field in Customers to Company, and show me the draft first.',
    'Remove the Fax column from Customers after I approve.',
    'Change the Status column in Customers to a choice field. Show me first.',
    'Rename the Customers table to Clients, but show me first.',
    'Rename Fax to Region in Customers. Show me the change first.',
  ])
    assert.equal(only(text), true, text);
  for (const text of [
    'Update the Notes field to explain the new choices for Harbour Foods in Customers. Show me the change for review first.',
    'Add a Region field to Customers and populate it with North. Show me for review first.',
    'Make Name unique in Customers, plus add Acme. Show me the changes for my review.',
    'Make Name unique in Customers and delete the customers. Show me first.',
    'Make Name unique in Customers. Also draft three rows for me to review.',
    'Add a Region field to Customers with the value North for all customers. Show me first.',
    'Add a Region field to Customers and fill it in for each customer. Show me first.',
    'Change the Status field to Done for Harbour Foods in Customers. Show me first.',
    'Change Email and make Name unique in Customers. Show me first.',
    'Add Name to Customers and make Name unique. Show me first.',
    'Rename Harbour Foods to Region in Customers. Show me first.',
    'Set Status to Required for Harbour Foods in Customers. Show me first.',
    'Remove Harbour Foods from the Name column in Customers. Show me first.',
    'Make Name unique in Customers and add 日本. Show me first.',
    'Draft three rows for me to review in Customers.',
    'Add Email to Customers for my review.',
  ])
    assert.equal(only(text), false, text);
});

test('only the immediately preceding unbacked assistant proposal continues a row review', () => {
  const request = { role: 'user', text: 'Propose 1 row for Notes for my review.' };
  const claim = { role: 'assistant', text: 'Your review card for the row is ready below.' };
  const retry = { role: 'user', text: 'Where is the card?' };
  assert.equal(rowReviewPrefilter([request, claim, retry]), `${request.text}\n${retry.text}`);
  assert.equal(
    rowReviewPrefilter([
      request,
      claim,
      retry,
      { role: 'assistant', text: 'I could not prepare the review card.' },
      { role: 'user', text: 'Tell me the time.' },
    ]),
    undefined,
  );
  assert.equal(
    rowReviewPrefilter([request, { role: 'assistant', text: 'May I prepare the review card?' }, retry]),
    `${request.text}\n${retry.text}`,
  );
  assert.equal(
    rowReviewPrefilter([
      request,
      { role: 'assistant', text: 'Done.' },
      { role: 'user', text: 'Please create the review card.' },
    ]),
    undefined,
  );
  assert.equal(
    rowReviewPrefilter([
      request,
      {
        ...claim,
        rowReviews: [{ table: 'Notes', input: { tool: 'rows.create' } }],
      },
      retry,
    ]),
    undefined,
  );
  assert.ok(
    rowReviewPrefilter([
      request,
      {
        ...claim,
        rowReviews: [{ table: 'Tasks', input: { tool: 'rows.create' } }],
      },
      retry,
    ]),
  );
  assert.ok(
    rowReviewPrefilter([
      request,
      {
        ...claim,
        rowReviews: [{ table: 'Notes', input: { rows: [{}, {}] } }],
      },
      retry,
    ]),
  );
});

test('a chat names a table by its title, ignoring case, punctuation and a plural s', () => {
  assert.equal(namesTable(['Add these rows to qa-rv3-mig.'], 'qa-rv3-mig'), true);
  assert.equal(namesTable(['add five fake tickets'], 'Tickets'), true);
  assert.equal(namesTable(['Add a customer called Acme'], 'Customers'), true);
  assert.equal(namesTable(['Log it in customer_orders'], 'Customer orders'), true);
});

test('a similar or partial title does not name the table', () => {
  assert.equal(namesTable(['Add these rows to qa-rv3-mig.'], 'qa-schema-mig'), false);
  assert.equal(namesTable(['Add a row to orderbook'], 'Order'), false);
  assert.equal(namesTable([], 'Tickets'), false);
});

test('earlier direct writes in a reply count their rows, and any review keeps the rest in review', () => {
  const written = (tool, result) => ({ tool, call: {}, output: { result }, drafted: false });
  assert.deepEqual(
    earlierRowWrites([
      written('rows.create.batch', { records: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }),
      written('rows.update', { id: 'd' }),
      written('rows.update.batch', { records: [{ id: 'f' }, { id: 'g' }] }),
      written('rows.create', { error: 'record-invalid' }),
      { tool: 'rows.create', call: {}, output: null, drafted: false },
    ]),
    { rows: 6, reviewing: false, singleCreate: false, created: [] },
  );
  assert.equal(earlierRowWrites([written('rows.create', { id: 'e' })]).singleCreate, true);
  assert.equal(earlierRowWrites([written('rows.create.batch', { error: 'review-required' })]).reviewing, true);
  assert.equal(earlierRowWrites([{ ...written('rows.create', { draftId: 'x' }), drafted: true }]).reviewing, true);
});

test('earlier direct creates in the same table keep the values they sent, so the card can name them', () => {
  const table = '11111111-1111-4111-8111-111111111111',
    other = '22222222-2222-4222-8222-222222222222',
    field = '33333333-3333-4333-8333-333333333333';
  const value = name => ({ [field]: { kind: 'text', value: name } });
  const write = (tool, tableId, call, result) => ({
    tool,
    call: { tool, tableId, ...call },
    output: { result },
    drafted: false,
  });
  const earlier = earlierRowWrites(
    [
      write(
        'rows.create.batch',
        table,
        { rows: [{ values: value('Pear') }, { values: value('Plum') }] },
        {
          records: [{ id: 'p1' }, { id: 'p2' }],
        },
      ),
      write('rows.create', table, { values: value('Lime') }, { id: 'l1' }),
      write('rows.create', other, { values: value('Elsewhere') }, { id: 'o1' }),
    ],
    table,
  );
  assert.equal(earlier.rows, 4);
  assert.deepEqual(earlier.created, [
    { recordId: 'p1', values: value('Pear') },
    { recordId: 'p2', values: value('Plum') },
    { recordId: 'l1', values: value('Lime') },
  ]);
});

test('a waiting row card is described by the change its saved call holds', () => {
  const field = '00000000-0000-4000-8000-000000000001';
  const row = value => ({ values: { [field]: { kind: 'text', value } } });
  assert.deepEqual(
    waitingCardChange({ tool: 'rows.create.batch', rows: ['Apple 1', 'Banana 2', 'Cherry 3', 'Date 4'].map(row) }),
    {
      tool: 'rows.create.batch',
      rows: 4,
      sample: ['Apple 1', 'Banana 2', 'Cherry 3'],
      summary: 'add 4 rows (Apple 1, Banana 2, Cherry 3, …) to',
    },
  );
  assert.equal(
    waitingCardChange({ tool: 'rows.create', values: row('Lime 10').values }).summary,
    'add 1 row (Lime 10) to',
  );
  assert.equal(
    waitingCardChange({ tool: 'rows.update', values: row('Kiwi 4').values }).summary,
    'change 1 row (Kiwi 4) in',
  );
  assert.equal(waitingCardChange({ tool: 'rows.delete' }).summary, 'delete 1 row from');
  assert.equal(
    waitingCardChange({ tool: 'rows.update.batch', rows: [row('Done'), row('Closed')] }).summary,
    'change 2 rows (Done, Closed) in',
  );
  assert.equal(waitingCardChange({ tool: 'rows.create', values: { name: 'not a field id' } }).summary, 'add 1 row to');
});

test('a request to see the draft first lasts through the questions it takes to prepare it', () => {
  const user = text => ({ role: 'user' as const, text });
  const bud = (text, rowReviews = []) => ({ role: 'assistant' as const, text, rowReviews });
  const ask = user('Add a contact for Rose, and show me the draft first.');
  const which = bud('Which table should it go in? I can see Contacts and Leads.');
  const joined = `${ask.text}\nContacts`;
  assert.equal(draftFirstRequest([ask]), ask.text);
  assert.equal(draftFirstRequest([ask, which, user('Contacts')]), joined);
  assert.equal(rowReviewPrefilter([ask, which, user('Contacts')], ['Contacts']), joined);
  assert.equal(
    draftFirstRequest([ask, which, user('Contacts'), bud('What is the phone number?'), user('555 0100')]),
    `${joined}\n555 0100`,
  );
  assert.equal(draftFirstRequest([ask, bud('Do you mean the Contacts table?'), user('Yes')]), `${ask.text}\nYes`);
  assert.equal(
    draftFirstRequest([ask, bud('Which table should I add it to?'), user('OK, Contacts')]),
    `${ask.text}\nOK, Contacts`,
  );
  for (const turns of [
    [ask, bud('Here is the draft: Rose. Should I add it?'), user('Yes')],
    [ask, bud('Here is the draft: Rose. Does this look right?'), user('Looks good')],
    [ask, bud('Here is the draft: Rose. Should I add it?'), user('Yes, add it please')],
    [ask, which, user('Contacts, go ahead')],
    [ask, which, user('Contacts, and just add it, no need for a draft')],
    [ask, which, user('Contacts. Skip the draft.')],
    [ask, which, user('Never mind')],
    [ask, bud('I could not find that table.'), user('Add Lime to Contacts')],
    [ask, bud('It is on the card. Anything else?', [{ table: 'Contacts', input: {} }]), user('Add Lime to Contacts')],
    [user('Add a contact for Rose.'), which, user('Contacts')],
  ])
    assert.equal(draftFirstRequest(turns), undefined, turns.at(-1)?.text);
});

test('a plan that continues by itself keeps waiting for what the person asked to see first', () => {
  const user = text => ({ role: 'user' as const, text });
  const bud = (text, rowReviews = []) => ({ role: 'assistant' as const, text, rowReviews });
  const ask = user('Make a table called Books, then import the file into it. Show me the import first.');
  const card = bud('The table is on its card.', [{ table: 'Books', input: {} }]);
  const resumed = user('Continue the plan. Approval results: Create the table: 1 applied.');
  const again = user('Continue the plan. Approval results: Load the file: 1 applied, 1 failed.');
  for (const turns of [
    [ask, card, resumed],
    [ask, resumed],
    [ask, card, resumed, bud('Which table should I use?'), user('Books')],
    [ask, card, resumed, card, again],
    [ask, bud('Which table should I use?'), user('Books'), card, resumed],
  ])
    assert.match(draftFirstRequest(turns) ?? '', /^Make a table called Books/);
  assert.doesNotMatch(draftFirstRequest([ask, card, resumed]) ?? '', /Continue the plan/);
  for (const turns of [
    [resumed],
    [user('Make a table called Books and import the file.'), card, resumed],
    [ask, card, user('Go ahead, no need to ask.'), card, resumed],
    [ask, card, resumed, card, user('Add Lime to Contacts.')],
    [ask, card, user('Start the saved plan: Import books.'), card, resumed],
    [ask, bud('Should I save it?'), user('Yes'), card, resumed],
  ])
    assert.equal(draftFirstRequest(turns), undefined, turns.at(-1)?.text);
});
