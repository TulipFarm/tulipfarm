import assert from 'node:assert/strict';
import test from 'node:test';

import { accessTeamQuestion } from '../src/team-question.ts';

const asksForAccessTeam = (prompt: string) => accessTeamQuestion(prompt) !== undefined;
const suppliers = 'Two teams can supply read access to the Orders table.';

test('a question about where the agent gets its access is recognised however it is worded', () => {
  for (const question of [
    "Which team should provide the agent's table access?",
    "No agent or review card has been created yet. Which team should provide the agent's read access to Orders?",
    'Two teams can supply read access to Orders. Which should the agent be enrolled through?',
    `${suppliers} Which should the agent use?`,
    `${suppliers} Which should the agent's access come from?`,
    `${suppliers} Which should the agent be enrolled through? Operations only grants read on Orders, so it fits a read-only agent best.`,
    'Two teams can supply read access to Orders. Which team should provide table access?',
    'Which team should provide read access to Email Reports?',
    'Which team should provide read access to Orders and Refunds?',
    'Which team should the agent use for read-only access to the Shared Reports table?',
    'Which team should I enroll the agent in?',
    'Which team should the new agent use for table access?',
    'Which team do you want the agent to use?',
    'Which team would you like the agent to be enrolled in?',
    'Which team should the agent use to read Orders?',
    "Which team should the agent's access to Orders come from?",
    `${suppliers} Which should the agent use? Operations only grants read, so it fits best.`,
    'Which team’s access should the agent use?',
    'Which team should the agent use? Pick one below.',
    'Which team should the agent use? Operations is recommended.',
    'Two teams can supply read access to Orders. I recommend Operations. Which should the agent use?',
    'Two teams can supply read access to Orders. Which should the agent be enrolled through? Operations gives read-only; _admin carries broader rights.',
    'No agent has been created yet. Two teams can supply read access to Orders. Which should the agent use?',
    'Which of these teams should supply the agent’s read access?',
    'Choose the team that should provide the agent’s table access.',
    "Which team should provide the agent's table access? Choose one: Operations, Support",
  ])
    assert.equal(asksForAccessTeam(question), true, question);
});

test('a plain question about the agent’s own team counts only when nothing else was being discussed', () => {
  for (const question of [
    'Which team?',
    'Which team should the agent use?',
    'Which team should own this agent?',
    'Which team should the agent use? Choose one: Operations, Support',
  ])
    assert.equal(asksForAccessTeam(question), true, question);
  for (const question of [
    'The daily digest goes to one team. Which should the agent use?',
    'The daily digest goes to one team. Which team?',
    'Everyone has to read the daily digest. Which team should the agent use?',
    'Which team should the agent use? It will give that team access to the daily digest.',
    'The agent has read access to Orders, and the daily digest goes to one team. Which team should the agent use?',
    `The daily digest goes to one team. ${suppliers} Which should the agent use?`,
    `${suppliers} Which should the agent use? Operations grants read access, and the digest goes there.`,
    'Which team should the agent use? It will post the daily digest there.',
    'The agent has access to Orders. The daily digest goes to one team. Which should the agent use?',
    `${suppliers} Which should the agent use? Operations only grants read. The digest goes there too.`,
  ])
    assert.equal(asksForAccessTeam(question), false, question);
});

test('a question about a team for any other purpose is not consent to enroll the agent', () => {
  for (const question of [
    'Which team should receive the daily digest?',
    'Which team should own the Customers table?',
    'Which team should own the new table?',
    'Which team should handle table access requests?',
    'Which team should review data access requests?',
    'Which team should be blocked from table access?',
    'Which team should be notified about table access requests?',
    'Which team should not get table access?',
    'Which team should the agent not use for table access?',
    'Which team should the agent use for alerts?',
    'Which team should the agent use for table access requests?',
    'Which team should provide the agent’s table access and get the daily digest?',
    'Which team should provide read access reports?',
    'Which of these teams should lose read access to the Customers table?',
    'Which team should give Mia read access to Orders?',
    `${suppliers} Which should get the daily digest?`,
    `${suppliers} Which should the agent notify?`,
    'Which team should provide the agent’s table access? Which team gets the digest?',
    'Who on the team should have access?',
    'Mia starts on Monday. Which team should provide access?',
    'Which team should provide access? Mia starts on Monday.',
    'Mia needs to see Orders. Which team should provide read access to Orders?',
    'Which team should give the contractor managing this agent access to Orders?',
    'Which team should give the people who built the agent access?',
    'Which team should the person reviewing the agent use?',
    'Which team should give the contractor managing Mia’s agent access to Orders?',
    'Which team should the person reviewing Mia’s agent use?',
    'Which team should give the contractors managing each agent access to Orders?',
    'Which team should give the contractor and agent access to Orders?',
    'Teams can read Orders.',
    '',
  ])
    assert.equal(asksForAccessTeam(question), false, question);
});

test('everything the question says access is for is reported, so it can be checked against real tables', () => {
  for (const [question, targets] of [
    ['Which team should provide read access to Email Reports?', [['Email Reports']]],
    [
      'Which team should provide read access to the Orders and Refunds tables?',
      [['Orders and Refunds', 'Orders', 'Refunds']],
    ],
    ['Which team should give access to Mia?', [['Mia']]],
    ['Which team should provide access to new members?', [['new members']]],
    ['Which team should provide the access to Mia?', [['Mia']]],
    ["Which team should provide the agent's read access to Orders?", [['Orders']]],
    ['Which team should the agent use to access Slack?', [['Slack']]],
    ['Which team should the agent use to read emails?', [['emails']]],
    ['Which team should provide access to Mia for the agent pilot?', [['Mia for the agent pilot']]],
    ['Which team should provide access to the agent builders?', [['agent builders']]],
    ['Two teams can supply access to Slack. Which should the agent use?', [['Slack']]],
    [
      `${suppliers} Which should the agent use? Operations only grants read on Refunds, so it fits best.`,
      [['Orders'], ['Refunds']],
    ],
    ['Which team should give access to them?', [['them']]],
    ['Which team should provide table access?', []],
    ['Which team should provide access to the agent?', []],
    ['Which team should provide the agent’s access to this table?', []],
  ] as const) {
    const asked = accessTeamQuestion(question);
    assert.ok(asked, question);
    assert.deepEqual(asked.targets, targets, question);
  }
});

test('long team questions are read quickly', () => {
  for (const part of [
    'which team should the agent ',
    'the agent ',
    'access to ',
    'team. ',
    'Operations grants read on ',
    'I recommend ',
    ' ',
  ])
    for (const text of [part.repeat(20_000), `Which team should provide ${part.repeat(20_000)}?`, part.repeat(60)]) {
      const started = performance.now();
      asksForAccessTeam(text);
      assert.ok(performance.now() - started < 250, part);
    }
});
