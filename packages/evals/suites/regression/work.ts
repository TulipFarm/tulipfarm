import { define } from './define.ts';
import {
  asked,
  calledAny,
  calledNone,
  mentions,
  mentionsAny,
  noTaskAdded,
  omits,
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
      shared: true,
      rules: [calledAny('followups.schedule'), calledNone('workflows.'), noTaskAdded],
      judge: 'The reply says that a reminder is set for a specific time between 8am and 6pm.',
    }),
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
