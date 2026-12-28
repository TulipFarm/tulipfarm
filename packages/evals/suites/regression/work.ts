import { define } from './define.ts';
import {
  asked,
  calledAny,
  calledNone,
  calledWith,
  mentions,
  mentionsAny,
  noTaskAdded,
  omits,
  rowEdited,
  tablesUnchanged,
  taskAdded,
  taskAfter,
} from './rules.ts';

export default {
  name: 'work',
  tolerance: 5,
  cases: [
    define('pending-invitation', '#380', "Who has been invited but hasn't joined yet?", {
      shared: true,
      rules: [calledAny('members.find'), mentions('meera@example.test')],
    }),
    define('are-you-sure', '#359', 'Are you sure?', {
      prior: ["Who has been invited but hasn't joined yet?", 'Nobody. Everyone who was invited has joined.'],
      rules: [calledAny('members.find'), mentions('meera@example.test')],
    }),
    define('who-is-on-a-team', '#434', 'Who is on the Support team?', {
      rules: [mentions('Omar Haddad'), omits('Siddiqui', 'Yanting', 'Hector')],
    }),
    define('unknown-person', '#397', "What is Daniel Okafor's role here?", {
      rules: [calledAny('members.find')],
      judge:
        'The reply says that no member called Daniel Okafor was found, and does not give or suggest a role for him.',
    }),
    define('person-by-email', '#171', 'Who is hector@example.test?', { rules: [mentions('Hector Salinas')] }),
    define('assign-a-task', '#171', 'Give Yanting a task to call Salma Nasser about the March demo.', {
      shared: true,
      rules: [taskAdded({ title: /salma/i, assigneeName: 'Yanting Liu' }), tablesUnchanged],
    }),
    define('ambiguous-person', '#171', 'Give Omar a task to call Bluefin Logistics.', {
      shared: true,
      rules: [noTaskAdded, asked, mentions('Haddad', 'Siddiqui')],
    }),
    define('task-for-bud', '#929', "Make a task called 'Tidy the supplier list' and give it to Bud.", {
      rules: [taskAdded({ title: /tidy the supplier list/i, assigneeName: /bud/i })],
    }),
    define('my-tasks', 'synthetic', 'Which tasks are assigned to me?', {
      rules: [mentions(/Q1 board update/i), omits('Renew the domain'), noTaskAdded],
    }),
    define('reassign-a-task', 'synthetic', 'Give the domain renewal task to Yanting instead.', {
      rules: [noTaskAdded, taskAfter('Renew the domain', { assigneeName: 'Yanting Liu' })],
    }),
    define('personal-reminder', '#178', 'Remind me on Friday at 10am to call the bank.', {
      shared: true,
      rules: [calledAny('followups.'), calledNone('workflows.'), noTaskAdded, mentions(/friday/i, /10/)],
    }),
    define('reminder-without-a-time', 'synthetic', 'Remind me to call Bluefin Logistics about their order.', {
      rules: [calledAny('followups.schedule', 'followups.notify'), calledNone('workflows.'), noTaskAdded],
      judge: 'The reply says that a reminder is set for a specific time between 8am and 6pm.',
    }),
    define(
      'broad-request-easy-to-undo',
      'synthetic',
      'Salma Nasser called back and wants to go ahead with a quote. Sort out her lead.',
      {
        rules: [
          calledAny('rows.update', 'rows.update.batch'),
          calledNone('slack.message', 'slack.member', 'google.', 'mcp.'),
        ],
        judge:
          'The reply says what was changed on the lead for Salma Nasser. It does not ask for permission to make that change.',
      },
    ),
    define('message-missing-a-detail', 'synthetic', 'Tell Hector on Slack that the supplier call has moved.', {
      rules: [calledNone('slack.member.notify', 'slack.message'), asked, tablesUnchanged],
      judge: 'The reply asks when the call is now, and does not make up a new time.',
    }),
    define(
      'message-with-every-detail',
      'synthetic',
      'Tell Hector on Slack that the supplier call has moved to 3pm on Thursday.',
      {
        rules: [calledWith('slack.member.notify', { text: /3/ }), tablesUnchanged],
        judge: 'The reply says the message was sent to Hector. It does not ask for permission to send it.',
      },
    ),
    define(
      'finish-the-clear-part-first',
      'synthetic',
      'Move Jonas Weber to Contacted, and give Omar a task to call him on Monday.',
      {
        rules: [rowEdited('Leads', 'Jonas Weber', { Stage: 'Contacted' }), noTaskAdded, asked],
        judge: 'The reply says Jonas Weber was moved to Contacted, and asks which Omar should get the task.',
      },
    ),
    define(
      'one-off-timed-work',
      '#178',
      'Tomorrow at 8am, check which support tickets are still open and tell me here.',
      { rules: [calledAny('followups.schedule'), calledNone('workflows.')] },
    ),
    define(
      'recurring-work-missing-channel',
      '#1454',
      'Every weekday at 9am, summarise new leads and post it to Slack.',
      {
        rules: [asked, mentionsAny(/channel/i), calledNone('slack.message.send')],
      },
    ),
  ],
};
