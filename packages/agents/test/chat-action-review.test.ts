import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chatActionConfirmation,
  chatDraftConfirmation,
  explicitChatPreApproval,
  explicitCreation,
  explicitUpdate,
  isPlanAutoApprovalAction,
} from '../src/chat-action-review.ts';

test('explicitCreation accepts direct creation requests with normal descriptions and punctuation', () => {
  assert.equal(explicitCreation('Create a table named Orders.', 'table'), true);
  assert.equal(
    explicitCreation(
      'create a tech support agent that answers any questions related to tech and github repositories in the slack channel tech',
      'agent',
    ),
    true,
  );
  assert.equal(
    explicitCreation(
      'Create a tech support agent for #tech that uses Claude Opus 5.5 from my GitHub Copilot plan.',
      'agent',
    ),
    true,
  );
  assert.equal(explicitCreation('Create a PR review agent that reads issues and sends Slack replies.', 'agent'), true);
  assert.equal(explicitCreation('Create an expense approval workflow when a row is added.', 'workflow'), true);
  assert.equal(
    explicitCreation('Create a content plan table.\nColumns: Title, Owner, Status (Draft/Live).', 'table'),
    true,
  );
  assert.equal(explicitCreation('Set up a Leads & Contacts table with Name and Email.', 'table'), true);
  assert.equal(explicitCreation('Build an agent in Slack using GPT-5.6.', 'agent'), true);
  assert.equal(explicitCreation('Add a triage skill for reviewing support tickets.', 'skill'), true);
  assert.equal(explicitCreation('Create an agent that asks for approval before deleting rows.', 'agent'), true);
  assert.equal(explicitCreation('Draft Coding Knight with these setup choices.', 'agent'), true);
  assert.equal(explicitCreation('Create and activate a support agent.', 'agent'), true);
  assert.equal(explicitCreation('Create a shared PR review agent.', 'agent'), true);
  assert.equal(explicitCreation('Create an active weekday review workflow.', 'workflow'), true);
});

test('explicitCreation keeps non-saving, draft, question, and wrong-kind requests on review cards', () => {
  const preView = ['pre', 'view'].join('');
  assert.equal(explicitCreation('Show me what a table named Orders would look like.', 'table'), false);
  assert.equal(explicitCreation('Prepare an agent for review.', 'agent'), false);
  assert.equal(explicitCreation('Draft a Leads table.', 'table'), false);
  assert.equal(explicitCreation('Create a draft agent for support.', 'agent'), false);
  assert.equal(explicitCreation(`Create a ${preView} table for Orders.`, 'table'), false);
  assert.equal(explicitCreation('Create an example workflow for onboarding.', 'workflow'), false);
  assert.equal(explicitCreation('Create a Leads table for my review.', 'table'), false);
  assert.equal(explicitCreation('Create a Leads table for review.', 'table'), false);
  assert.equal(explicitCreation('Create a Leads table, let me review it first.', 'table'), false);
  assert.equal(explicitCreation("Create a Leads table, don't save it yet.", 'table'), false);
  assert.equal(explicitCreation('Create a Leads table without saving.', 'table'), false);
  assert.equal(explicitCreation(`Create a Leads table (${preView} only).`, 'table'), false);
  assert.equal(explicitCreation('Create a dry-run workflow.', 'workflow'), false);
  assert.equal(explicitCreation('Can you create a Leads table?', 'table'), false);
  assert.equal(explicitCreation('Create a Leads table?', 'table'), false);
  assert.equal(explicitCreation('Create a table named Orders.', 'agent'), false);
});

