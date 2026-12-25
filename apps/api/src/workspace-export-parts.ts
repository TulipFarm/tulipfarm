import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FileBytes } from '@tulipfarm/files';
import { AccessDenied } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { digest, type ExportTransaction } from './workspace-snapshot.ts';

export const jobs = (tx: ExportTransaction) => qualified(tx.schema, 'tf_workspace_exports');
const parts = (tx: ExportTransaction) => qualified(tx.schema, 'tf_workspace_export_parts');
type Part = { stream_id: string; ordinal: number; size: number; digest: string };
type Transaction = <T>(fn: (tx: ExportTransaction) => Promise<T>) => Promise<T>;

export function exportParts(workspace: string, objects: FileBytes, transaction: Transaction) {
  const key = (stream: string, ordinal: number) => `${workspace.toLowerCase()}/exports/v1/${stream}/${ordinal}`;
  async function save(lease: string, ordinal: number, data: Buffer) {
    await transaction(async tx => {
      const claimed = await tx.client.query(
        `UPDATE ${jobs(tx)} SET heartbeat=clock_timestamp()
        WHERE lease=$1 AND status='building' AND expires_at>clock_timestamp()`,
        [lease],
      );
      if (!claimed.rowCount) throw new AccessDenied();
      await tx.client.query(`INSERT INTO ${parts(tx)}(stream_id,ordinal,size,digest) VALUES($1,$2,$3,$4)`, [
        lease,
        ordinal,
        data.length,
        digest(data),
      ]);
    });
    await objects.putIfAbsent(key(lease, ordinal), data);
    await transaction(async tx => {
      const saved = await tx.client.query(
        `UPDATE ${parts(tx)} SET cleanup_after=clock_timestamp()
        WHERE stream_id=$1 AND ordinal=$2`,
        [lease, ordinal],
      );
      if (!saved.rowCount) throw new AccessDenied();
    });
  }
  async function purge() {
    const stale = await transaction(
      async tx =>
        (
          await tx.client.query<Part>(
            `SELECT stream_id,ordinal FROM ${parts(tx)} p WHERE cleanup_after<=clock_timestamp()
       AND NOT EXISTS(SELECT 1 FROM ${jobs(tx)} j WHERE j.stream_id=p.stream_id OR j.lease=p.stream_id)
       ORDER BY cleanup_after,stream_id,ordinal LIMIT 64`,
          )
        ).rows,
    );
    for (const part of stale) {
      try {
        await objects.remove(key(part.stream_id, part.ordinal));
      } catch (error) {
        await transaction(async tx => {
          await tx.client.query(
            `UPDATE ${parts(tx)} SET cleanup_after=clock_timestamp()+interval '30 seconds' WHERE stream_id=$1 AND ordinal=$2`,
            [part.stream_id, part.ordinal],
          );
        });
        throw error;
      }
      await transaction(async tx => {
        await tx.client.query(`DELETE FROM ${parts(tx)} WHERE stream_id=$1 AND ordinal=$2`, [
          part.stream_id,
          part.ordinal,
        ]);
      });
    }
  }
  async function open(stream: string, size: number, checksum: string, invalidate: () => Promise<never>) {
    const list = await transaction(
      async tx =>
        (
          await tx.client.query<Part>(
            `SELECT stream_id,ordinal,size,digest FROM ${parts(tx)} WHERE stream_id=$1 ORDER BY ordinal`,
            [stream],
          )
        ).rows,
    );
    if (
      !list.length ||
      list.some((part, index) => part.ordinal !== index) ||
      list.reduce((sum, part) => sum + part.size, 0) !== size
    )
      return invalidate();
    const hash = createHash('sha256');
    const controller = new AbortController();
    async function fetchPart(part: Part) {
      const bytes = await objects.read(key(stream, part.ordinal), part.size, controller.signal).catch(error => {
        if (error instanceof Error && (error.name === 'NoSuchKey' || error.message === 'chat-object-size-mismatch'))
          return invalidate();
        throw error;
      });
      if (bytes.length !== part.size || digest(bytes) !== part.digest) return invalidate();
      hash.update(bytes);
      if (part.ordinal === list.length - 1 && hash.digest('hex') !== checksum) return invalidate();
      return bytes;
    }
    const first = await fetchPart(list[0]!);
    async function* body() {
      yield first;
      for (const part of list.slice(1)) yield await fetchPart(part);
    }
    const result = Readable.from(body(), { objectMode: false, highWaterMark: 65536 });
    result.once('close', () => controller.abort());
    return result;
  }
  return { save, open, purge };
}
