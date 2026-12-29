import { planGraphMermaid } from './graph.ts';
import type { PlanDocumentModel } from './model.ts';
import type { PlanStamp } from './stamp.ts';

export const planDocumentPdfLimit = 10 * 1024 * 1024;

export const planDocumentRenderQueue = (env: NodeJS.ProcessEnv = process.env) =>
  `${env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-render`;

export const planDocumentObjectPath = (workspaceId: string, key: string) => `${workspaceId}/plan-documents/${key}`;

export type PlanDocumentRenderJob = {
  workspaceId: string;
  model: PlanDocumentModel;
  stamp: PlanStamp;
  timeZone: string;
  pdf?: boolean;
};

export type PlanDocumentStoredObject = { key: string; size: number; sha256: string };

export type PlanDocumentRenderResult = {
  html: PlanDocumentStoredObject;
  pdf?: PlanDocumentStoredObject | null;
  undrawn: string[];
};

export function planDocumentDiagrams(model: PlanDocumentModel): { key: string; source: string }[] {
  return [
    ...(model.tasks.some(task => task.kind === 'work') ? [{ key: 'plan', source: planGraphMermaid(model.tasks) }] : []),
    ...model.sections.diagrams.map(diagram => ({ key: diagram.key, source: diagram.mermaid })),
  ];
}
