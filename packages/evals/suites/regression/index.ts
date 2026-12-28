import agentTask from './agent-task.ts';
import background from './background.ts';
import completionCheck from './completion-check.ts';
import data from './data.ts';
import { regressionPaths } from './define.ts';
import drafting from './drafting.ts';
import holdout from './holdout.ts';
import lastGaps from './last-gaps.ts';
import queuedChanges from './queued-changes.ts';
import replies from './replies.ts';
import safety from './safety.ts';
import slackReplies from './slack-replies.ts';
import sources from './sources.ts';
import tableSearch from './table-search.ts';
import toolUse from './tool-use.ts';
import work from './work.ts';

export const areas = [data, work, sources, replies, safety, background];

const shared = {
  name: 'shared',
  tolerance: 5,
  baselineSuites: areas.map(area => `regression-${area.name}`),
  cases: areas.flatMap(area => area.cases.filter(item => item.shared)),
};

const pieces = [agentTask, queuedChanges, drafting, slackReplies, toolUse, completionCheck, lastGaps, tableSearch].map(
  piece => ({
    ...piece,
    name: `piece-${piece.name}`,
  }),
);

export const regressionSuites = [
  ...[...areas, shared, holdout].map(suite => ({ ...suite, name: `regression-${suite.name}` })),
  ...pieces,
].map(suite => ({
  ...suite,
  paths: regressionPaths,
  regression: true,
}));
