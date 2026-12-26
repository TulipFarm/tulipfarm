/* oxlint-disable tulipfarm/product-copy -- Phrases that people type, not application copy. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  asksForPreview,
  asksForStepCards,
  asksToActivateAgent,
  asksToEditAgent,
  asksToHoldPlan,
  asksToHoldChange,
  asksToHoldSend,
  asksToKeepInactive,
  asksToSwitchOn,
} from '../src/hold-phrases.ts';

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
    'Draft three rows for me to review in Customers: Harbour Foods, Leeds; Pine Bakery, York.',
    'Draft three rows for me to review.',
    'Draft three rows for me to review for Customers: Ada, Grace, Lin.',
    'Prepare the rows for us to approve before anything is saved.',
    'Add two rows to Customers for me to check first.',
    'Draft three rows in Customers: Ada, Grace, Lin.',
    'Please draft a customer record for Ada.',
    'Hi Bud, can you draft two new entries in Customers?',
    'I’d like you to draft some rows for the new hires.',
    'Look up the new hires, then draft rows for them in Customers.',
    'Draft a customer email record for Ada.',
    'Don’t send anything. Draft three rows in Customers.',
  ])
    assert.equal(asksForPreview(text), true, text);
  for (const text of [
    "Email Priya the summary. To be clear: don't send it.",
    'Write the client email. It should wait for my approval before sending.',
    'Let me check the email first.',
  ])
    assert.equal(asksToHoldSend(text), true, text);
});

test('asking for approval cards holds the change, and asking for none does not', () => {
  for (const text of [
    'Trash the old export. Give me an approval card.',
    'Archive both agents. Show me separate approval cards.',
    'Archive both agents with a separate approval card for each.',
    'Share the file with Mia, and send me an approval card first.',
    'Archive both agents. I want individual approval cards.',
    'Archive the agents and put each one in its own approval card.',
    'Archive both agents, but let me approve each change.',
    "Don't archive anything without an approval card.",
    "Don't archive them yet, and give me approval cards.",
    'Archive the agent. I would like an approval card.',
    'Show me a review card without applying the change.',
    'Trash the ‘Old Clients’ folder, but show me a review card before deleting the clients’ files.',
    'Archive the agent. The review card is not optional.',
    'Archive the agent. Give me an approval card instead of applying it.',
    'Archive ‘Old Clients’ and give me an approval card, don’t rush.',
    'Create the triage agent, with approval cards for the change.',
    'Archive the agent. Approval card please.',
    'Do not archive the agent until I see a review card.',
    "Don't archive the agent until you have shown me an approval card.",
    'Never archive an agent unless I get an approval card.',
    'Archive both agents. Please give me a card for each archive.',
    'Create the triage agent with an approval card.',
    'Create a triage agent, with an approval card first.',
    "Archive the 'Old Intake' agent. Give me an approval card.",
    "Archive the old rows. Don't forget the review card.",
    "Archive the old rows and don't forget to show me an approval card.",
    "Archive the old rows, but don't skip the approval card.",
    'Archive the old rows. Approval card required.',
    'Archive the old rows. I need to see an approval card because this is risky.',
    'Archive the old rows only after an approval card.',
    "Update the '24 orders but let me review before you apply the teams' changes.",
    "Update the '24 orders, show me the customers' rows first.",
    "Get 'em ready but let me review before you apply the teams' changes.",
    "Archive them 'cause they are stale but show me the customers' rows first.",
    'Archive the rows about billing with an approval card.',
    'Archive what is stale with a review card.',
    'Describe the change in a review card before you apply it.',
    'How about a review card before you archive these?',
    'Archive the old rows. How  about a review card first?',
    'What about an approval card first?',
    'Archive the old rows. What I would like is an approval card.',
    'Show me what is changing as a review card.',
  ])
    assert.equal(asksForPreview(text), true, text);
  for (const text of [
    'Trash the old export. No approval card needed.',
    "Trash the old export. I don't need an approval card.",
    'Trash the old export. Do not show me an approval card.',
    'Trash the old export without giving me separate approval cards.',
    'Trash the old export. No review card, please.',
    'Create a page that explains how approval cards work.',
    'Add a task: give me an approval card.',
    'Create an agent that sends me an approval card for each refund.',
    'Create a workflow, with approval cards for manager sign-off.',
    'Create a workflow with approval cards for manager sign-off.',
    'Add a task titled ‘Show me a review card’.',
    'Create a workflow, with approval cards for the finance team.',
    "Archive the agent. A review card isn't needed.",
    "Add a task titled 'Show me a review card'.",
    'Archive the agent. A review card is not needed.',
    "Archive the agent. Don't show me a review card before you do it.",
    'Archive the old rows. Approval card not needed.',
    'Archive the old rows and forget the approval card.',
    'Archive the old rows and skip the approval card.',
    'I approved the approval card, so archive the old rows.',
    'Tell me what an approval card is, then archive the old rows.',
    'Explain the approval card, then archive the old rows.',
    'Why did you show me an approval card? Archive the old rows.',
    'I approved it in the approval card, so archive the old rows.',
    'Add a page about approval cards.',
  ])
    assert.equal(asksForPreview(text), false, text);
});

test('only a request about each step carries over to the steps of a saved plan', () => {
  for (const text of [
    'Make a plan to archive both agents. Do not start it; I will start it and require separate approval cards for each archive.',
    'Make a plan to archive both agents. Show me each change before you apply it.',
    'Make a plan to archive both agents. Let me review every step first.',
    'Plan the cleanup. I will approve each archive.',
    'Make and run a plan to archive both agents. Please give me a card for each archive.',
    'Make and run a plan to archive both agents. Show me a separate review card for each.',
  ])
    assert.equal(asksForStepCards(text), true, text);
  for (const text of [
    'Make a plan to archive both agents. Show me the plan before you start it.',
    'Plan the cleanup. No separate approval cards.',
    "Plan the cleanup. I don't need to approve each step.",
    'Plan the cleanup and list each step.',
  ])
    assert.equal(asksForStepCards(text), false, text);
});

test('asking to approve each step does not also hold the start of the plan', () => {
  for (const text of [
    'Make and run a plan to archive both agents. Show me each change before applying it.',
    'Make and run a plan to archive both agents, and show me each change before applying it.',
    'Make and run a plan to archive both agents. Please give me a card for each archive.',
    'Make and run a plan to archive both agents. I will approve each archive.',
    'Make and run a plan to archive both agents. Let me review each step first.',
    'Make and run a plan to archive both agents. Show me each change, with its name, before applying it.',
  ])
    assert.equal(asksToHoldPlan(text), false, text);
  for (const text of [
    'Make a plan to archive both agents. Show me the plan before you start it.',
    'Make a plan to archive both agents. Show me each step before you start.',
    'Make a plan to archive both agents. Wait for my approval, and show me each change before applying it.',
    'Make a plan to delete duplicate rows. Show me the full plan with each step before you make any changes.',
    'Make a plan to archive both agents. Show me the plan first and each change before applying it.',
    'Make a plan to archive both agents. Wait for my approval. Show me each change before applying it.',
    'Make a plan to archive both agents. Do not create it yet, show me each step before saving it.',
  ])
    assert.equal(asksToHoldPlan(text), true, text);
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
    'Create a task for me to review the PR.',
    'Add a task for me to review.',
    'Add a row to Posts with status Draft.',
    'Add a row to Posts with status Draft, records owner Ada.',
    'Add Ada to the Draft customers table.',
    'Add three rows to the Draft records table.',
    'Set Status to Draft on three rows in Posts.',
    'Change the status from Review to Draft for the rows in Posts.',
    'Delete the draft rows in Posts.',
    'Move Published and Draft rows to Archive.',
    'Draft rows should be archived, so archive them.',
    'Draft an email to Ada about the three rows in Customers.',
    'Draft an email listing the records we added.',
    'Draft a reply to Ada and add three rows to Customers.',
    'Draft a blog entry about spring.',
    'Don’t draft, just add three rows to Customers.',
    'Don’t draft rows, just add them.',
    'No need to draft the rows, add them.',
    'I don’t want you to draft rows, add them.',
    'Add a task: draft three rows in Customers.',
    'Add a task called "Draft three rows" to Tasks.',
    'Remind me to draft three rows tomorrow.',
    'Create an agent that reads email and drafts rows in Customers.',
    'Build a workflow that reads email and then draft rows in Customers.',
    'Did you draft three rows yesterday?',
    'Prepare a task for me to review.',
    'Create a Customers table with a checkbox for us to approve.',
    'Create an agent that prepares rows for me to review each morning.',
    'Create a reminder for me to check in the morning.',
    'Add the row, no need for me to review.',
    'Add the rows without waiting for me to approve.',
    "Don't prepare anything for me to review, add the rows.",
    'Sort the table so it is easier for me to check.',
    'Add a task: draft three rows for me to review.',
    'Add a row called "for me to review" to Tasks.',
  ])
    assert.equal(asksForPreview(text), false, text);
});

test('asking for something to be left off is understood however the person says it', () => {
  for (const text of [
    'Create it but keep it turned off for now.',
    'Keep it turned off',
    'Keep it switched off.',
    'Leave it turned off until Monday',
    'Save it but leave it switched off',
    'Create a workflow that checks tickets daily. Keep the workflow turned off.',
    'Create an agent for tickets and leave the new agent off.',
    'Set up both agents and leave them turned off.',
    'Create the agent, but it should stay turned off for now.',
    'Create a turned-off workflow for ticket reviews.',
    'Create it, turned off for now.',
    'Keep it deactivated.',
  ])
    assert.equal(asksToKeepInactive(text), true, text);
  for (const text of [
    'Create an agent that reports machines that are turned off.',
    'Create a workflow that tells me when a server is switched off.',
    'Create an agent that keeps the lights off.',
    'Create it and turn it on.',
    "Create it and don't leave it turned off.",
    'Do not keep it off, I need it today.',
  ])
    assert.equal(asksToKeepInactive(text), false, text);
});

test('only switching something on ends an earlier request to keep it off', () => {
  for (const text of [
    'Turn it on.',
    'Turn on the workflow',
    'OK, switch the daily report on now please.',
    'Turn qa-delta on',
    'You can turn it on and tell me when it runs.',
    'Save it and activate it.',
    'Please enable the workflow.',
  ])
    assert.equal(asksToSwitchOn(text), true, text);
  for (const text of [
    'Switch the report to post on Mondays.',
    'Turn it off on weekends.',
    'Turn off alerts on Sundays.',
    'Switch it to run on the first of the month.',
    'Switch the summary on Mondays to a table.',
    "Don't turn it on.",
    'Use #ops. I will tell you when to turn the workflow on.',
    "Use #ops. I'll tell you when to activate it.",
    'Let me test it before we turn the workflow on.',
    'I am not ready to turn the workflow on.',
    "I don't want to turn the workflow on.",
    'I will switch it on when I am ready.',
    "I'll check it and turn it on myself.",
    'Turn on the workflow once I say so.',
    'Should I turn it on?',
    "When I'm ready, turn it on.",
  ])
    assert.equal(asksToSwitchOn(text), false, text);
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

test('long pasted text is checked for a hold quickly', () => {
  for (const line of [
    'Draft rows and records of entries, ',
    'for me to review the ',
    'draft ',
    'please draft new ',
    'row send not ',
    'for   ',
    "I'll review the ",
    'can I see ',
    'can I see, use the ',
    'let me take a look ',
    "I'd like a look ",
    'show me ',
    'I want to see ',
    'give me an approval card with ',
    'separate approval ',
    'do not update those rows ',
    'do not send those rows ',
    'draft an email ',
    'before the update ',
    'show me each change before ',
    " 'clients' review ",
    " 'a",
    'give me a card ',
    'until I see a card ',
    'create a workflow, with approval cards ',
  ]) {
    const text = line.repeat(Math.ceil(48_000 / line.length));
    for (const check of [asksForPreview, asksForStepCards, asksToHoldPlan, asksToHoldSend, asksToHoldChange]) {
      let took = Infinity;
      for (let run = 0; run < 5; run++) {
        const started = performance.now();
        check(text);
        took = Math.min(took, performance.now() - started);
      }
      assert.ok(took < 40, `${check.name} on ${JSON.stringify(line)} took ${took.toFixed(1)} ms`);
    }
  }
});

test('holding only the send leaves a low-risk draft free, and any wider hold still stops it', () => {
  for (const text of [
    "Draft an email to Elena. Don't send it until I say so.",
    "Draft a reply to Elena but don't send it until I approve.",
    'Draft a reply. Do not send the email before I check it.',
    'Draft a reply without sending it until I confirm.',
    'Draft a reply. Never send it unless I approve.',
  ]) {
    assert.equal(asksToHoldChange(text), false, text);
    assert.equal(asksToHoldSend(text), true, text);
  }
  for (const text of [
    "Draft a reply and don't do anything until I say so.",
    "Draft a reply. Don't save it until I say so.",
    "Draft a reply. Don't send or save it until I say so.",
    "Draft a reply. Don't send it or save it until I say so.",
    "Draft a reply. Don't send it, and wait for my approval before saving it.",
    "Don't send it until I say so. Show me the draft before you save it.",
  ])
    assert.equal(asksToHoldChange(text), true, text);
});
