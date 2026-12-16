import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { MaximizeIcon, MinusIcon } from '@tulipfarm/icons';
import { useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import { budStateSchema, type BudState } from '@tulipfarm/conversations/bud-contracts';
import { apiOrigin } from '@/lib/auth';
import { takeOnboardingToContinue } from '@/lib/onboarding';
import { jsonResponse, readJson, responseError } from '@/lib/http';
import { featureKey, freshness, useFeatureRead } from '@/lib/query';
import { useFeatureContext } from '@/lib/query/provider';
import { onWindowReturn } from '@/lib/window-return';
import { useViewportInset } from '@/lib/viewport-inset';
import { workspaceRoute } from '@/router';
import { Button } from '@tulipfarm/sprout/button';
import { Popover, PopoverContent, PopoverTitle, PopoverDescription, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { BudLauncher } from '@/components/bud-launcher';
import { PopoverClose } from '@/components/ui/popover-close';
import { Bud } from './bud';
import { BudContext, type BudCommand } from './bud-context';
import { BudRequestError, request } from './bud-api';
import { ChatHeaderContext } from './header-context';
import { sourcePickerIntegration } from './recommendation-keys';
import { budCornerClasses, nearestBudCorner, useBudPosition } from './bud-position';
import { useConversationChanges } from './queries';

const BudChat = lazy(() => import('./private-conversations').then(module => ({ default: module.BudConversation })));
const key = ['bud'] as const;
const narrowScreen = '(max-width: 1279px)';
const subscribeWidth = (changed: () => void) => {
  const media = window.matchMedia(narrowScreen);
  media.addEventListener('change', changed);
  return () => media.removeEventListener('change', changed);
};
async function continueOnboarding(workspaceId: string) {
  const response = await jsonResponse(`${apiOrigin}/v1/workspaces/${workspaceId}/bud/onboarding`, {
    method: 'POST',
    body: {},
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000),
  });
  const body = await readJson(response);
  if (!response.ok) throw new BudRequestError(response.status, responseError(body, 'bud-unavailable'));
  return budStateSchema.parse(body);
}
async function load(workspaceId: string, signal: AbortSignal) {
  try {
    const state = await request(workspaceId, signal);
    return state.onboarding === 'active' && state.conversationId
      ? request(workspaceId, signal, { kind: 'sync' })
      : state;
  } catch (error) {
    if (error instanceof BudRequestError && error.message === 'bud-not-initialized')
      return request(workspaceId, signal, { kind: 'bootstrap' });
    throw error;
  }
}
const canInterrupt = () =>
  document.visibilityState === 'visible' &&
  !Array.from(document.querySelectorAll('[role="dialog"]')).some(dialog => dialog.getClientRects().length > 0) &&
  !(
    document.activeElement instanceof HTMLElement &&
    document.activeElement.matches('input,textarea,[contenteditable="true"]')
  );

export function BudProvider({ children, headerActions }: { children: ReactNode; headerActions: HTMLElement | null }) {
  const { workspace } = workspaceRoute.useRouteContext();
  const { runtime, scope, current } = useFeatureContext();
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useLocation({ select: location => location.pathname });
  const globalHeader = useContext(ChatHeaderContext);
  const cleanPath = pathname.replace(/\/$/, '');
  const docked =
    cleanPath === `/${workspace.slug}/settings/code` ||
    cleanPath === `/${workspace.slug}/members` ||
    cleanPath === `/${workspace.slug}/teams` ||
    cleanPath === `/${workspace.slug}/grants` ||
    pathname === `/${workspace.slug}/calendar` ||
    cleanPath === `/${workspace.slug}` ||
    pathname.startsWith(`/${workspace.slug}/chat/`);
  const changes = useConversationChanges();
  const read = useFeatureRead({
    key,
    load: signal => load(workspace.id, signal),
    staleTime: freshness.chat,
    pollWhile: data =>
      (data.onboarding === 'active' && !!data.conversationId) ||
      data.preferences.some(item => item.status === 'asking' || item.status === 'proposed'),
    interval: 15_000,
    maxChecks: 120,
  });
  const data = read.state.kind === 'ready' ? read.state.data : null;
  const [open, setOpen] = useState(false);
  const position = useBudPosition();
  const dock = useRef<HTMLElement | null>(null);
  const launcher = useRef<HTMLButtonElement | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean; wasOpen: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [mainHost, setMainHost] = useState<HTMLDivElement | null>(null);
  const [panelHost, setPanelHost] = useState<HTMLDivElement | null>(null);
  const [parkingHost, setParkingHost] = useState<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const failure =
    error ??
    (read.state.kind === 'error' || (read.state.kind === 'ready' && read.state.error)
      ? 'Bud could not load. Reload Bud to try again.'
      : null);
  const writing = useRef(false);
  const mounted = useRef(true);
  const [container] = useState(() => {
    const element = document.createElement('div');
    element.dataset.budConversation = '';
    element.className = 'flex min-h-0 flex-1 flex-col';
    return element;
  });
  const full = !!data?.conversationId && pathname === `/${workspace.slug}/chat/${data.conversationId}`;
  const narrow = useSyncExternalStore(
    subscribeWidth,
    () => window.matchMedia(narrowScreen).matches,
    () => false,
  );
  useViewportInset(dock, position.corner.startsWith('top') ? '--floating-top-inset' : '--floating-bottom-inset', {
    enabled: !docked && !full,
    gap: 32,
  });
  const returnFromSetup = useCallback(() => {
    if (full) router.history.replace(`/${workspace.slug}`);
    else setOpen(false);
  }, [full, router, workspace.slug]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const ready = !!data;
  const continued = useRef<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    const marked = takeOnboardingToContinue(workspace.id);
    if (!marked && !(data.onboarding === 'active' && !data.conversationId)) return;
    if (continued.current === workspace.id) return;
    continued.current = workspace.id;
    void continueOnboarding(workspace.id)
      .then(async next => {
        if (!mounted.current || !current()) return;
        runtime.client.setQueryData(featureKey(scope, key), next);
        if (!next.conversationId) return;
        await changes.created(next.conversationId);
        await navigate({
          to: '/$workspaceSlug/chat/$chatId',
          params: { workspaceSlug: workspace.slug, chatId: next.conversationId },
          replace: true,
        });
      })
      .catch(() => {});
  }, [
    ready,
    data?.onboarding,
    data?.conversationId,
    workspace.id,
    workspace.slug,
    current,
    runtime,
    scope,
    changes,
    navigate,
  ]);
  const command = useCallback(
    async (input: BudCommand) => {
      if (writing.current || !current()) return null;
      writing.current = true;
      setBusy(true);
      setError(null);
      try {
        const next = await request(workspace.id, new AbortController().signal, input);
        if (!mounted.current || !current()) return null;
        runtime.client.setQueryData(featureKey(scope, key), next);
        return next;
      } catch (cause) {
        if (mounted.current && current()) {
          setError(
            cause instanceof BudRequestError && cause.message === 'credits-exhausted'
              ? 'Bud needs workspace credits to start a reply. Add credits, then try again.'
              : cause instanceof BudRequestError && cause.status === 409
                ? 'This changed before it could be saved. Reload Bud and review the current value.'
                : 'Bud could not finish that action. Your input is still here. Try again.',
          );
          if (cause instanceof BudRequestError && [401, 403, 404].includes(cause.status))
            runtime.client.removeQueries({ queryKey: featureKey(scope, key), exact: true });
        }
        return null;
      } finally {
        writing.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [workspace.id, current, runtime, scope],
  );
  useEffect(() => {
    let stream: ReturnType<typeof import('./recommendation-stream').createRecommendationStream> | undefined;
    let closed = false;
    const reconnect = () => {
      if (current()) stream?.start();
    };
    const visibility = () => {
      if (document.visibilityState !== 'hidden') reconnect();
    };
    void import('./recommendation-stream').then(({ createRecommendationStream }) => {
      if (closed) return;
      stream = createRecommendationStream(
        `${apiOrigin}/v1/workspaces/${workspace.id}/recommendations/events`,
        { workspaceId: workspace.id, membershipId: scope.kind === 'workspace' ? scope.membershipId : '' },
        kind => {
          if (!current()) return;
          if (kind === 'conceal')
            runtime.client.setQueryData<BudState>(featureKey(scope, key), previous =>
              previous ? { ...previous, nudge: null } : previous,
            );
          void runtime.applyChange(scope, { kind: 'change', keys: [key], background: true });
        },
      );
      if (current()) stream.start();
    });
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('online', reconnect);
    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('online', reconnect);
      stream?.stop();
    };
  }, [workspace.id, scope, current, runtime]);
  useEffect(
    () =>
      onWindowReturn(() => {
        void read.refresh();
      }),
    [read.refresh],
  );
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void read.refresh();
    }, 30 * 60_000);
    return () => clearInterval(timer);
  }, [data?.nudge?.fingerprint, read.refresh]);
  useEffect(() => {
    if (!data?.nudge || data.nudge.presented || full || open || busy || error) return;
    const fingerprint = data.nudge.fingerprint;
    const show = () => {
      if (canInterrupt()) void command({ kind: 'present', fingerprint });
    };
    const timer = window.setInterval(show, 1000);
    show();
    document.addEventListener('focusout', show);
    document.addEventListener('visibilitychange', show);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('focusout', show);
      document.removeEventListener('visibilitychange', show);
    };
  }, [data?.nudge, full, open, busy, error, command]);
  useLayoutEffect(() => {
    const host = full ? mainHost : (panelHost ?? parkingHost);
    if (host) host.appendChild(container);
    return () => {
      container.remove();
    };
  }, [full, mainHost, panelHost, parkingHost, container]);
  useEffect(() => {
    if (full) setOpen(false);
  }, [full]);
  const reveal = async () => {
    const next = data?.conversationId ? data : await command({ kind: 'open' });
    if (next?.conversationId) setOpen(true);
  };
  const movePointer = (event: PointerEvent<HTMLButtonElement>) => {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    const x = event.clientX - start.x,
      y = event.clientY - start.y;
    if (!start.moved && Math.hypot(x, y) < 8) return;
    if (!start.moved) setOpen(false);
    start.moved = true;
    if (dock.current) dock.current.style.transform = `translate(${x}px,${y}px)`;
  };
  const finishDrag = (event: PointerEvent<HTMLButtonElement>, cancel = false) => {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    drag.current = null;
    if (dock.current) dock.current.style.transform = '';
    if (start.moved) {
      suppressClick.current = true;
      if (!cancel) position.move(nearestBudCorner(event.clientX, event.clientY, window.innerWidth, window.innerHeight));
      if (start.wasOpen) setOpen(true);
    }
  };
  const nudge = data?.nudge?.presented ? data.nudge : null;
  const acceptNudge = useCallback(async () => {
    if (!nudge) return false;
    const next = await command({ kind: 'open-nudge', fingerprint: nudge.fingerprint });
    if (!next) return false;
    if (nudge.action.kind === 'open')
      if (nudge.action.sourcePicker)
        void navigate({
          to: '/$workspaceSlug/integrations/$integrationId',
          params: { workspaceSlug: workspace.slug, integrationId: sourcePickerIntegration[nudge.action.sourcePicker] },
          search: { tab: 'knowledge' },
        });
      else
        void navigate({
          to: `/$workspaceSlug/${nudge.action.destination}`,
          params: { workspaceSlug: workspace.slug },
        });
    else {
      setOpen(true);
      if (next.conversationId) void changes.created(next.conversationId);
    }
    return true;
  }, [nudge, command, navigate, workspace.slug, changes]);
  const context = useMemo(
    () => ({
      state: data,
      busy,
      error: failure,
      command,
      acceptNudge,
      refresh: () => {
        setError(null);
        void read.refresh();
      },
      returnFromSetup,
      mainHost: setMainHost,
    }),
    [data, busy, failure, command, acceptNudge, read.refresh, returnFromSetup],
  );
  const failureNotice = failure && (
    <div role="alert" className="rounded-lg border bg-popover p-2 text-sm">
      <p>{failure}</p>
      <Button size="sm" variant="ghost" onClick={context.refresh}>
        Reload Bud
      </Button>
    </div>
  );
  const launcherDock = !full && (
    <aside
      ref={dock}
      aria-label="Bud assistant"
      data-corner={docked ? 'header' : position.corner}
      className={
        docked
          ? 'relative z-40 flex items-center'
          : `fixed z-40 flex max-w-xs flex-col gap-2 ${budCornerClasses[position.corner]}`
      }
    >
      {docked && failureNotice && (
        <div className="fixed inset-x-4 top-14 z-50 grid gap-2 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:w-72">
          {failureNotice}
        </div>
      )}
      <PopoverTrigger
        ref={launcher}
        render={<BudLauncher docked={docked} variant={docked ? 'ghost' : 'outline'} />}
        aria-label={
          docked
            ? open
              ? 'Bud. Minimize quick chat'
              : 'Bud. Open quick chat'
            : open
              ? 'Minimize quick chat. Separate private chat'
              : 'Bud quick chat. Separate private chat. Open quick chat'
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        title={
          docked
            ? 'Your separate private quick chat'
            : 'Your separate private quick chat. Drag to move to another corner.'
        }
        disabled={busy || read.state.kind === 'loading'}
        onMouseDown={event => {
          if (!docked && event.button === 0) event.preventDefault();
        }}
        onPointerDown={event => {
          if (docked || event.button !== 0 || !event.isPrimary) return;
          suppressClick.current = false;
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, wasOpen: open };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={movePointer}
        onPointerUp={event => finishDrag(event)}
        onPointerCancel={event => finishDrag(event, true)}
        onLostPointerCapture={event => finishDrag(event, true)}
        onClick={event => {
          if (suppressClick.current && event.detail !== 0) {
            event.preventDefault();
            suppressClick.current = false;
            return;
          }
          suppressClick.current = false;
          if (open) setOpen(false);
          else void reveal();
        }}
      >
        <Bud size={docked ? 24 : 32} />
        {docked ? (
          <span className="hidden md:inline">Bud</span>
        ) : (
          <span className="flex flex-col items-start">
            <span>{open ? 'Minimize quick chat' : 'Bud quick chat'}</span>{' '}
            <span className="hidden text-xs font-normal text-muted-foreground sm:inline">Separate private chat</span>
          </span>
        )}
      </PopoverTrigger>
      {!docked && failureNotice}
    </aside>
  );
  return (
    <BudContext value={context}>
      <Popover
        open={open && !full}
        modal={narrow}
        onOpenChange={(next, details) => {
          if (details.reason === 'trigger-press') {
            details.cancel();
            return;
          }
          if (
            !next &&
            details.reason === 'outside-press' &&
            details.event.target instanceof Node &&
            launcher.current?.contains(details.event.target)
          ) {
            details.cancel();
            return;
          }
          setOpen(next);
        }}
      >
        {children}
        <div hidden ref={setParkingHost} />
        {docked ? headerActions && createPortal(launcherDock, headerActions) : launcherDock}
        <PopoverContent
          size="bud"
          keepMounted
          anchor={launcher}
          finalFocus={launcher}
          side={docked || position.corner.startsWith('top') ? 'bottom' : 'top'}
          align={docked || position.corner.endsWith('left') ? 'start' : 'end'}
          sideOffset={8}
        >
          <header className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-3">
            <div>
              <PopoverTitle>Bud quick chat</PopoverTitle>
              <PopoverDescription>Your separate private chat</PopoverDescription>
            </div>
            <div className="flex items-center gap-1">
              {data?.conversationId && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Open full chat"
                  title="Open full chat"
                  onClick={() =>
                    void navigate({
                      to: '/$workspaceSlug/chat/$chatId',
                      params: { workspaceSlug: workspace.slug, chatId: data.conversationId! },
                    })
                  }
                >
                  <MaximizeIcon />
                </Button>
              )}
              <PopoverClose aria-label="Minimize chat" title="Minimize chat">
                <MinusIcon />
              </PopoverClose>
            </div>
          </header>
          {failure && !data?.conversationId && (
            <div role="alert" className="px-4">
              <p>{failure}</p>
              <Button size="sm" variant="ghost" onClick={context.refresh}>
                Reload Bud
              </Button>
            </div>
          )}
          <div ref={setPanelHost} className="flex min-h-0 flex-1 flex-col" />
          {position.error && (
            <div role="alert" className="shrink-0 border-t p-3 text-sm">
              <p>{position.error}</p>
              <Button size="sm" variant="ghost" onClick={() => position.move(position.corner)}>
                Save position again
              </Button>
            </div>
          )}
        </PopoverContent>
      </Popover>
      {data?.conversationId &&
        createPortal(
          <Suspense fallback={<p role="status">Opening Bud...</p>}>
            <BudChat
              key={data.conversationId}
              workspaceId={workspace.id}
              chatId={data.conversationId}
              headerElement={full ? globalHeader : null}
              visible={full || open}
              compact={!full}
            />
          </Suspense>,
          container,
        )}
    </BudContext>
  );
}
