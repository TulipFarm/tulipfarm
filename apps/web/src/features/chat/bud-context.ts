import { createContext, useContext } from 'react';
import type { z } from 'zod';
import {
  assistantNameSchema,
  defaultAssistantName,
  type BudState,
  type budCommandSchema,
} from '@tulipfarm/conversations/bud-contracts';

export type BudCommand = z.infer<typeof budCommandSchema>;
export type BudCommandOptions = { silent?: boolean };
export const BudContext = createContext<{
  state: BudState | null;
  name: string;
  loading: boolean;
  busy: boolean;
  error: string | null;
  command: (command: BudCommand, options?: BudCommandOptions) => Promise<BudState | null>;
  background: (command: BudCommand) => Promise<BudState | null>;
  openChat: () => Promise<void>;
  acceptNudge: () => Promise<boolean>;
  refresh: () => void;
  returnFromSetup: () => void;
  mainHost: (element: HTMLDivElement | null) => void;
} | null>(null);
export const useBud = () => useContext(BudContext);
export const useAssistantName = () => useContext(BudContext)?.name ?? defaultAssistantName;

const nameKey = (workspaceId: string, membershipId: string) =>
  `tulipfarm:assistant-name:${workspaceId}:${membershipId}`;
export function rememberedAssistantName(workspaceId: string, membershipId: string) {
  try {
    return assistantNameSchema.safeParse(window.localStorage.getItem(nameKey(workspaceId, membershipId))).data ?? null;
  } catch {
    return null;
  }
}
export function rememberAssistantName(workspaceId: string, membershipId: string, name: string) {
  try {
    window.localStorage.setItem(nameKey(workspaceId, membershipId), name);
  } catch {}
}
