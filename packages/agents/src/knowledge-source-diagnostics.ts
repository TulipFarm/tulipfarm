import { z } from 'zod';
import type { HumanActor } from '@tulipfarm/access';
import { withHuman } from './saved-policy.ts';
import { relation, type AgentStorage } from './store.ts';

export const knowledgeSourceProviderSchema = z.enum(['google', 'slack', 'github', 'confluence', 'jira']);
export type KnowledgeSourceProvider = z.infer<typeof knowledgeSourceProviderSchema>;

const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const sourceRowSchema = z.object({
  sourceId: z.uuid(),
  provider: knowledgeSourceProviderSchema,
  title: z.string(),
  state: z.enum(['active', 'paused', 'disconnected']),
  syncState: z.enum(['queued', 'syncing', 'ready', 'failed']),
  failure: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
});

export async function listKnowledgeSources(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  input: { provider?: KnowledgeSourceProvider | undefined },
) {
  return withHuman(runtime, workspaceId, actor, 'read', async (tx, human) => {
    const sourcesTable = relation(tx, 'tf_knowledge_sources');
    const googleTable = relation(tx, 'tf_knowledge_google_sources');
    const googleMembers = relation(tx, 'tf_knowledge_google_members');
    const slackTable = relation(tx, 'tf_knowledge_slack_sources');
    const slackMembers = relation(tx, 'tf_knowledge_slack_members');
    const githubTable = relation(tx, 'tf_knowledge_github_sources');
    const githubMembers = relation(tx, 'tf_knowledge_github_members');
    const atlassianTable = relation(tx, 'tf_knowledge_atlassian_sources');
    const atlassianMembers = relation(tx, 'tf_knowledge_atlassian_members');

    const branches: string[] = [];
    const params: unknown[] = [human.membershipId];

    if (!input.provider || input.provider === 'google') {
      branches.push(`
        SELECT s.id AS "sourceId", s.provider, g.title, s.state, g.sync_state AS "syncState",
               g.failure, g.next_attempt_at::text AS "nextAttemptAt"
        FROM ${sourcesTable} s
        JOIN ${googleTable} g ON g.source_id = s.id
        WHERE s.state <> 'removed'
          AND (s.owner_membership_id = $1 OR EXISTS (
            SELECT 1 FROM ${googleMembers} m WHERE m.source_id = s.id AND m.membership_id = $1
          ))
      `);
    }
    if (!input.provider || input.provider === 'slack') {
      branches.push(`
        SELECT s.id AS "sourceId", s.provider, g.title, s.state, g.sync_state AS "syncState",
               g.failure, g.next_attempt_at::text AS "nextAttemptAt"
        FROM ${sourcesTable} s
        JOIN ${slackTable} g ON g.source_id = s.id
        WHERE s.state <> 'removed'
          AND (s.owner_membership_id = $1 OR EXISTS (
            SELECT 1 FROM ${slackMembers} m WHERE m.source_id = s.id AND m.membership_id = $1
          ))
      `);
    }
    if (!input.provider || input.provider === 'github') {
      branches.push(`
        SELECT s.id AS "sourceId", s.provider, g.title, s.state, g.sync_state AS "syncState",
               g.failure, g.next_attempt_at::text AS "nextAttemptAt"
        FROM ${sourcesTable} s
        JOIN ${githubTable} g ON g.source_id = s.id
        WHERE s.state <> 'removed'
          AND (s.owner_membership_id = $1 OR EXISTS (
            SELECT 1 FROM ${githubMembers} m WHERE m.source_id = s.id AND m.membership_id = $1
          ))
      `);
    }
    if (!input.provider || input.provider === 'confluence' || input.provider === 'jira') {
      const productFilter =
        input.provider === 'confluence' || input.provider === 'jira'
          ? ` AND g.product = $${params.push(input.provider)}`
          : '';
      branches.push(`
        SELECT s.id AS "sourceId", g.product AS provider, g.title, s.state, g.sync_state AS "syncState",
               g.failure, g.next_attempt_at::text AS "nextAttemptAt"
        FROM ${sourcesTable} s
        JOIN ${atlassianTable} g ON g.source_id = s.id
        WHERE s.state <> 'removed'${productFilter}
          AND (s.owner_membership_id = $1 OR EXISTS (
            SELECT 1 FROM ${atlassianMembers} m WHERE m.source_id = s.id AND m.membership_id = $1
          ))
      `);
    }

    const rows = (
      await tx.client.query(
        `SELECT "sourceId", provider, title, state, "syncState", failure, "nextAttemptAt"
         FROM (${branches.join(' UNION ALL ')}) sources
         ORDER BY CASE WHEN "syncState" = 'failed' OR state = 'disconnected' THEN 0 ELSE 1 END,
                  provider ASC, title ASC
         LIMIT 100`,
        params,
      )
    ).rows.map(row => sourceRowSchema.parse(row));

    return {
      sources: rows.map(row => ({
        sourceId: row.sourceId,
        provider: row.provider,
        title: row.title,
        state: row.state,
        syncState: row.syncState,
        failure: row.failure ? clipText(row.failure, 400) : null,
        nextAttemptAt: row.nextAttemptAt,
      })),
    };
  });
}
