export const conversationTurnModes = ['normal', 'plan', 'code', 'app', 'diagnose'] as const;
export type ConversationTurnMode = (typeof conversationTurnModes)[number];