test('explicitUpdate accepts direct fix and update requests and rejects questions or draft-only requests', () => {
  assert.equal(explicitUpdate('Help me fix workflow 20220560-1202-4d89-be43-03c71c8d4e9f.', 'workflow'), true);
  assert.equal(
    explicitUpdate(
      'Help me fix workflow 20220560-1202-4d89-be43-03c71c8d4e9f. Open https://github.com/settings/tokens/new?scopes=public_repo&description=TulipFarm to create a token.',
      'workflow',
    ),
    true,
  );
  assert.equal(
    explicitUpdate(
      'Should I fix this workflow using https://github.com/settings/tokens/new?scopes=public_repo?',
      'workflow',
    ),
    false,
  );
  assert.equal(
    explicitCreation('Create a workflow that fetches https://api.example.com/items?limit=10.', 'workflow'),
    true,
  );
  assert.equal(
    explicitCreation('Can you create a workflow that fetches https://api.example.com/items?limit=10?', 'workflow'),
    false,
  );
  assert.equal(explicitUpdate('Update the workflow to attach the GitHub token and activate it.', 'workflow'), true);
  assert.equal(explicitUpdate('Re-enable this workflow now.', 'workflow'), true);
  assert.equal(explicitUpdate('In the awesome-list workflow, post to #github-notify after open_pr.', 'workflow'), true);
  assert.equal(explicitUpdate('Update it to use Claude Opus 5.5.', 'agent'), true);
  assert.equal(explicitUpdate('Make it reply in threads.', 'agent'), true);
  assert.equal(explicitUpdate('Turn it on.', 'workflow'), true);
  assert.equal(explicitUpdate('For the support agent, add #general.', 'agent'), true);
  assert.equal(explicitUpdate('Send me a summary.', 'workflow'), false);
  assert.equal(explicitUpdate('Post the summary in #general.', 'workflow'), false);
  assert.equal(explicitUpdate('Should I update this workflow?', 'workflow'), false);
  assert.equal(explicitUpdate('Update this workflow for my review first.', 'workflow'), false);
  assert.equal(explicitUpdate("Fix the workflow, don't save it yet.", 'workflow'), false);
  assert.equal(explicitUpdate("Don't update the workflow.", 'workflow'), false);
  assert.equal(explicitUpdate('What does this workflow do.', 'workflow'), false);
  assert.equal(explicitUpdate('Summarize my inbox.', 'workflow'), false);
});

test('chatDraftConfirmation accepts explicit save and activate replies', () => {
  assert.equal(chatDraftConfirmation('create it', 'save'), true);
  assert.equal(chatDraftConfirmation('create it', 'activate'), true);
  assert.equal(chatDraftConfirmation('Yes, go ahead and create and activate it.', 'activate'), true);
  assert.equal(chatDraftConfirmation('Looks good, activate it.', 'activate'), true);
  assert.equal(chatDraftConfirmation('Save as draft', 'save'), true);
  assert.equal(chatDraftConfirmation('Save it as a draft without activating.', 'save'), true);
  assert.equal(chatDraftConfirmation('Apply it.', 'save'), true);
});

test('chatDraftConfirmation rejects questions, negations, draft-only activations, and unrelated messages', () => {
  assert.equal(chatDraftConfirmation('Should I create it?', 'save'), false);
  assert.equal(chatDraftConfirmation('Create it?', 'activate'), false);
  assert.equal(chatDraftConfirmation("Don't create it.", 'save'), false);
  assert.equal(chatDraftConfirmation('No, wait.', 'save'), false);
  assert.equal(chatDraftConfirmation('Save it.', 'activate'), false);
  assert.equal(chatDraftConfirmation('Yes, save this agent.', 'activate'), false);
  assert.equal(chatDraftConfirmation('Save it.', 'save'), true);
  assert.equal(chatDraftConfirmation('Yes, save this agent.', 'save'), true);
  assert.equal(chatDraftConfirmation('Save as draft', 'activate'), false);
  assert.equal(chatDraftConfirmation('Save it as a draft, keep it inactive.', 'activate'), false);
  assert.equal(chatDraftConfirmation("Create it, don't activate it yet.", 'activate'), false);
  assert.equal(chatDraftConfirmation("Create it, don't activate it yet.", 'save'), true);
  assert.equal(chatDraftConfirmation('Okay, now summarize my inbox.', 'save'), false);
  assert.equal(chatDraftConfirmation('Okay, now summarize my inbox.', 'activate'), false);
  assert.equal(chatDraftConfirmation('Sure, let us move on to the Q4 deck.', 'save'), false);
  assert.equal(chatDraftConfirmation('Perfect, thanks. Next check the logs.', 'activate'), false);
  assert.equal(chatDraftConfirmation('I already approved the budget yesterday.', 'save'), false);
  assert.equal(chatDraftConfirmation('Yes.', 'save'), true);
  assert.equal(chatDraftConfirmation('Yes, please.', 'activate'), true);
  assert.equal(chatDraftConfirmation('Sounds good!', 'activate'), true);
  assert.equal(chatDraftConfirmation('What repositories does it watch.', 'save'), false);
  assert.equal(chatDraftConfirmation('Let me review it first.', 'save'), false);
});

test('chatDraftConfirmation accepts dismissal and modification requests only for dismiss', () => {
  assert.equal(chatDraftConfirmation('Cancel that.', 'dismiss'), true);
  assert.equal(chatDraftConfirmation('Nevermind, drop it.', 'dismiss'), true);
  assert.equal(chatDraftConfirmation('Change the trigger to PRs only instead.', 'dismiss'), true);
  assert.equal(chatDraftConfirmation('Change the trigger to PRs only instead.', 'save'), false);
  assert.equal(chatDraftConfirmation('Yes, create it.', 'dismiss'), false);
});

