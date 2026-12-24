export type ChatMessage = { role: 'user' | 'assistant'; text: string };
export type ContextMessage = ChatMessage & { id: string; acceptedSequence: number };
export type EffectiveCompactionPolicy = {
  automatic: boolean;
  triggerPercent: number;
  targetPercent: number;
  outputPrompt: string | null;
  revision: number;
  families: string[];
};
export type ContextMeasure = { tokens: number; window: number };
export type CompactionPurpose = 'summary' | 'handoff' | 'memory' | 'knowledge' | 'tool-results';

export type Summarizer<PolicyContext, Fence, ReplyFence = Fence> = {
  policy(context: PolicyContext, chatModel?: string): Promise<EffectiveCompactionPolicy>;
  measure(input: {
    fence: ReplyFence;
    model: string;
    messages: readonly ChatMessage[];
    project?: unknown;
    generateTitle: boolean;
    timeZone: string | null;
  }): Promise<ContextMeasure | null>;
  window(families: readonly string[], fence?: Fence): Promise<number>;
  summarize(input: {
    fence: Fence;
    purpose: CompactionPurpose;
    step: number;
    system: string;
    messages: readonly ChatMessage[];
    families: readonly string[];
    accepts?: (text: string) => boolean;
  }): Promise<{ text: string; familyId: string; fallbackFrom: string | null }>;
};
