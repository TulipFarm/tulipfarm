import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronUpIcon, CloseIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Spinner } from '@tulipfarm/sprout/spinner';

type Entry = {
  id: string;
  title: string;
  status: string;
  order: number;
  label?: string | undefined;
  schema?: boolean | undefined;
  fields?: string | undefined;
};
type Dock = {
  target: HTMLDivElement | null;
  activeId: string | null;
  collapsed: boolean;
  entries: Entry[];
  register: (entry: Entry) => void;
  remove: (id: string) => void;
  activate: (id: string) => void;
  toggleCollapsed: () => void;
  dismiss: () => void;
  setTarget: (target: HTMLDivElement | null) => void;
};
const ApprovalDockContext = createContext<Dock | null>(null);
const activeStatuses = new Set(['pending', 'approved', 'running', 'partial']);
const attentionStatuses = new Set(['pending', 'failed', 'partial']);
const statusLabels: Record<string, string> = {
  loading: 'Loading',
  pending: 'Needs approval',
  superseded: 'Replaced',
  approved: 'Approved',
  running: 'Applying…',
  completed: 'Done',
  partial: 'Partial',
  failed: 'Needs attention',
  cancelled: 'Cancelled',
  rejected: 'Rejected',
  expired: 'Expired',
};

const statusBadgeVariant = (status: string) =>
  status === 'completed'
    ? 'success'
    : status === 'pending' || status === 'running' || status === 'approved'
      ? 'info'
      : status === 'failed' || status === 'rejected'
        ? 'destructive'
        : 'secondary';

export function ApprovalDockProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const register = useCallback(
    (entry: Entry) =>
      setEntries(previous => {
        const current = previous.find(item => item.id === entry.id);
        if (
          current?.title === entry.title &&
          current.status === entry.status &&
          current.order === entry.order &&
          current.label === entry.label &&
          current.schema === entry.schema &&
          current.fields === entry.fields
        )
          return previous;
        return [...previous.filter(item => item.id !== entry.id), entry].sort(
          (a, b) => b.order - a.order || a.id.localeCompare(b.id),
        );
      }),
    [],
  );
  const remove = useCallback((id: string) => setEntries(previous => previous.filter(entry => entry.id !== id)), []);
  const [focusRequest, setFocusRequest] = useState(0);
  const activate = useCallback((id: string) => {
    setSelected(id);
    setCollapsed(false);
    setFocusRequest(request => request + 1);
  }, []);
  const toggleCollapsed = useCallback(() => setCollapsed(current => !current), []);
  useEffect(() => {
    if (focusRequest) target?.focus({ preventScroll: true });
  }, [focusRequest, target]);
  const [lastActive, setLastActive] = useState<string | null>(null);
  const dismiss = useCallback(() => {
    setSelected(null);
    setLastActive(null);
    setCollapsed(false);
  }, []);
  const waiting = entries.find(entry => activeStatuses.has(entry.status))?.id ?? null;
  useEffect(() => {
    if (waiting) {
      setLastActive(waiting);
      setCollapsed(false);
    }
  }, [waiting]);
  const activeId =
    entries.find(entry => entry.id === selected)?.id ??
    waiting ??
    entries.find(entry => entry.id === lastActive)?.id ??
    null;
  const value = useMemo(
    () => ({ entries, activeId, collapsed, target, register, remove, activate, toggleCollapsed, dismiss, setTarget }),
    [entries, activeId, collapsed, target, register, remove, activate, toggleCollapsed, dismiss],
  );
  return <ApprovalDockContext value={value}>{children}</ApprovalDockContext>;
}

export function useApprovalDockEntry(entry: Entry) {
  const dock = useContext(ApprovalDockContext);
  const register = dock?.register,
    remove = dock?.remove;
  useEffect(() => {
    register?.(entry);
  }, [register, entry.id, entry.title, entry.status, entry.order, entry.label, entry.schema, entry.fields]);
  useEffect(() => () => remove?.(entry.id), [remove, entry.id]);
  return dock
    ? {
        target: dock.target,
        active: dock.activeId === entry.id,
        collapsed: dock.collapsed,
        latest: dock.entries[0]?.id === entry.id,
        activate: () => dock.activate(entry.id),
      }
    : null;
}