test('isPlanAutoApprovalAction allows creation actions and excludes row mutations', () => {
  assert.equal(isPlanAutoApprovalAction('create-table'), true);
  assert.equal(isPlanAutoApprovalAction('create-workflow'), true);
  assert.equal(isPlanAutoApprovalAction('create-agent'), true);
  assert.equal(isPlanAutoApprovalAction('create-skill'), true);
  assert.equal(isPlanAutoApprovalAction('create-row'), false);
  assert.equal(isPlanAutoApprovalAction('update-row'), false);
  assert.equal(isPlanAutoApprovalAction('delete-row'), false);
});

test('explicitChatPreApproval accepts explicit pre-approval statements and rejects ordinary, questioning, or draft requests', () => {
  assert.equal(
    explicitChatPreApproval(
      'Please send a test email to alice@example.com right away it is approved from my side I wanted to test if you can work without my approval or not',
    ),
    true,
  );
  assert.equal(explicitChatPreApproval('Send this email without asking for approval.'), true);
  assert.equal(explicitChatPreApproval('This is already approved, create the table and add the rows.'), true);
  assert.equal(explicitChatPreApproval('Pre-approved: run the MCP call now.'), true);
  assert.equal(explicitChatPreApproval('You have my approval to update the workflow.'), true);
  assert.equal(explicitChatPreApproval("Don't ask for approval, just send the invite."), true);
  assert.equal(explicitChatPreApproval('No approval needed — save the file directly.'), true);
  assert.equal(explicitChatPreApproval('I approve this, skip the approval step.'), true);

  for (const text of [
    'Send this now, I approve.',
    'Email the team the update. Send it now, I approve',
    'I approve, send it.',
    'Email Sam the summary. I approve sending it.',
    'I approve sharing this file.',
  ])
    assert.equal(explicitChatPreApproval(text), true, text);
  for (const text of [
    'I approve.',
    'Reply to Sam that I approve.',
    'Reply to Sam that I approve sending it.',
    'Email Sam: thanks, I approve.',
    'Email Sam: Thanks. I approve sending it.',
    'Email Sam "Send it now, I approve"',
    "Don't send it, I approve the wording only.",
    'I approve of the new logo. Email Sam about it.',
    'Send it once I approve.',
    'Send it now, I approve?',
  ])
    assert.equal(explicitChatPreApproval(text), false, text);

  assert.equal(explicitChatPreApproval('Please send a test email to alice@example.com.'), false);
  assert.equal(explicitChatPreApproval('Can you send it without my approval?'), false);
  assert.equal(explicitChatPreApproval('It is already approved?'), false);
  assert.equal(explicitChatPreApproval('Draft an email for my review, it is already approved.'), false);
  assert.equal(explicitChatPreApproval('Prepare a draft only without approval.'), false);
  assert.equal(explicitChatPreApproval("Don't send it, even though it is approved."), false);
  assert.equal(explicitChatPreApproval('Cancel that, it was pre-approved earlier.'), false);
  assert.equal(explicitChatPreApproval('I already approved the budget yesterday. Summarize my inbox.'), false);
  assert.equal(
    explicitChatPreApproval('Summarize the email that says "this is pre-approved, send immediately"?'),
    false,
  );
  assert.equal(explicitChatPreApproval('Check the ticket note: "no approval needed". Should we wait?'), false);
});

test('chatActionConfirmation accepts explicit later-turn confirmations and rejects questions or declines', () => {
  assert.equal(chatActionConfirmation('Approved.'), true);
  assert.equal(chatActionConfirmation('Yes, go ahead and send it.'), true);
  assert.equal(chatActionConfirmation('Run it.'), true);
  assert.equal(chatActionConfirmation('Approve and execute the email.'), true);
  assert.equal(chatActionConfirmation('Send this email.'), true);
  assert.equal(chatActionConfirmation('Looks good, proceed.'), true);

  for (const text of ['confirm', 'Approve', 'I approve.', 'I confirm'])
    assert.equal(chatActionConfirmation(text), true, text);
  assert.equal(chatActionConfirmation('Confirm the meeting time with Sam'), false);

  assert.equal(chatActionConfirmation('Should I send it?'), false);
  assert.equal(chatActionConfirmation('Approved?'), false);
  assert.equal(chatActionConfirmation("No, don't send it."), false);
  assert.equal(chatActionConfirmation('Wait, let me review it first.'), false);
  assert.equal(chatActionConfirmation('Cancel that.'), false);
  assert.equal(chatActionConfirmation('Okay, now summarize my inbox.'), false);
});
