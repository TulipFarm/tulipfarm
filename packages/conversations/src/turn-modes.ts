export const conversationTurnModes = ['normal', 'plan', 'code', 'app'] as const;
export type ConversationTurnMode = (typeof conversationTurnModes)[number];
