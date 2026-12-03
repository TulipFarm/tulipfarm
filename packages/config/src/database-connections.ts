import { z } from 'zod';
import declared from './database-connections.json' with { type: 'json' };

export type DatabasePool = keyof typeof declared.pools;
export type DatabaseService = keyof typeof declared.services;
export const databasePools: Readonly<Record<DatabasePool, number>> = declared.pools;
export const databaseServices = Object.keys(declared.services) as DatabaseService[];

const fleetSchema = z.partialRecord(
  z.enum(databaseServices),
  z.strictObject({
    tasks: z.int().nonnegative(),
    maxPools: z.int().min(1).max(100).optional(),
    connectionsPerPool: z.int().min(1).max(20).optional(),
  }),
);
export type DatabaseConnectionFleet = z.infer<typeof fleetSchema>;

export function fleetConnections(fleet: DatabaseConnectionFleet) {
  let total = 0;
  for (const service of databaseServices) {
    const entry = fleet[service];
    if (!entry) continue;
    const { workspaceRuntimes, pools } = declared.services[service];
    const workspace =
      (entry.maxPools ?? declared.workspaceDefaults.maxPools) *
      (entry.connectionsPerPool ?? declared.workspaceDefaults.connectionsPerPool);
    const perTask = pools.reduce((sum, pool) => sum + databasePools[pool as DatabasePool], 0);
    total += entry.tasks * (perTask + workspaceRuntimes * workspace);
  }
  return total;
}

export function databaseConnectionFleet(env: NodeJS.ProcessEnv = process.env) {
  const value = env.DATABASE_CONNECTION_FLEET?.trim();
  if (!value) return undefined;
  try {
    return fleetSchema.parse(JSON.parse(value));
  } catch {
    throw new Error('DATABASE_CONNECTION_FLEET must map deployed services to their tasks');
  }
}
