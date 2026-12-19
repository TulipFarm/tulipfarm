import type { Client } from 'pg';
import { stableId } from './random.ts';

const items = [
  {
    kind: 'finished',
    status: 'completed',
    table: 'Orders',
    index: 0,
    minutes: 95,
    summary: 'Matched SO-01000 to the packing slip. All 12 cartons are accounted for.',
  },
  {
    kind: 'failed',
    status: 'failed',
    table: 'Inventory',
    index: 0,
    minutes: 42,
    summary: 'Stock reconciliation failed for TF-0001. The warehouse export is missing the bin count.',
  },
  {
    kind: 'waiting',
    status: 'waiting-clarification',
    table: 'Orders',
    index: 1,
    minutes: 17,
    summary: 'Two cartons for SO-01001 are delayed. Ship the rest today or hold the order until Friday?',
  },
  {
    kind: 'mention',
    table: 'Orders',
    index: 2,
    minutes: 6,
    summary: 'Mia mentioned you: Can you confirm the delivery window for SO-01002 before I book the truck?',
  },
] as const;

export async function seedRichInbox(
  client: Pick<Client, 'query'>,
  schema: string,
  workspaceId: string,
  ownerId: string,
  memberId: string,
  templateTaskId: string,
) {
  const { rows } = await client.query(
    `SELECT id,user_id FROM "${schema}".tf_memberships WHERE user_id IN ($1,$2) AND removed_at IS NULL`,
    [ownerId, memberId],
  );
  const owner = rows.find(row => row.user_id === ownerId)?.id;
  const member = rows.find(row => row.user_id === memberId)?.id;
  if (!owner || !member) throw new Error('Rich inbox requires both seeded members');

  for (const item of items) {
    const id = stableId(workspaceId, 'inbox', item.kind);
    const source = stableId(id, 'source');
    const table = stableId('table', workspaceId, item.table);
    const row = stableId('row', table, item.index);
    const created = new Date(Date.now() - item.minutes * 60_000);
    if (item.kind === 'mention') {
      await client.query(
        `INSERT INTO "${schema}".tf_row_thread_items
          (id,table_id,row_id,kind,author_membership_id,body,mentions,created_at)
         VALUES ($1,$2,$3,'comment',$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
        [source, table, row, member, item.summary.replace('Mia mentioned you: ', ''), [owner], created],
      );
    } else {
      await client.query(
        `INSERT INTO "${schema}".tf_agent_tasks
          (id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,
           flow_id,status,created_at)
         SELECT $1,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,
                $2,$3,$4
         FROM "${schema}".tf_agent_tasks WHERE id=$5 AND owner_membership_id=$6
         ON CONFLICT (id) DO NOTHING`,
        [source, stableId(id, 'flow'), item.status, created, templateTaskId, owner],
      );
    }
    await client.query(
      `INSERT INTO "${schema}".tf_inbox_items
        (id,membership_id,kind,table_id,row_id,source_id,summary,created_at,notified_at,push_notified_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$8) ON CONFLICT (id) DO NOTHING`,
      [id, owner, item.kind, table, row, source, item.summary, created],
    );
  }
}
