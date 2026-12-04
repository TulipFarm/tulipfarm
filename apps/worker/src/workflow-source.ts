import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorkerOptions } from '@temporalio/worker';
import { temporalWorkflowInterceptorModule } from './temporal-tracing.ts';

export const workflowEntries = [
  'workflows',
  'recommendation-workflows',
  'knowledge-all-workflows',
  'storage-workflows',
] as const;

export type WorkflowEntry = (typeof workflowEntries)[number];

const defaultMaxCachedWorkflows = {
  workflows: 32,
  'recommendation-workflows': 16,
  'knowledge-all-workflows': 16,
  'storage-workflows': 16,
} as const satisfies Record<WorkflowEntry, number>;

function parseInteger(name: string, raw: string | undefined, fallback: number, valid: (value: number) => boolean) {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || !valid(value)) throw new Error(`${name} has invalid value: ${raw}`);
  return value;
}

export function workflowIsolateOptions(
  entry: WorkflowEntry,
  env: NodeJS.ProcessEnv = process.env,
): Pick<WorkerOptions, 'workflowThreadPoolSize' | 'maxCachedWorkflows' | 'reuseV8Context'> {
  return {
    reuseV8Context: true,
    workflowThreadPoolSize: parseInteger(
      'TEMPORAL_WORKFLOW_THREAD_POOL_SIZE',
      env.TEMPORAL_WORKFLOW_THREAD_POOL_SIZE,
      1,
      value => value >= 1,
    ),
    maxCachedWorkflows: parseInteger(
      'TEMPORAL_MAX_CACHED_WORKFLOWS',
      env.TEMPORAL_MAX_CACHED_WORKFLOWS,
      defaultMaxCachedWorkflows[entry],
      value => value === 0 || value >= 2,
    ),
  };
}

export function workflowBundleName(entry: WorkflowEntry, traced: boolean) {
  return `${entry}${traced ? '.traced' : ''}.bundle.js`;
}

function bundleVariant(modules: readonly string[]) {
  if (!modules.length) return false;
  if (modules.length === 1 && modules[0] === temporalWorkflowInterceptorModule) return true;
  return undefined;
}

export function workflowSource<T extends Pick<WorkerOptions, 'interceptors'>>(
  entry: WorkflowEntry,
  options: T,
  env: NodeJS.ProcessEnv = process.env,
): T &
  Pick<
    WorkerOptions,
    'workflowBundle' | 'workflowsPath' | 'workflowThreadPoolSize' | 'maxCachedWorkflows' | 'reuseV8Context'
  > {
  const isolate = workflowIsolateOptions(entry, env);
  const extension = extname(import.meta.filename);
  const { workflowModules = [], ...interceptors } = options.interceptors ?? {};
  const traced = bundleVariant(workflowModules);
  if (extension === '.js' && traced !== undefined) {
    const codePath = fileURLToPath(new URL(`./${workflowBundleName(entry, traced)}`, import.meta.url));
    if (existsSync(codePath)) return { ...options, ...isolate, interceptors, workflowBundle: { codePath } };
  }
  return { ...options, ...isolate, workflowsPath: fileURLToPath(new URL(`./${entry}${extension}`, import.meta.url)) };
}
