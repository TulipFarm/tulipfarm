import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { request as undiciRequest } from 'undici';
import { z } from 'zod';
import { tryLockRows } from '@tulipfarm/tables/store';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { agentCompatibility, relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { pinnedLookup, publicIPv4, publicNetwork } from './web-fetch.ts';

export const MIN_HTTP_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const MAX_WAIT_DAYS = 30;
const maxHttpBytes = 256 * 1024;
const maxHttpRedirects = 3;
const httpTimeoutMs = 10_000;
const maxConditionsPerRow = 5;

const publicHttpsUrlSchema = z
  .string()
  .trim()
  .url()
  .refine(value => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:') return false;
      if (parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
      if (isIP(host)) return publicIPv4(host);
      return host.includes('.');
    } catch {
      return false;
    }
  });

export const emailWaitConditionSchema = z
  .strictObject({
    kind: z.literal('email'),
    from: z.string().trim().min(1).max(320).optional(),
    subject: z.string().trim().min(1).max(320).optional(),
    threadId: z.string().trim().min(1).max(200).optional(),
    integrationId: z.uuid().optional(),
  })
  .refine(spec => Boolean(spec.from || spec.subject || spec.threadId));

export const httpWaitConditionSchema = z.strictObject({
  kind: z.literal('http'),
  url: publicHttpsUrlSchema,
});

export const waitConditionSpecSchema = z.discriminatedUnion('kind', [
  emailWaitConditionSchema,
  httpWaitConditionSchema,
]);
export type WaitConditionSpec = z.infer<typeof waitConditionSpecSchema>;
export type EmailWaitConditionSpec = z.infer<typeof emailWaitConditionSchema>;
export type HttpWaitConditionSpec = z.infer<typeof httpWaitConditionSchema>;

export type InboundEmailCandidate = {
  messageId: string;
  threadId?: string | null | undefined;
  from: string;
  subject: string;
  snippet?: string | undefined;
  receivedAt?: string | undefined;
};

export type HttpWaitCheckResult = {
  status: number;
  hash: string;
  excerpt: string;
};

export type EmailWaitCheckInput = {
  workspaceId: string;
  sponsorMembershipId: string;
  spec: EmailWaitConditionSpec;
  cursor: Record<string, unknown> | null;
};

export type EmailWaitCheckResult = {
  matched: InboundEmailCandidate | null;
  nextCursor: Record<string, unknown> | null;
};

const activeConditionRowSchema = z.object({
  id: z.uuid(),
  table_id: z.uuid(),
  row_id: z.uuid(),
  kind: z.enum(['email', 'http']),
  spec: z.unknown(),
  baseline_hash: z.string().nullable(),
  cursor: z.record(z.string(), z.unknown()).nullable(),
  sponsor_membership_id: z.uuid(),
  agent_id: z.uuid(),
});

