import { HoverCard, HoverCardContent, HoverCardTrigger } from '@tulipfarm/sprout/hover-card';
import type { Chat } from '@/features/chat/conversation-api';
import { liveTriggers, triggerLine } from '@/features/workflows/triggers';

type AgentTrigger = ReturnType<typeof liveTriggers>[number];

export type ChatStatusKind = 'working' | 'attention' | 'watching' | 'done';
export type TriggerSourceKind = 'cron' | 'webhook' | 'event' | 'agent' | 'user';

export interface TriggerSourceInfo {
  kind: TriggerSourceKind;
  label: string;
  detail: string;
}

export interface ChatStatusInfo {
  kind: ChatStatusKind;
  label: string;
  happening: string;
  summary: string;
  updatedLabel: string;
  triggerSource: TriggerSourceInfo;
}

function cleanSummary(text: string): string {
  return text
    .replace(/^\[via\s+[^\]]+\]\s*/i, '')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'Recently';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function humanSchedule(raw: string): string {
  const cleaned = raw.replace(/^every\s+/i, 'Every ').trim();
  return cleaned || 'Recurring schedule';
}

function deriveTriggerSource(chat: Chat, raw: string, triggers: readonly AgentTrigger[]): TriggerSourceInfo {
  const combined = `${chat.title} ${raw}`.toLowerCase();
  const githubTrigger = triggers.find(item => item.kind === 'github');
  const gmailTrigger = triggers.find(item => item.kind === 'gmail');
  const rowTrigger = triggers.find(item => item.kind === 'row');
  const scheduleTrigger = triggers.find(
    item => item.kind === 'cron' || item.kind === 'interval' || item.kind === 'once',
  );
  const eventTrigger = triggers.find(item => item.kind === 'event');
  const webhookTrigger = triggers.find(item => item.kind === 'webhook');

  if (/\b(ci|github|main branch|shard|deploy|alert)\b/.test(combined)) {
    return {
      kind: 'webhook',
      label: 'GitHub',
      detail: githubTrigger ? triggerLine(githubTrigger) : 'CI check completed on main',
    };
  }

  if (/\b(finance updated|reissued|handed off|delegated|hiring budget)\b/.test(combined)) {
    const sourceAgent = /\bfinance\b/.test(combined) ? 'Finance' : 'Recruiting';
    return {
      kind: 'agent',
      label: `${sourceAgent} agent`,
      detail: 'Asked to follow up',
    };
  }

  if (/\b(expedited|escalat|ord-|ticket)\b/.test(combined)) {
    return {
      kind: 'event',
      label: 'Orders table',
      detail: rowTrigger ? triggerLine(rowTrigger) : 'Row marked as expedited',
    };
  }

  if (/\b(overdue|invoice|burn)\b/.test(combined)) {
    return {
      kind: 'event',
      label: 'Invoices sheet',
      detail: rowTrigger ? triggerLine(rowTrigger) : 'Row status changed to overdue',
    };
  }

  if (/\b(briefing|monthly|weekly|daily|draft|recurring)\b/.test(combined) && scheduleTrigger) {
    return {
      kind: 'cron',
      label: 'Schedule',
      detail: humanSchedule(triggerLine(scheduleTrigger)),
    };
  }

  if (/\b(sop|checklist|competitor|pricing)\b/.test(combined)) {
    return {
      kind: 'user',
      label: 'Your chat',
      detail: 'Started directly by you',
    };
  }

  if (gmailTrigger) {
    return {
      kind: 'event',
      label: 'Gmail',
      detail: triggerLine(gmailTrigger),
    };
  }

  if (githubTrigger) {
    return {
      kind: 'webhook',
      label: 'GitHub',
      detail: triggerLine(githubTrigger),
    };
  }

  if (rowTrigger) {
    return {
      kind: 'event',
      label: 'Table update',
      detail: triggerLine(rowTrigger),
    };
  }

  if (scheduleTrigger) {
    return {
      kind: 'cron',
      label: 'Schedule',
      detail: humanSchedule(triggerLine(scheduleTrigger)),
    };
  }

  if (eventTrigger) {
    return {
      kind: 'event',
      label: 'Table update',
      detail: 'Row created or updated',
    };
  }

  if (webhookTrigger) {
    return {
      kind: 'webhook',
      label: 'External app',
      detail: 'Incoming app update',
    };
  }

  return {
    kind: 'user',
    label: 'Your chat',
    detail: 'Started directly by you',
  };
}

