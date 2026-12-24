/* oxlint-disable tulipfarm/product-copy -- Phrases that people type, not application copy. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { asksForPreview, asksToActivateAgent, asksToEditAgent, asksToHoldSend } from '../src/hold-phrases.ts';

test('a request to wait is a hold wherever the person puts it', () => {
  for (const text of [
    'Here is what I want: preview first, then add the rows.',
    'Prepare the doc for my review.',
    'I want to check the rows before you add them.',
    'I need to review it first.',
    'Show me the rows before adding them.',
    'Note: only add it after I approve.',
    'Add row: Priya, but only after I approve.',
    'Add row: Priya once I confirm.',
    'Add row: Priya after I check it.',
    "Create a Tickets table. I'd like a look first.",
    'Create a Tickets table. I want to take a look first.',
    'Create a Tickets table, but let me have a look first.',
    'Create a Tickets table. Let me take a look before you do it.',
    'Create a Tickets table. I will review before it goes live.',
    'Create a Tickets table. Run it by me first.',
    'Create a Tickets table. Can I see it first?',
    'Create a Tickets table. Please ask before applying.',
    'Clean up the old rows, and ask before deleting them.',
    'Create an agent that triages mail. Please ask before creating it.',
    'Create an agent that triages mail, and ask before you create it.',
    'Update the triage agent instructions, but ask before changing anything.',
    'Update the triage agent to use Slack, and ask before you change it.',
    'Update the workflow to run daily, and ask before updating it.',
    'Create an agent that triages mail, but ask before turning it on.',
    'Clean up my old agents, and ask before archiving them.',
    'Fix the triage skill, and ask before publishing it.',
    'Update the workflow, and ask before enabling it.',
    'Update the triage agent, and ask before you go ahead.',
    "Create an agent that triages mail. I'll check the name, scope and limits before you create it.",
    "Create an agent that triages mail. I'll check the name, scope, and limits first.",
    'Create a Tickets table. Can I review the columns, please, before you create it?',
    'Update the triage agent instructions, but ask before replacing anything.',
    'Update the triage agent, and ask before you replace the instructions.',
    'Update the skill, and ask before you post it.',
    'Update the workflow, and ask before you send it live.',
    "Create an agent that triages mail. I'll check the name, use cases and limits before you create it.",
    "Create a Tasks table. I'll check the columns, order and types before you create it.",
    "Create a Tasks table. I'll review the name, start date and owner columns first.",
    "Create a Tasks table. I'll review it, and make any changes, before you save it.",
    "Create a Tasks table. I'll review it; please wait before you create it.",
  ])
    assert.equal(asksForPreview(text), true, text);
  for (const text of [
    "Email Priya the summary. To be clear: don't send it.",
    'Write the client email. It should wait for my approval before sending.',
    'Let me check the email first.',
  ])
    assert.equal(asksToHoldSend(text), true, text);
});

test('ordinary words inside the content are not a hold', () => {
  for (const text of [
    'I need to review the PR before Friday, add it to tasks.',
    'Add row: Call Bob when I check in.',
    'Add a task: send the report once I confirm the date.',
    'Create a reminder for when I check out of the hotel.',
    'Create an agent that answers email. It should wait for my approval before sending.',
    'Add a task: preview first.',
    'Create a Tickets table with a look and feel column.',
    'Take a look at the Orders table first, then create a Tickets table like it.',
    'Create a Tickets table so I can see open tickets first.',
    'Create a Tickets table so I can review tickets before each meeting.',
    'Create an agent that should ask before applying changes.',
    'Create a bot that can draft replies and ask before sending.',
    'Create an agent that triages mail, and ask before sending replies.',
    'Create an agent that triages mail, and ask before replying to anyone.',
    "Create the Tickets table now. I'll read the import instructions, put the ID column first.",
    'Create a Tickets table. No need to run it by me.',
    "Create a Tickets table. Don't run it by me.",
    "Create a Tickets table. You don't have to run it by me first.",
    "Create the Tickets table now. I'll read the import instructions; put the ID column first.",
    'Create a Tickets table. Can I see the Orders table, with the ID column first?',
    "I'll review the budget before the meeting, add it to tasks.",
  ])
    assert.equal(asksForPreview(text), false, text);
});

test('an activation request counts only when it is about this agent', () => {
  const others = ['Daily Digest', 'Weekly Summary Pro', 'Research and Planning'];
  const asks = text => asksToActivateAgent(text, ['Weekly Summary'], others);
  for (const text of [
    'Activate it.',
    'Activate this agent.',
    'Activate Weekly Summary.',
    'Activate the saved agent Weekly Summary now. I approve activation.',
    'Activate the agent named Weekly Summary.',
    'activate weekly summary',
    'The instructions look right. Activate Weekly Summary.',
    'Yes, please activate the Weekly Summary agent now.',
    'Can you activate Weekly Summary?',
    'Turn Weekly Summary on.',
    'Turn on “Weekly Summary”, please.',
    'Update the instructions to be shorter and activate it.',
    'Update Weekly Summary to use bullet points, then enable it.',
    'Activate Weekly Summary and Daily Digest.',
    "Don't activate Daily Digest. Activate Weekly Summary.",
    'Activate Research and Planning, and Weekly Summary.',
    'Save it and activate it.',
    'Please add the GitHub tool, save the changes, and activate Weekly Summary.',
    'Make it shorter and turn it on.',
    "Fix Weekly Summary's description, then activate it.",
    "Activate 'Weekly Summary'.",
    "Let's activate 'Weekly Summary' now.",
    "Change the greeting to 'Hello, team' and activate it.",
    'Hi Bud,\nplease activate Weekly Summary.',
    'Make it shorter\nActivate it',
    'The instructions look right, activate Weekly Summary.',
  ])
    assert.equal(asks(text), true, text);
  for (const text of [
    "Don't activate it yet.",
    "Don't activate Weekly Summary.",
    'Update Weekly Summary but do not activate it.',
    'Keep Weekly Summary inactive.',
    'Activate Weekly Summary. Actually, not yet.',
    'Activate Weekly Summary after I check the instructions.',
    'If the tests pass, activate Weekly Summary.',
    'If the tests pass,\nactivate Weekly Summary.',
    'Assuming the tests pass, activate Weekly Summary.',
    'Provided it works, activate Weekly Summary.',
    'As long as the tests pass, activate Weekly Summary.',
    'In case the tests pass, activate Weekly Summary.',
    'Whenever the tests pass, activate Weekly Summary.',
    'Suppose the tests pass, then activate Weekly Summary.',
    'Given that the tests pass, activate Weekly Summary.',
    'The moment the tests pass, activate Weekly Summary.',
    'Update it to be shorter as long as the tests pass, then activate it.',
    'Save it, assuming the tests pass, and activate it.',
    'Activate Weekly Summary. But only if the tests pass.',
    'Activate Weekly Summary\nif the tests pass',
    'Do the tests pass? Then activate it.',
    'With the tests green, activate Weekly Summary.',
    'Update the billing workflow and activate it.',
    'Update the billing agent and activate it.',
    'Update the instructions to open settings and activate it.',
    'Should I activate Weekly Summary?',
    'Did you activate Weekly Summary?',
    'Activate Daily Digest.',
    'Activate the saved agent Daily Digest.',
    'Keep the agent named Weekly Summary inactive.',
    'Activate Weekly Summary Pro.',
    'Activate Daily Digest, not Weekly Summary.',
    'Update Weekly Summary. Activate Daily Digest.',
    'Update Daily Digest and activate it.',
    'Change the reply to “Activate Weekly Summary.”',
    'Change the reply to “Activate Weekly Summary”',
    "Change the reply to 'Activate Weekly Summary.'",
    "Change the reply to 'Activate Weekly Summary'",
    "Change the reply to 'It's ready. Activate it.'",
    'Change the reply to ‘Update it, then activate it.’',
    'Change the reply to “It is ready. Activate Weekly Summary”',
    'Change the reply to “It is ready.\nActivate it.”',
    'Add a step: open settings, then activate it.',
    'Change the reply to: It is ready. Activate it.',
    'Make it open settings and activate it.',
    'Add this line: activate Weekly Summary.',
    'Tell people to open settings and activate it.',
    'Activate the billing workflow.',
    'Make the instructions shorter.',
  ])
    assert.equal(asks(text), false, text);
});

test('only a request that also asks for an edit may activate changed content', () => {
  const edits = text => asksToEditAgent(text, ['Weekly Summary'], ['Daily Digest']);
  for (const text of [
    'Update the instructions to be shorter and activate it.',
    'Update Weekly Summary to use bullet points, then enable it.',
    'Make it shorter\nActivate it',
    'Please add the GitHub tool, save the changes, and activate Weekly Summary.',
  ])
    assert.equal(edits(text), true, text);
  for (const text of [
    'Activate it.',
    'Activate the saved agent Weekly Summary now. I approve activation.',
    'The instructions look right. Activate Weekly Summary.',
    'Yes, please activate the Weekly Summary agent now.',
    'Update Daily Digest. Activate Weekly Summary.',
    'Activate Weekly Summary. The reply said “make it shorter”.',
  ])
    assert.equal(edits(text), false, text);
});