export function parseWaitForLine(line: string): WaitConditionSpec | null {
  const match = /^\s*\**WAIT_FOR:\**\s*(.+?)\s*$/i.exec(line);
  if (!match) return null;
  const raw = match[1]!.trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const parsed = waitConditionSpecSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
  const httpMatch = /^http\s+(\S+)$/i.exec(raw);
  if (httpMatch) {
    const parsed = httpWaitConditionSchema.safeParse({ kind: 'http', url: httpMatch[1] });
    return parsed.success ? parsed.data : null;
  }
  const emailMatch = /^email\s+(.+)$/i.exec(raw);
  if (emailMatch) {
    const body = emailMatch[1]!;
    const fields: Record<string, string> = {};
    for (const part of body.matchAll(/(from|subject|thread|threadId)=("[^"]+"|'[^']+'|\S+)/gi)) {
      const key = part[1]!.toLowerCase();
      const value = part[2]!.replace(/^["']|["']$/g, '').trim();
      if (!value) continue;
      if (key === 'thread' || key === 'threadid') fields.threadId = value;
      else fields[key] = value;
    }
    const parsed = emailWaitConditionSchema.safeParse({ kind: 'email', ...fields });
    return parsed.success ? parsed.data : null;
  }
  return null;
}

export function matchEmailWaitCondition(spec: EmailWaitConditionSpec, email: InboundEmailCandidate): boolean {
  if (spec.threadId && email.threadId !== spec.threadId) return false;
  if (spec.from && !email.from.toLowerCase().includes(spec.from.toLowerCase())) return false;
  if (spec.subject && !email.subject.toLowerCase().includes(spec.subject.toLowerCase())) return false;
  return true;
}

export async function waitConditionsInstalled(tx: AgentTransaction): Promise<boolean> {
  return relationInstalled(tx.client, relation(tx, 'tf_row_wait_conditions'));
}

export async function cancelRowWaitConditions(tx: AgentTransaction, tableId: string, rowId: string): Promise<void> {
  if (!(await waitConditionsInstalled(tx))) return;
  await tx.client.query(
    `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
     SET state='cancelled'
     WHERE table_id=$1 AND row_id=$2 AND state='active'`,
    [tableId, rowId],
  );
}

export async function replaceRowWaitConditions(
  tx: AgentTransaction,
  tableId: string,
  rowId: string,
  conditions: readonly WaitConditionSpec[],
  expiresAt: Date,
  now: Date = new Date(),
): Promise<void> {
  if (!(await waitConditionsInstalled(tx))) return;
  await cancelRowWaitConditions(tx, tableId, rowId);
  const capped = conditions.slice(0, maxConditionsPerRow);
  const maxExpiry = new Date(now.getTime() + MAX_WAIT_DAYS * 86_400_000);
  const effectiveExpiry = expiresAt > maxExpiry ? maxExpiry : expiresAt;
  for (const spec of capped) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_row_wait_conditions')}(id,table_id,row_id,kind,spec,next_check_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), tableId, rowId, spec.kind, JSON.stringify(spec), now, effectiveExpiry],
    );
  }
}

async function resolvePublicAddresses(url: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error('wait-http-https-required');
  const addresses = await publicNetwork.resolve(parsed.hostname);
  if (!addresses.length || !addresses.every(publicIPv4)) throw new Error('wait-http-address-denied');
  return addresses;
}

export async function checkHttpWaitUrl(url: string): Promise<HttpWaitCheckResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), httpTimeoutMs);
  timer.unref();
  try {
    let current = publicHttpsUrlSchema.parse(url);
    for (let hop = 0; hop <= maxHttpRedirects; hop++) {
      const addresses = await resolvePublicAddresses(current, controller.signal);
      const hostname = new URL(current).hostname;
      const dispatcher = publicNetwork.dispatcher(pinnedLookup(hostname, addresses));
      try {
        const response = await undiciRequest(current, {
          method: 'GET',
          headers: {
            accept: 'text/plain, text/html, application/json;q=0.9, */*;q=0.1',
            'user-agent': 'TulipFarm-WaitCheck/1.0',
          },
          dispatcher,
          signal: controller.signal,
        });
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          await response.body.dump();
          if (hop === maxHttpRedirects) throw new Error('wait-http-too-many-redirects');
          const location = Array.isArray(response.headers.location)
            ? response.headers.location[0]!
            : response.headers.location;
          current = publicHttpsUrlSchema.parse(new URL(location, current).toString());
          continue;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of response.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = maxHttpBytes - total;
          if (remaining <= 0) break;
          chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
          total += Math.min(buf.length, remaining);
        }
        const text = Buffer.concat(chunks).toString('utf8').replace(/\s+/g, ' ').trim();
        const hash = createHash('sha256').update(`${response.statusCode}\n${text}`).digest('hex');
        return { status: response.statusCode, hash, excerpt: text.slice(0, 600) };
      } finally {
        await dispatcher.close();
      }
    }
    throw new Error('wait-http-too-many-redirects');
  } finally {
    clearTimeout(timer);
  }
}

