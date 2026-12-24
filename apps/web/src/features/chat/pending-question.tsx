import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  HelpCircleIcon,
} from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';

export type QuestionDockEntry = {
  id: string;
  prompt: string;
  dismissible?: boolean | undefined;
};

export type QuestionDockControls = {
  index: number;
  count: number;
  collapsed: boolean;
  focusRequest: number;
  step: (delta: -1 | 1) => void;
  collapse: () => void;
  dismiss?: (() => void) | undefined;
};

type QuestionDockState = {
  entries: QuestionDockEntry[];
  dismissed: ReadonlySet<string>;
  activeId: string | null;
  collapsed: boolean;
  target: HTMLDivElement | null;
  focusRequest: number;
  register: (entry: QuestionDockEntry) => void;
  remove: (id: string) => void;
  activate: (id: string) => void;
  step: (delta: -1 | 1) => void;
  collapse: () => void;
  expand: () => void;
  dismiss: (id: string) => void;
  setTarget: (target: HTMLDivElement | null) => void;
  setReturnFocus: (handler: (() => void) | null) => void;
};

const PendingQuestionsContext = createContext<QuestionDockState | null>(null);
const dismissedKey = 'tulipfarm:question-dock-dismissed';
const dismissedLimit = 200;

function storedDismissed() {
  try {
    const saved: unknown = JSON.parse(window.sessionStorage.getItem(dismissedKey) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter(item => typeof item === 'string') : []);
  } catch {
    return new Set<string>();
  }
}

export function PendingQuestionsProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<QuestionDockEntry[]>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(storedDismissed);
  const [selected, setSelected] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const returnFocusRef = useRef<(() => void) | null>(null);
  const returnFocusFrameRef = useRef<number | null>(null);

  const cancelReturnFocus = useCallback(() => {
    if (returnFocusFrameRef.current === null) return;
    cancelAnimationFrame(returnFocusFrameRef.current);
    returnFocusFrameRef.current = null;
  }, []);

  useEffect(() => cancelReturnFocus, [cancelReturnFocus]);

  const register = useCallback((entry: QuestionDockEntry) => {
    setEntries(current => {
      const existing = current.find(item => item.id === entry.id);
      if (existing) {
        if (existing.prompt === entry.prompt && existing.dismissible === entry.dismissible) return current;
        return current.map(item => (item.id === entry.id ? entry : item));
      }
      setCollapsed(false);
      return [...current, entry];
    });
  }, []);

  const remove = useCallback((id: string) => {
    setEntries(current => {
      const next = current.filter(item => item.id !== id);
      if (next.length === 0) setCollapsed(false);
      return next;
    });
  }, []);

  const activeId = entries.find(item => item.id === selected)?.id ?? entries[0]?.id ?? null;

  const activate = useCallback(
    (id: string) => {
      cancelReturnFocus();
      setSelected(id);
      setCollapsed(false);
      setFocusRequest(count => count + 1);
    },
    [cancelReturnFocus],
  );

  const step = useCallback(
    (delta: -1 | 1) => {
      if (entries.length <= 1) return;
      const currentIndex = entries.findIndex(item => item.id === activeId);
      const safeIndex = currentIndex === -1 ? 0 : currentIndex;
      const nextIndex = (safeIndex + delta + entries.length) % entries.length;
      const next = entries[nextIndex];
      if (!next) return;
      cancelReturnFocus();
      setSelected(next.id);
      setCollapsed(false);
      setFocusRequest(count => count + 1);
    },
    [entries, activeId, cancelReturnFocus],
  );

  const returnFocus = useCallback(() => {
    cancelReturnFocus();
    returnFocusFrameRef.current = requestAnimationFrame(() => {
      returnFocusFrameRef.current = null;
      returnFocusRef.current?.();
    });
  }, [cancelReturnFocus]);

  const collapse = useCallback(() => {
    setCollapsed(true);
    returnFocus();
  }, [returnFocus]);

  const dismiss = useCallback(
    (id: string) => {
      setDismissed(current => {
        if (current.has(id)) return current;
        const next = new Set([...current, id].slice(-dismissedLimit));
        try {
          window.sessionStorage.setItem(dismissedKey, JSON.stringify([...next]));
        } catch {}
        return next;
      });
      remove(id);
      returnFocus();
    },
    [remove, returnFocus],
  );

  const expand = useCallback(() => {
    cancelReturnFocus();
    setCollapsed(false);
    setFocusRequest(count => count + 1);
  }, [cancelReturnFocus]);

  const setReturnFocus = useCallback((handler: (() => void) | null) => {
    returnFocusRef.current = handler;
  }, []);

  const value = useMemo<QuestionDockState>(
    () => ({
      entries,
      dismissed,
      activeId,
      collapsed,
      target,
      focusRequest,
      register,
      remove,
      activate,
      step,
      collapse,
      expand,
      dismiss,
      setTarget,
      setReturnFocus,
    }),
    [
      entries,
      dismissed,
      activeId,
      collapsed,
      target,
      focusRequest,
      register,
      remove,
      activate,
      step,
      collapse,
      expand,
      dismiss,
      setReturnFocus,
    ],
  );

  return <PendingQuestionsContext value={value}>{children}</PendingQuestionsContext>;
}

