import type { AuthorizationTransaction, HumanActor } from '@tulipfarm/access';
import type { MessageAppId } from './contracts.ts';
import type { DecisionInput } from './decisions.ts';
import type { CalendarBusy } from './meetings.ts';

export type AppAccount = { integrationId: string; accountId: string; generation: number };
export type WaitingMessage = {
  id: string;
  receivedAt: number;
  from: { name: string; address: string };
  replyToDiffers: boolean;
  direct: boolean;
  canReply: boolean;
  automatic: boolean;
  mailingList: boolean;
};
export type Judgement =
  | { kind: 'waiting'; message: WaitingMessage }
  | { kind: 'answered' }
  | { kind: 'skip' }
  | { kind: 'gone' };
export type Conversation = { version: string | null; judgement: Judgement };
export type ConversationText = {
  subject: string;
  rfcMessageId: string | null;
  message: string;
  thread: DecisionInput['thread'];
};
export type AppSession = {
  ownAddresses: string[];
  changes: () => Promise<{ id: string; version: string }[]>;
  conversation: (conversationId: string) => Promise<Conversation>;
  read: (conversationId: string) => Promise<Conversation & { text: ConversationText | null }>;
  busy: (from: Date, to: Date) => Promise<CalendarBusy>;
};
export type MessageApp = {
  id: MessageAppId;
  account: (
    tx: AuthorizationTransaction,
    actor: HumanActor,
    need: 'read' | 'send',
    integrationId?: string,
  ) => Promise<AppAccount>;
  describe: (tx: AuthorizationTransaction, integrationId: string) => Promise<string | null>;
  open: (workspaceId: string, actor: HumanActor, account: AppAccount) => Promise<AppSession>;
  sendStatus: (tx: AuthorizationTransaction, sendId: string) => Promise<'sent' | 'unknown' | 'not-sent'>;
  link: (conversationId: string) => string;
};
export type SendReply = (input: {
  workspaceId: string;
  userId: string;
  account: AppAccount;
  conversationId: string;
  commandId: string;
  to: string;
  subject: string;
  body: string;
  rfcMessageId: string | null;
  hold: (sendId: string) => Promise<void>;
}) => Promise<void>;
