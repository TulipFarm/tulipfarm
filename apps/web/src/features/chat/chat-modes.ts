import { MapIcon, TerminalIcon, WindowIcon, WrenchIcon } from '@tulipfarm/icons';
import { conversationTurnModes, type ConversationTurnMode } from '@tulipfarm/conversations/turn-modes';

export const chatModes = conversationTurnModes;
export type ChatMode = ConversationTurnMode;
export type ActiveChatMode = Exclude<ChatMode, 'normal'>;

export type ActiveChatModeSpec = {
  id: ActiveChatMode;
  label: string;
  description: string;
  tooltip: string;
  placeholder?: string;
  slashKeywords: readonly [string, ...string[]];
  slashDescription: string;
  slashActiveDescription: string;
  icon: typeof MapIcon;
  tone: 'default' | 'info' | 'warning' | 'destructive';
  menuTone: 'info' | 'warning' | 'primary' | 'destructive';
};

export const activeChatModeSpecs: Record<ActiveChatMode, ActiveChatModeSpec> = {
  plan: {
    id: 'plan',
    label: 'Plan',
    description: 'Proposes steps before it acts',
    tooltip: 'Plan proposes steps before it acts. Select to change mode.',
    slashKeywords: ['plan'],
    slashDescription: 'Enter or leave plan mode',
    slashActiveDescription: 'Active · Leave plan mode',
    icon: MapIcon,
    tone: 'info',
    menuTone: 'info',
  },
  code: {
    id: 'code',
    label: 'Code',
    description: 'Orchestrates a coding agent end to end',
    tooltip: 'Code starts a coding agent session. Select to change mode.',
    placeholder: 'Describe what to build, fix, or refactor…',
    slashKeywords: ['code', 'coding'],
    slashDescription: 'Enter or leave code mode',
    slashActiveDescription: 'Active · Leave code mode',
    icon: TerminalIcon,
    tone: 'default',
    menuTone: 'primary',
  },
  app: {
    id: 'app',
    label: 'App',
    description: 'Builds a private or public TulipFarm app',
    tooltip: 'App builds or updates a TulipFarm app. Select to change mode.',
    placeholder: 'Describe what to build or change in this app…',
    slashKeywords: ['app', 'apps'],
    slashDescription: 'Enter or leave app mode',
    slashActiveDescription: 'Active · Leave app mode',
    icon: WindowIcon,
    tone: 'warning',
    menuTone: 'warning',
  },
  diagnose: {
    id: 'diagnose',
    label: 'Diagnose',
    description: 'Inspects failures and proposes safe fixes',
    tooltip: 'Diagnose inspects live failures and prepares reviewable fixes. Select to change mode.',
    placeholder: 'Describe what is failing, stuck, or misbehaving…',
    slashKeywords: ['diagnose', 'debug'],
    slashDescription: 'Enter or leave diagnose mode',
    slashActiveDescription: 'Active · Leave diagnose mode',
    icon: WrenchIcon,
    tone: 'destructive',
    menuTone: 'destructive',
  },
};

export const activeChatModes: readonly ActiveChatModeSpec[] = Object.values(activeChatModeSpecs);

export const chatModeToneClass: Record<ActiveChatModeSpec['tone'], string> = {
  default: 'flex',
  info: 'flex text-info',
  warning: 'flex text-warning',
  destructive: 'flex text-destructive',
};

export const chatModeMenuToneClass: Record<ActiveChatModeSpec['menuTone'], string> = {
  info: 'mt-0.5 flex shrink-0 text-info',
  warning: 'mt-0.5 flex shrink-0 text-warning',
  primary: 'mt-0.5 flex shrink-0 text-primary',
  destructive: 'mt-0.5 flex shrink-0 text-destructive',
};

export function isChatMode(value: string): value is ChatMode {
  return (chatModes as readonly string[]).includes(value);
}

export function activeChatModeSpec(mode: ChatMode): ActiveChatModeSpec | null {
  return mode === 'normal' ? null : activeChatModeSpecs[mode];
}

export function matchingActiveChatModes(filter: string): readonly ActiveChatModeSpec[] {
  if (!filter) return activeChatModes;
  const needle = filter.toLowerCase();
  return activeChatModes.filter(spec => spec.slashKeywords.some(keyword => keyword.toLowerCase().startsWith(needle)));
}
