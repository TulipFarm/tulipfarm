import { z } from 'zod';
import { helloBlueprintSchema, type HelloBlueprint } from '@tulipfarm/agents/onboarding-helper';
import { onboardingProfileSchema, type OnboardingProfile } from '@tulipfarm/workspaces/onboarding-contracts';
import { emptyOnboardingProfile } from '@tulipfarm/workspaces/onboarding-interview';

const helloChatKey = 'tulipfarm:hello-chat:v2';
const signupChatKey = 'tulipfarm:signup-chat';
const workspaceDraftKey = 'tulipfarm:signup-workspace';
const maxPersistedMessageLength = 2000;
const maxPersistedMessages = 40;

export const helloKnowledgePageSchema = z.object({
  url: z.string(),
  title: z.string(),
  path: z.string(),
});

export const helloKnowledgeFactSchema = z.object({
  label: z.string(),
  detail: z.string(),
  sourceUrl: z.string().optional(),
});

export const helloKnowledgePreviewSchema = z.object({
  companyName: z.string(),
  website: z.string(),
  domain: z.string(),
  favicon: z.string().optional(),
  summary: z.string(),
  pages: z.array(helloKnowledgePageSchema),
  facts: z.array(helloKnowledgeFactSchema),
  deliverableTitle: z.string(),
  deliverableBody: z.string(),
  nextQuestion: z.string(),
  indexedContext: z.string(),
});
export type HelloKnowledgePreview = z.infer<typeof helloKnowledgePreviewSchema>;

export const helloChatMessageSchema = z.object({
  role: z.enum(['assistant', 'user']),
  text: z.string(),
  blueprint: helloBlueprintSchema.nullable().optional(),
  knowledge: helloKnowledgePreviewSchema.nullable().optional(),
  businessPrompt: z.boolean().optional(),
  accountPrompt: z.boolean().optional(),
  signupPrompt: z.boolean().optional(),
});
export type HelloChatMessage = z.infer<typeof helloChatMessageSchema>;

export const helloChatStateSchema = z.object({
  messages: z.array(helloChatMessageSchema).max(80),
  suggestions: z.array(z.string()),
  showSignup: z.boolean(),
  companyName: z.string().optional(),
  companyFavicon: z.string().optional(),
  profile: onboardingProfileSchema.default(emptyOnboardingProfile),
  conversation: z.string().optional(),
});
export type HelloChatState = z.infer<typeof helloChatStateSchema>;

export const emptyHelloChat = (): HelloChatState => ({
  messages: [],
  suggestions: [],
  showSignup: false,
  profile: emptyOnboardingProfile,
});

export const initialHelloChat = (): HelloChatState => emptyHelloChat();

export function readHelloChat(): HelloChatState {
  try {
    const parsed = helloChatStateSchema.safeParse(JSON.parse(sessionStorage.getItem(helloChatKey) ?? 'null'));
    if (parsed.success && parsed.data.messages.some(message => message.role === 'user')) return parsed.data;
  } catch {}
  return initialHelloChat();
}

export function saveHelloChat(chat: HelloChatState) {
  try {
    if (chat.messages.some(message => message.role === 'user')) {
      sessionStorage.setItem(helloChatKey, JSON.stringify(chat));
    } else {
      sessionStorage.removeItem(helloChatKey);
    }
  } catch {}
}

export function clearHelloChat() {
  try {
    sessionStorage.removeItem(helloChatKey);
  } catch {}
}

export function resetHelloDevState() {
  try {
    sessionStorage.removeItem(helloChatKey);
    sessionStorage.removeItem(signupChatKey);
    sessionStorage.removeItem(workspaceDraftKey);
  } catch {}
}

function readPersistedHelloChat(): HelloChatState | null {
  try {
    const parsed = helloChatStateSchema.safeParse(JSON.parse(sessionStorage.getItem(helloChatKey) ?? 'null'));
    if (parsed.success && parsed.data.messages.some(message => message.role === 'user')) return parsed.data;
  } catch {}
  return null;
}

export function hasHelloChat() {
  return readPersistedHelloChat() !== null;
}

export function helloChatProfile(): OnboardingProfile | undefined {
  return readPersistedHelloChat()?.profile;
}

function formatBlueprintMarkdown(blueprint: HelloBlueprint) {
  const rows = blueprint.connections.map(item => `- **${item.app}** (${item.where}): ${item.unlocks}`).join('\n');
  return [
    `**${blueprint.title}**\n${blueprint.summary}`,
    rows,
    ...(blueprint.approval ? [`**Approvals:** ${blueprint.approval}`] : []),
    `**First win:** ${blueprint.firstWin}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function formatKnowledgeMarkdown(knowledge: HelloKnowledgePreview) {
  const facts = knowledge.facts.map(fact => `- **${fact.label}:** ${fact.detail}`).join('\n');
  return [
    `**${knowledge.companyName} (${knowledge.domain}) — ${knowledge.pages.length} pages read**\n${knowledge.summary}`,
    facts,
    `**${knowledge.deliverableTitle}**\n${knowledge.deliverableBody}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function formatPersistedMessage(message: HelloChatMessage) {
  const parts = [message.text.trim()];
  if (message.role === 'assistant' && message.blueprint) parts.push(formatBlueprintMarkdown(message.blueprint));
  if (message.role === 'assistant' && message.knowledge) parts.push(formatKnowledgeMarkdown(message.knowledge));
  const full = parts.filter(Boolean).join('\n\n');
  if (!full) return '';
  return full.length <= maxPersistedMessageLength ? full : full.slice(0, maxPersistedMessageLength - 1).trimEnd() + '…';
}

export function helloChatMessages(): { role: 'user' | 'assistant'; content: string }[] {
  const chat = readPersistedHelloChat();
  if (!chat) return [];
  return chat.messages
    .map(message => ({ role: message.role, content: formatPersistedMessage(message) }))
    .filter(message => message.content.length > 0)
    .slice(-maxPersistedMessages);
}

export function persistCurrentHelloForSignup() {
  const chat = readPersistedHelloChat();
  if (chat) persistHelloForSignup(chat);
}

export function persistHelloForSignup(chat: HelloChatState) {
  saveHelloChat(chat);
  try {
    sessionStorage.setItem(
      signupChatKey,
      JSON.stringify({
        messages: chat.messages.map(message => ({ role: message.role, text: formatPersistedMessage(message) })),
        stage: 'signup',
        suggestions: [],
        agents: chat.profile.selectedAgents,
        ...(chat.conversation && { conversation: chat.conversation }),
      }),
    );
    const existing = JSON.parse(sessionStorage.getItem(workspaceDraftKey) ?? 'null') as Record<string, unknown> | null;
    sessionStorage.setItem(
      workspaceDraftKey,
      JSON.stringify({
        name: chat.companyName || (typeof existing?.name === 'string' ? existing.name : ''),
        customSlug: typeof existing?.customSlug === 'string' ? existing.customSlug : null,
        website: chat.profile.website ?? (typeof existing?.website === 'string' ? existing.website : ''),
        personName: typeof existing?.personName === 'string' ? existing.personName : '',
        profile: chat.profile,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      }),
    );
  } catch {}
}