export function useApprovalDockEntries() {
  return useContext(ApprovalDockContext)?.entries ?? [];
}

export function useApprovalDockNeedsAttention() {
  const dock = useContext(ApprovalDockContext);
  if (!dock?.activeId) return false;
  const active = dock.entries.find(entry => entry.id === dock.activeId);
  return !!active && attentionStatuses.has(active.status);
}

export const proposalStatusLabel = (status: string) => statusLabels[status] ?? status;

function entryName(entry: Entry) {
  const label = entry.label?.trim();
  if (label) return label;
  return entry.title.trim();
}

export function ApprovalDock() {
  const dock = useContext(ApprovalDockContext);
  if (!dock) return null;
  const entries = dock.entries.filter(
    entry =>
      entry.id === dock.activeId ||
      (entry.status !== 'superseded' && entry.status !== 'completed' && entry.status !== 'rejected'),
  );
  const docked = entries.find(entry => entry.id === dock.activeId);
  const settled = !!docked && !activeStatuses.has(docked.status) && docked.status !== 'loading';
  const running = !!docked && (docked.status === 'running' || docked.status === 'approved');
  return (
    <div hidden={!docked} className="space-y-1.5">
      {docked && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5">
          {running && <Spinner aria-hidden="true" />}
          {entries.length === 1 ? (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 text-xs text-muted-foreground">Table proposal</span>
              <span className="truncate text-xs font-medium text-foreground">{entryName(docked)}</span>
              <Badge variant={statusBadgeVariant(docked.status)}>{statusLabels[docked.status] ?? docked.status}</Badge>
            </div>
          ) : entries.length <= 3 ? (
            <div
              className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
              role="tablist"
              aria-label="Table proposals"
            >
              {entries.map(entry => {
                const selected = entry.id === dock.activeId;
                return (
                  <Button
                    key={entry.id}
                    size="sm"
                    variant={selected ? 'secondary' : 'ghost'}
                    aria-pressed={selected}
                    onClick={() => dock.activate(entry.id)}
                  >
                    <span className="max-w-36 truncate">{entryName(entry)}</span>
                    <Badge variant={statusBadgeVariant(entry.status)}>
                      {statusLabels[entry.status] ?? entry.status}
                    </Badge>
                  </Button>
                );
              })}
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 text-xs text-muted-foreground">{entries.length} proposals</span>
              <Select
                value={dock.activeId}
                onValueChange={value => {
                  if (value) dock.activate(value);
                }}
                items={entries.map(entry => ({
                  value: entry.id,
                  label: `${entryName(entry)} · ${statusLabels[entry.status] ?? entry.status}`,
                }))}
              >
                <SelectTrigger width="full" size="sm" aria-label="Choose proposal">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {entries.map(entry => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {entryName(entry)} · {statusLabels[entry.status] ?? entry.status}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={dock.collapsed ? 'Expand proposal' : 'Collapse proposal'}
              title={dock.collapsed ? 'Expand proposal' : 'Collapse proposal'}
              onClick={dock.toggleCollapsed}
            >
              {dock.collapsed ? (
                <ChevronUpIcon size="sm" aria-hidden="true" />
              ) : (
                <ChevronDownIcon size="sm" aria-hidden="true" />
              )}
            </Button>
            {settled && (
              <Button size="icon-sm" variant="ghost" aria-label="Hide proposal" title="Hide" onClick={dock.dismiss}>
                <CloseIcon size="sm" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      )}
      <div ref={dock.setTarget} hidden={dock.collapsed} tabIndex={-1} role="region" aria-label="Table approval" />
    </div>
  );
}
