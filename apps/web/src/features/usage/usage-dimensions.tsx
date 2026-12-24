import type { ComponentType, ReactNode } from 'react';
import {
  AppsIcon,
  BoxIcon,
  CpuIcon,
  DatabaseIcon,
  FolderIcon,
  GlobeIcon,
  KeyIcon,
  RepeatIcon,
  TerminalIcon,
  UserIcon,
  UsersIcon,
  WalletIcon,
  ZapIcon,
} from '@tulipfarm/icons';
import type { ModelFallbackReason } from '@tulipfarm/config/model-fallback';
import type { UsageDimension, UsageReport } from '@tulipfarm/workspace-storage/model-usage-contracts';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { modelBrand } from '@/features/models/model-brand';
import { planLabels } from '@/features/chat/reply-failure-copy';
import { dateOf } from './usage-model.ts';

export type Member = { id: string; name: string; image: string | null };
export type DimensionInfo = {
  label: string;
  name: (value: string) => string;
  icon?: (value: string) => ReactNode;
  brand?: (value: string) => Brand | null;
};

const providers: Record<string, { name: string; brand?: Brand }> = {
  anthropic: { name: 'Anthropic', brand: 'claude' },
  openai: { name: 'OpenAI', brand: 'openai' },
  xai: { name: 'xAI', brand: 'grok' },
  google: { name: 'Google', brand: 'gemini' },
  azure: { name: 'Microsoft Azure' },
  'github-copilot': { name: 'GitHub Copilot', brand: 'github' },
  'openai-compatible': { name: 'OpenAI-compatible' },
  chatgpt: { name: 'ChatGPT plan', brand: 'openai' },
  claude: { name: 'Claude plan', brand: 'claude' },
  copilot: { name: 'GitHub Copilot plan', brand: 'github' },
  'byok-anthropic': { name: 'Anthropic API key', brand: 'claude' },
  'byok-openai': { name: 'OpenAI API key', brand: 'openai' },
  'byok-google': { name: 'Google AI Studio API key', brand: 'gemini' },
  'byok-xai': { name: 'xAI API key', brand: 'grok' },
  'byok-openai-compatible': { name: 'Custom API key' },
  unknown: { name: 'Unknown' },
};
const planBrands: Record<keyof typeof planLabels, Brand | null> = {
  chatgpt: 'openai',
  claude: 'claude',
  copilot: 'github',
  'byok-anthropic': 'claude',
  'byok-openai': 'openai',
  'byok-google': 'gemini',
  'byok-xai': 'grok',
  'byok-openai-compatible': null,
};

export function inferModelBrand(id: string) {
  const lower = id.toLowerCase();
  if (lower.startsWith('claude')) return modelBrand('anthropic');
  if (lower.startsWith('gpt') || lower.startsWith('o1') || lower.startsWith('o3') || lower.startsWith('o4'))
    return modelBrand('openai');
  if (lower.startsWith('gemini')) return modelBrand('google');
  if (lower.startsWith('grok')) return modelBrand('xai');
  if (lower.startsWith('deepseek')) return modelBrand('deepseek');
  if (lower.startsWith('kimi')) return modelBrand('moonshot');
  return null;
}

const paidByLabels: Record<string, string> = {
  credits: 'TulipFarm credits',
  plan: 'Member plan',
  key: 'API key',
};

const activities: Record<string, string> = {
  chat: 'Chat',
  agent: 'Agent run',
  task: 'Agent task',
  coding: 'Coding',
  scheduled: 'Scheduled run',
  'table-search': 'Table search',
  'app-build': 'App build',
  'app-hosting': 'App hosting',
  storage: 'Storage',
  compute: 'Compute',
  other: 'Other',
};
const resourceEntries: Record<
  string,
  { name: string; icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }> }
> = {
  'storage-database': { name: 'Database storage', icon: DatabaseIcon },
  'storage-objects': { name: 'File storage', icon: FolderIcon },
  'storage-apps': { name: 'Published app storage', icon: AppsIcon },
  'compute-sandbox': { name: 'Sandboxes', icon: TerminalIcon },
  'compute-runs': { name: 'Agent and workflow runs', icon: ZapIcon },
  'compute-browser': { name: 'Browser sessions', icon: GlobeIcon },
  'app-build': { name: 'App builds', icon: BoxIcon },
  'app-hosting': { name: 'App hosting', icon: AppsIcon },
};
const resourceModels: Record<string, string> = Object.fromEntries(
  Object.entries(resourceEntries).map(([id, entry]) => [id, entry.name]),
);
export function resourceInfo(id: string) {
  const entry = resourceEntries[id];
  return {
    name: entry?.name ?? id,
    icon: glyph(entry?.icon ?? CpuIcon),
  };
}
const activityName = (value: string) =>
  activities[value] ?? (value.startsWith('knowledge-') ? `Knowledge (${value.slice(10).replaceAll('-', ' ')})` : value);

