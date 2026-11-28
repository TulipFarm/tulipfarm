import { z } from 'zod';
import type { AuthorizationTransaction, HumanActor } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { outputStyleSchema, type OutputStyle } from './bud-contracts.ts';

const outputStyleVersion = 122;

/** Whether the workspace has the output style columns. Older workspaces reply in the plain style. */
export const outputStylesInstalled = (tx: { schema: string; commonVersion?: number }) =>
  Number(tx.commonVersion ?? 0) >= outputStyleVersion;

export type ChosenOutputStyle = { style: Exclude<OutputStyle, 'plain'>; custom?: string };

/** The member's chosen style for Bud's replies, or undefined for the plain default. */
export async function readOutputStyle(
  tx: AuthorizationTransaction & { commonVersion?: number },
  actor: Pick<HumanActor, 'membershipId'>,
): Promise<ChosenOutputStyle | undefined> {
  if (!outputStylesInstalled(tx)) return undefined;
  const row = z
    .object({ output_style: outputStyleSchema, output_style_custom: z.string().nullable() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT output_style, output_style_custom FROM ${qualified(tx.schema, 'tf_bud_state')} WHERE membership_id=$1`,
          [actor.membershipId],
        )
      ).rows[0],
    );
  if (!row || row.output_style === 'plain') return undefined;
  if (row.output_style !== 'custom') return { style: row.output_style };
  return row.output_style_custom ? { style: 'custom', custom: row.output_style_custom } : undefined;
}
