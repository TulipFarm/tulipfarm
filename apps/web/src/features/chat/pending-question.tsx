import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, HelpCircleIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';

export type QuestionDockEntry = {
  id: string;
  prompt: string;
};

export type QuestionDockControls = {
  index: number;
  count: number;
  collapsed: boolean;
  focusRequest: number;
  step: (delta: -1 | 1) => void;
  collapse: () => void;
};

type QuestionDockState = {
  entries: QuestionDockEntry[];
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
  setTarget: (target: HTMLDivElement | null) => void;
  setReturnFocus: (handler: (() => void) | null) => void;
};

const PendingQuestionsContext = createContext<QuestionDockState | null>(null);

export function PendingQuestionsProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<QuestionDockEntry[]>([]);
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
        if (existing.prompt === entry.prompt) return current;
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

  const collapse = useCallback(() => {
    cancelReturnFocus();
    setCollapsed(true);
    returnFocusFrameRef.current = requestAnimationFrame(() => {
      returnFocusFrameRef.current = null;
      returnFocusRef.current?.();
    });
  }, [cancelReturnFocus]);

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
      setTarget,
      setReturnFocus,
    }),
    [
      entries,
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
      setReturnFocus,
    ],
  );

  return <PendingQuestionsContext value={value}>{children}</PendingQuestionsContext>;
}

export function usePendingQuestion() {
  const dock = useContext(PendingQuestionsContext);
  return !!dock && dock.entries.length > 0 && !dock.collapsed;
}

export function useQuestionDockEntry(active: boolean, entry: QuestionDockEntry | null) {
  const dock = useContext(PendingQuestionsContext);
  const register = dock?.register;
  const remove = dock?.remove;
  const id = entry?.id ?? null;
  const prompt = entry?.prompt ?? '';

  useEffect(() => {
    if (!active || !id) return;
    register?.({ id, prompt });
  }, [active, id, prompt, register]);

  useEffect(() => {
    if (!active || !id) return;
    return () => remove?.(id);
  }, [active, id, remove]);

  if (!dock || !active || !id) return null;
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
  dock: Pick<QuestionDockControls, 'index' | 'count' | 'step' | 'collapse'>;
  label?: string;
  titleId?: string | undefined;
  minimizeTitle?: string;
  trailing?: ReactNode;
}) {
  const minimizeButton = (
    <Button size="icon-sm" variant="ghost" aria-label="Minimize question" title={minimizeTitle} onClick={dock.collapse}>
      <ChevronDownIcon size="sm" aria-hidden="true" />
    </Button>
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