const fallbackReasons: Record<ModelFallbackReason | 'unknown', string> = {
  quota: 'limit reached',
  'rate-limit': 'rate limited',
  outage: 'provider outage',
  timeout: 'timed out',
  'model-unavailable': 'model unavailable',
  'sign-in': 'sign-in needed',
  unknown: 'could not answer',
};

const shortDate = (day: string) => dateOf(day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
function glyph(Icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>, tone = 'text-muted-foreground') {
  return (
    <span className={`inline-flex shrink-0 ${tone}`}>
      <Icon size={14} aria-hidden />
    </span>
  );
}

export function usageDimensions(report: UsageReport, members: ReadonlyMap<string, Member>) {
  const memberName = (id: string) => {
    if (id === 'others') return 'Other members';
    if (id === 'workspace') return 'Workspace (no member)';
    const name = members.get(id)?.name ?? 'Former member';
    return id === report.viewer.membershipId ? `${name} (you)` : name;
  };
  const memberIcon = (id: string) => {
    const member = members.get(id);
    if (id === 'others') return glyph(UsersIcon);
    if (!member) return glyph(UserIcon);
    return <EntityAvatar seed={member.id} name={member.name} image={member.image} size="sm" />;
  };
  const agentName = (id: string) => (id === 'none' ? 'No agent' : (report.labels.agents[id] ?? 'Agent'));
  const connectionName = (id: string) => {
    if (id === 'credits') return paidByLabels.credits!;
    if (id === 'key') return 'API key';
    if (id === 'plan') return 'Member plan';
    const connection = report.labels.connections[id];
    if (!connection) return 'Member plan';
    const plan = `${planLabels[connection.provider]} plan`;
    if (connection.ownerMembershipId === report.viewer.membershipId) return `Your ${plan}`;
    const owner = members.get(connection.ownerMembershipId)?.name;
    return owner ? `${owner}’s ${plan}` : plan;
  };
  const connectionBrand = (id: string) => {
    const connection = report.labels.connections[id];
    return connection ? planBrands[connection.provider] : null;
  };
  const connectionIcon = (id: string) => {
    const connection = report.labels.connections[id];
    if (connection) {
      const brand = planBrands[connection.provider];
      return brand ? <BrandIcon brand={brand} size="inline" /> : glyph(KeyIcon);
    }
    if (id === 'key') return glyph(KeyIcon);
    if (id === 'credits') return glyph(WalletIcon);
    return glyph(UserIcon);
  };
  const modelBrandOf = (id: string) => modelBrand(report.labels.models[id]?.vendor ?? undefined) ?? inferModelBrand(id);
  const modelIcon = (id: string) => {
    const brand = modelBrandOf(id);
    return brand ? <BrandIcon brand={brand} size="inline" /> : glyph(CpuIcon);
  };
  const dimensions: Record<UsageDimension, DimensionInfo> = {
    model: {
      label: 'Model',
      name: id => report.labels.models[id]?.name ?? resourceModels[id] ?? (id === 'unknown' ? 'Unknown model' : id),
      icon: modelIcon,
      brand: modelBrandOf,
    },
    provider: {
      label: 'Model provider',
      name: value => providers[value]?.name ?? value,
      icon: value => {
        const brand = providers[value]?.brand;
        return brand ? <BrandIcon brand={brand} size="inline" /> : glyph(CpuIcon);
      },
      brand: value => providers[value]?.brand ?? null,
    },
    paidBy: {
      label: 'Paid by',
      name: value => paidByLabels[value] ?? value,
      icon: value => (value === 'credits' ? glyph(WalletIcon) : value === 'key' ? glyph(KeyIcon) : glyph(UserIcon)),
    },
    connection: { label: 'Plan or key', name: connectionName, icon: connectionIcon, brand: connectionBrand },
    usedBy: {
      label: 'Person or agent',
      name: value => {
        const [kind, id = ''] = value.split(/:(.*)/s);
        return kind === 'agent' ? agentName(id) : memberName(id);
      },
      icon: value => {
        const [kind, id = ''] = value.split(/:(.*)/s);
        return kind === 'agent' ? <MonsterAvatar agentId={id} size={24} /> : memberIcon(id);
      },
    },
    member: { label: 'Member', name: memberName, icon: memberIcon },
    agent: {
      label: 'Agent',
      name: agentName,
      icon: value => (value === 'none' ? null : <MonsterAvatar agentId={value} size={24} />),
    },
    activity: { label: 'Activity', name: activityName },
    fallback: {
      label: 'Fallback',
      name: value => {
        if (value === 'none') return 'Answered as chosen';
        const [reason = 'unknown', from = ''] = value.split('|');
        const why = fallbackReasons[reason as ModelFallbackReason] ?? fallbackReasons.unknown;
        return from ? `${connectionName(from)}: ${why}` : `Fell back: ${why}`;
      },
      icon: value => (value === 'none' ? null : glyph(RepeatIcon, 'text-warning')),
    },
    week: { label: 'Week', name: value => `Week of ${shortDate(value)}` },
    day: { label: 'Day', name: shortDate },
  };
  return dimensions;
}
export type UsageDimensions = ReturnType<typeof usageDimensions>;