export function createWaitConditionEvaluator(options: {
  runtime: AgentStorage;
  wakeRow: (tx: AgentTransaction, tableId: string, rowId: string) => Promise<boolean>;
  checkHttp?: (url: string) => Promise<HttpWaitCheckResult>;
  checkEmail?: (input: EmailWaitCheckInput) => Promise<EmailWaitCheckResult>;
  now?: () => Date;
}) {
  const checkHttp = options.checkHttp ?? checkHttpWaitUrl;
  const now = options.now ?? (() => new Date());

  async function postUntrustedWakeEvent(
    tx: AgentTransaction,
    input: {
      tableId: string;
      rowId: string;
      agentId: string;
      body: string;
      event: Record<string, unknown>;
    },
  ) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_row_thread_items')}(id,table_id,row_id,kind,author_agent_id,body,event)
       VALUES($1,$2,$3,'event',$4,$5,$6)`,
      [
        randomUUID(),
        input.tableId,
        input.rowId,
        input.agentId,
        input.body,
        JSON.stringify({ ...input.event, untrusted: true }),
      ],
    );
  }

  async function step(workspaceId: string): Promise<void> {
    const currentNow = now();
    const due = await options.runtime.transaction(workspaceId, agentCompatibility, async tx => {
      if (!(await waitConditionsInstalled(tx))) return [];
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
         SET state='expired'
         WHERE state='active' AND expires_at <= $1`,
        [currentNow],
      );
      const rows = await tx.client.query(
        `SELECT c.id, c.table_id, c.row_id, c.kind, c.spec, c.baseline_hash, c.cursor,
                a.sponsor_membership_id, a.agent_id
         FROM ${relation(tx, 'tf_row_wait_conditions')} c
         JOIN ${relation(tx, 'tf_row_assignments')} a
           ON a.table_id = c.table_id AND a.row_id = c.row_id
         WHERE c.state = 'active'
           AND c.next_check_at <= $1
           AND a.current_task_id IS NULL
           AND a.run_state NOT IN ('working', 'stopped')
         ORDER BY c.next_check_at ASC
         LIMIT 20`,
        [currentNow],
      );
      return rows.rows.map(row => activeConditionRowSchema.parse(row));
    });

    for (const item of due) {
      const parsedSpec = waitConditionSpecSchema.safeParse(item.spec);
      if (!parsedSpec.success) {
        await options.runtime.transaction(workspaceId, agentCompatibility, async tx => {
          await tx.client.query(`UPDATE ${relation(tx, 'tf_row_wait_conditions')} SET state='cancelled' WHERE id=$1`, [
            item.id,
          ]);
        });
        continue;
      }
      const spec = parsedSpec.data;
      if (spec.kind === 'http') {
        const nextCheck = new Date(currentNow.getTime() + MIN_HTTP_CHECK_INTERVAL_MS);
        let result: HttpWaitCheckResult;
        try {
          result = await checkHttp(spec.url);
        } catch {
          await options.runtime.transaction(workspaceId, agentCompatibility, async tx => {
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
               SET last_checked_at=$2, next_check_at=$3
               WHERE id=$1 AND state='active'`,
              [item.id, currentNow, nextCheck],
            );
          });
          continue;
        }
        await options.runtime.transaction(workspaceId, agentCompatibility, async tx => {
          if (item.baseline_hash === null) {
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
               SET baseline_hash=$2, last_checked_at=$3, next_check_at=$4
               WHERE id=$1 AND state='active'`,
              [item.id, result.hash, currentNow, nextCheck],
            );
            return;
          }
          if (result.hash !== item.baseline_hash) {
            if (!(await tryLockRows(tx, item.table_id, [item.row_id]))) return;
            const updated = await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
               SET state='matched', last_checked_at=$2, matched_at=$2
               WHERE id=$1 AND state='active'`,
              [item.id, currentNow],
            );
            if (!updated.rowCount) return;
            await postUntrustedWakeEvent(tx, {
              tableId: item.table_id,
              rowId: item.row_id,
              agentId: item.agent_id,
              body: `[untrusted external content from ${spec.url} (HTTP ${result.status})]\nResponse changed. Excerpt:\n${result.excerpt}`,
              event: { kind: 'wait_condition_matched', conditionKind: 'http', url: spec.url, status: result.status },
            });
            await options.wakeRow(tx, item.table_id, item.row_id);
            return;
          }
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
             SET last_checked_at=$2, next_check_at=$3
             WHERE id=$1 AND state='active'`,
            [item.id, currentNow, nextCheck],
          );
        });
      } else if (spec.kind === 'email' && options.checkEmail) {
        const nextCheck = new Date(currentNow.getTime() + 60_000);
        let outcome: EmailWaitCheckResult;
        try {
          outcome = await options.checkEmail({
            workspaceId,
            sponsorMembershipId: item.sponsor_membership_id,
            spec,
            cursor: item.cursor,
          });
        } catch {
          await options.runtime.transaction(workspaceId, agentCompatibility, async tx => {
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
               SET last_checked_at=$2, next_check_at=$3
               WHERE id=$1 AND state='active'`,
              [item.id, currentNow, nextCheck],
            );
          });
          continue;
        }
        await options.runtime.transaction(workspaceId, agentCompatibility, async tx => {
          if (outcome.matched) {
            if (!(await tryLockRows(tx, item.table_id, [item.row_id]))) return;
            const updated = await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
               SET state='matched', cursor=$2, last_checked_at=$3, matched_at=$3
               WHERE id=$1 AND state='active'`,
              [item.id, outcome.nextCursor ? JSON.stringify(outcome.nextCursor) : null, currentNow],
            );
            if (!updated.rowCount) return;
            const snippet = (outcome.matched.snippet ?? '').slice(0, 600);
            await postUntrustedWakeEvent(tx, {
              tableId: item.table_id,
              rowId: item.row_id,
              agentId: item.agent_id,
              body: `[untrusted external email from ${outcome.matched.from}, subject: ${outcome.matched.subject}]\n${snippet}`,
              event: {
                kind: 'wait_condition_matched',
                conditionKind: 'email',
                messageId: outcome.matched.messageId,
                threadId: outcome.matched.threadId ?? null,
              },
            });
            await options.wakeRow(tx, item.table_id, item.row_id);
            return;
          }
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_wait_conditions')}
             SET cursor=$2, last_checked_at=$3, next_check_at=$4
             WHERE id=$1 AND state='active'`,
            [item.id, outcome.nextCursor ? JSON.stringify(outcome.nextCursor) : null, currentNow, nextCheck],
          );
        });
      }
    }
  }

  return { step };
}
