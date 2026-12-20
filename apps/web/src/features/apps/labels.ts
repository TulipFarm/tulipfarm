import type { BadgeVariant } from '@tulipfarm/sprout/badge';
import type { AppDetail, AppDraftState, AppSummary } from './api';
import { unitsPerCredit } from './api';

type Tone = BadgeVariant;

export const kindLabels = { public: 'Public', private: 'Private' } as const;

type ServingStatus = { status: 'disabled' | 'paused' | 'draft' | 'live'; label: string; tone: Tone };

export function servingStatus(app: AppSummary): ServingStatus | null {
  if (app.kind === 'private') return null;
  if (app.stops.disabledAt) return { status: 'disabled', label: 'Turned off by an admin', tone: 'destructive' };
  if (app.stops.budgetPausedAt) return { status: 'paused', label: 'Paused: app credit limit reached', tone: 'warning' };
  if (app.stops.editorPausedAt) return { status: 'paused', label: 'Paused by an editor', tone: 'warning' };
  if (!app.liveReleaseId) return { status: 'draft', label: 'Draft', tone: 'secondary' };
  return { status: 'live', label: 'Live', tone: 'success' };
}

export const draftLabels: Record<AppDraftState, string> = {
  empty: 'No changes',
  editing: 'Changing in chat',
  building: 'Building',
  // oxlint-disable-next-line tulipfarm/product-copy -- A draft state identifier, not user-facing copy.
  'preview-ready': 'Built, not published',
  live: 'No changes',
  failed: 'Build failed',
  saved: 'Saved, not built',
};

export function approvalLabel(approval: AppSummary['approval']): { label: string; tone: Tone } {
  switch (approval.state) {
    case 'not-requested':
      return { label: 'Approval not requested', tone: 'secondary' };
    case 'requested':
      return { label: 'Waiting for approval', tone: 'info' };
    case 'approved':
      return { label: 'Approved', tone: 'success' };
    case 'rejected':
      return { label: 'Rejected', tone: 'destructive' };
  }
}

export const roleLabels = { use: 'Can use', edit: 'Can edit' } as const;

export function creditsLabel(units: string) {
  const value = BigInt(units);
  const whole = value / unitsPerCredit;
  return `${whole.toLocaleString()} ${whole === 1n ? 'credit' : 'credits'} a month`;
}

export function creditsToUnits(text: string) {
  const trimmed = text.trim().replaceAll(',', '');
  if (!/^\d{1,12}$/.test(trimmed)) return null;
  return (BigInt(trimmed) * unitsPerCredit).toString();
}

const dateFormat = new Intl.DateTimeFormat([], { month: 'short', day: 'numeric', year: 'numeric' });
export const formatDay = (iso: string) => dateFormat.format(new Date(iso));

export const shortCommit = (commit: string) => commit.slice(0, 7);

export const creditPauseNote =
  'This app reached its monthly credit limit. Raise the limit in Settings to resume now, or wait for next month’s reset.';

export const tulipfarmAddress = (workspaceSlug: string, appSlug: string) => `/${workspaceSlug}/apps/${appSlug}`;

export const canEdit = (app: AppSummary | AppDetail) => app.role === 'edit';