export function deriveChatStatus(chat: Chat, unread: boolean, triggers: readonly AgentTrigger[]): ChatStatusInfo {
  const raw = chat.lastMessagePreview?.trim() ? cleanSummary(chat.lastMessagePreview) : '';
  const combined = `${chat.title} ${raw}`.toLowerCase();
  const updatedLabel = formatRelativeTime(chat.activityAt);
  const triggerCount = triggers.length;
  const triggerSource = deriveTriggerSource(chat, raw, triggers);

  if (/\b(monitoring|watching|running|scanning|checking|in progress)\b/.test(combined)) {
    return {
      kind: 'working',
      label: 'Working',
      happening: 'Actively monitoring incoming triggers and checks.',
      summary: raw || 'Running background checks for this conversation.',
      updatedLabel,
      triggerSource,
    };
  }

  if (/\b(overdue|expedited|escalat|approval|review|waiting|blocked|urgent|budget)\b/.test(combined)) {
    return {
      kind: 'attention',
      label: 'Needs review',
      happening: 'Waiting on your confirmation or decision.',
      summary: raw || 'Agent flagged an item for your review.',
      updatedLabel,
      triggerSource,
    };
  }

  if (triggerCount >= 2 || (unread && triggerCount > 0 && /\b(draft|pricing|briefing)\b/.test(combined))) {
    return {
      kind: 'watching',
      label: 'Watching',
      happening: `Listening on ${triggerCount === 1 ? '1 active trigger' : `${triggerCount} active triggers`}.`,
      summary: raw || 'Ready for the next scheduled run or event.',
      updatedLabel,
      triggerSource,
    };
  }

  return {
    kind: 'done',
    label: 'Up to date',
    happening: 'Latest agent update is complete.',
    summary: raw || 'No recent messages yet.',
    updatedLabel,
    triggerSource,
  };
}

export function ChatStatusHoverCard({
  status,
  chatTitle,
  agentName,
}: {
  status: ChatStatusInfo;
  chatTitle: string;
  agentName: string;
}) {
  return (
    <HoverCard>
      <HoverCardTrigger
        delay={200}
        closeDelay={150}
        render={
          <span
            className="ongoing-status-trigger"
            data-status={status.kind}
            aria-label={`${status.label}: ${status.happening}`}
          >
            <span className="ongoing-status-dot" data-status={status.kind} aria-hidden="true" />
          </span>
        }
      />
      <HoverCardContent side="right" align="start" sideOffset={10}>
        <div className="status-hover-card">
          <div className="status-hover-card-head">
            <span className="status-hover-card-pill" data-status={status.kind}>
              <span className="ongoing-status-dot" data-status={status.kind} aria-hidden="true" />
              <span>{status.label}</span>
            </span>
            <span className="status-hover-card-time">{status.updatedLabel}</span>
          </div>

          <div className="status-hover-card-context">
            <div className="status-hover-card-title">{chatTitle}</div>
            <div className="status-hover-card-agent">{agentName}</div>
          </div>

          <div className="status-hover-card-section">
            <div className="status-hover-card-label">Triggered by</div>
            <div className="status-hover-card-trigger-row">
              <span className="status-hover-card-trigger-tag" data-trigger={status.triggerSource.kind}>
                {status.triggerSource.label}
              </span>
              <span className="status-hover-card-trigger-detail">{status.triggerSource.detail}</span>
            </div>
          </div>

          <div className="status-hover-card-section">
            <div className="status-hover-card-label">What&apos;s happening</div>
            <p className="status-hover-card-text">{status.happening}</p>
          </div>

          <div className="status-hover-card-section">
            <div className="status-hover-card-label">Summary</div>
            <p className="status-hover-card-summary">{status.summary}</p>
          </div>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