export function usePendingQuestion() {
  const dock = useContext(PendingQuestionsContext);
  return !!dock && dock.entries.length > 0 && !dock.collapsed;
}

export function useShownRequest(requestIds: readonly string[]) {
  const dock = useContext(PendingQuestionsContext);
  if (!dock) return null;
  if (dock.activeId && requestIds.includes(dock.activeId)) return dock.activeId;
  return dock.entries.filter(entry => requestIds.includes(entry.id)).at(-1)?.id ?? null;
}

export function useQuestionDockEntry(active: boolean, entry: QuestionDockEntry | null) {
  const dock = useContext(PendingQuestionsContext);
  const register = dock?.register;
  const remove = dock?.remove;
  const id = entry?.id ?? null;
  const prompt = entry?.prompt ?? '';
  const dismissible = !!entry?.dismissible;
  const docked = active && !!id && !dock?.dismissed.has(id);

  useEffect(() => {
    if (!docked || !id) return;
    register?.({ id, prompt, dismissible });
  }, [docked, id, prompt, dismissible, register]);

  useEffect(() => {
    if (!docked || !id) return;
    return () => remove?.(id);
  }, [docked, id, remove]);

  if (!dock || !docked || !id) return null;
  const index = dock.entries.findIndex(item => item.id === id);
  return {
    target: dock.target,
    active: dock.activeId === id,
    collapsed: dock.collapsed,
    focusRequest: dock.focusRequest,
    index: index === -1 ? 0 : index,
    count: dock.entries.length,
    step: dock.step,
    collapse: dock.collapse,
    expand: dock.expand,
    dismiss: dismissible ? () => dock.dismiss(id) : undefined,
  };
}

function plainPromptText(prompt: string) {
  return prompt
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function QuestionDock({ onReturnFocus }: { onReturnFocus?: (() => void) | undefined }) {
  const dock = useContext(PendingQuestionsContext);
  const setReturnFocus = dock?.setReturnFocus;
  useEffect(() => {
    setReturnFocus?.(onReturnFocus ?? null);
    return () => setReturnFocus?.(null);
  }, [onReturnFocus, setReturnFocus]);

  if (!dock) return null;
  const activeEntry = dock.entries.find(item => item.id === dock.activeId) ?? null;
  const activeIndex = activeEntry ? dock.entries.findIndex(item => item.id === activeEntry.id) : -1;

  return (
    <div hidden={!activeEntry} data-slot="question-dock" className="question-dock">
      {activeEntry && dock.collapsed && (
        <div className="question-dock-collapsed flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-sm text-card-foreground shadow-sm">
          <span className="shrink-0 text-muted-foreground">
            <HelpCircleIcon size="sm" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1 truncate font-medium">{plainPromptText(activeEntry.prompt)}</span>
          {dock.entries.length > 1 && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {activeIndex + 1}/{dock.entries.length}
            </span>
          )}
          <Button size="sm" variant="ghost" aria-label="Expand question" onClick={dock.expand}>
            <ChevronUpIcon size="sm" aria-hidden="true" />
            Answer
          </Button>
          {activeEntry.dismissible && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Dismiss question"
              title="Dismiss"
              onClick={() => dock.dismiss(activeEntry.id)}
            >
              <CloseIcon size="sm" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
      <div ref={dock.setTarget} hidden={!activeEntry || dock.collapsed} />
    </div>
  );
}

export function QuestionDockHeader({
  dock,
  label = 'Question',
  titleId,
  minimizeTitle = 'Minimize (Esc)',
  trailing,
}: {
  dock: Pick<QuestionDockControls, 'index' | 'count' | 'step' | 'collapse' | 'dismiss'>;
  label?: string;
  titleId?: string | undefined;
  minimizeTitle?: string;
  trailing?: ReactNode;
}) {
  const minimizeButton = (
    <div className="flex items-center gap-0.5">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Minimize question"
        title={minimizeTitle}
        onClick={dock.collapse}
      >
        <ChevronDownIcon size="sm" aria-hidden="true" />
      </Button>
      {dock.dismiss && (
        <Button size="icon-sm" variant="ghost" aria-label="Dismiss question" title="Dismiss" onClick={dock.dismiss}>
          <CloseIcon size="sm" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
  return (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <span id={titleId}>{label}</span>
        {dock.count > 1 && (
          <div className="flex items-center gap-0.5">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Previous question"
              title="Previous question ([)"
              onClick={() => dock.step(-1)}
            >
              <ChevronLeftIcon size="sm" aria-hidden="true" />
            </Button>
            <span className="px-1 tabular-nums">
              {dock.index + 1}/{dock.count}
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Next question"
              title="Next question (])"
              onClick={() => dock.step(1)}
            >
              <ChevronRightIcon size="sm" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
      {trailing ? (
        <div className="flex items-center gap-2">
          {trailing}
          {minimizeButton}
        </div>
      ) : (
        minimizeButton
      )}
    </div>
  );
}
