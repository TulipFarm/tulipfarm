import { z } from 'zod';
import { queryLimits } from '@tulipfarm/tables/query-limits';

const typed = (max: number) =>
  z
    .union([z.string(), z.number(), z.boolean()])
    .transform(String)
    .pipe(z.string().max(max))
    .optional()
    .catch(undefined);
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const list = (item: string, max: number) =>
  z
    .string()
    .regex(new RegExp(`^${item}(,${item}){0,${max - 1}}$`, 'i'))
    .optional()
    .catch(undefined);
export const linkQueryCharacters = 4000;
export const linkGroupFields = 16;
export const legacyOps = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'is-null', 'not-null'] as const;
export const tableListSorts = ['name', '-name', 'records', '-records', 'changed', '-changed'] as const;
export type TableListOrder = (typeof tableListSorts)[number];
export const tableListSearchSchema = z.object({
  q: typed(255),
  archived: z.literal(true).optional().catch(undefined),
  sort: z.enum(tableListSorts).exclude(['name']).optional().catch(undefined),
});
export type TableListSearch = z.infer<typeof tableListSearchSchema>;
export const tableRowsSearchSchema = z.object({
  row: z.uuid().optional().catch(undefined),
  q: typed(255),
  where: typed(linkQueryCharacters),
  order: list(`-?${uuid}`, queryLimits.sortKeys),
  group: list(uuid, linkGroupFields),
  calc: list(`(count|(sum|avg|min|max)\\.${uuid})`, queryLimits.metrics),
  cols: list(uuid, 64),
  view: z.enum(['table', 'board', 'list', 'chart', 'timeline']).optional().catch(undefined),
  board: z.uuid().optional().catch(undefined),
  chart: z.uuid().optional().catch(undefined),
  start: z.uuid().optional().catch(undefined),
  end: z.uuid().optional().catch(undefined),
  find: z.enum(['text', 'ai', 'rsql']).optional().catch(undefined),
  sort: z.uuid().optional().catch(undefined),
  dir: z.literal('desc').optional().catch(undefined),
  field: z.uuid().optional().catch(undefined),
  op: z.enum(legacyOps).optional().catch(undefined),
  value: typed(1000),
});
export type TableRowsSearch = z.infer<typeof tableRowsSearchSchema>;
