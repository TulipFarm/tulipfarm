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
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import { budStateSchema, type BudState } from '@tulipfarm/conversations/bud-contracts';
import { apiOrigin } from '@/lib/auth';
import { takeOnboardingToContinue } from '@/lib/onboarding';
import { jsonResponse, readJson, responseError } from '@/lib/http';
import { featureKey, freshness, useFeatureRead } from '@/lib/query';
import { useFeatureContext } from '@/lib/query/provider';
import { onWindowReturn } from '@/lib/window-return';
import { workspaceRoute } from '@/router';
import { BudContext, type BudCommand } from './bud-context';
import { BudRequestError, request } from './bud-api';
import { ChatHeaderContext } from './header-context';
import { sourcePickerIntegration } from './recommendation-keys';
import { useConversationChanges } from './queries';

const BudChat = lazy(() => import('./private-conversations').then(module => ({ default: module.BudConversation })));
const key = ['bud'] as const;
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

export function BudProvider({ children }: { children: ReactNode }) {
  const { workspace } = workspaceRoute.useRouteContext();
  const { runtime, scope, current } = useFeatureContext();
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useLocation({ select: location => location.pathname });
  const globalHeader = useContext(ChatHeaderContext);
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
  const [mainHost, setMainHost] = useState<HTMLDivElement | null>(null);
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
  const returnFromSetup = useCallback(() => {
    if (full) router.history.replace(`/${workspace.slug}`);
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
  const openChat = useCallback(async () => {
    const next = data?.conversationId ? data : await command({ kind: 'open' });
    if (!next?.conversationId) return;
    if (!data?.conversationId) void changes.created(next.conversationId);
    await navigate({
      to: '/$workspaceSlug/chat/$chatId',
      params: { workspaceSlug: workspace.slug, chatId: next.conversationId },
    });
  }, [data, command, changes, navigate, workspace.slug]);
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
    if (!data?.nudge || data.nudge.presented || full || busy || error) return;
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
  }, [data?.nudge, full, busy, error, command]);
  useLayoutEffect(() => {
    const host = full ? mainHost : parkingHost;
    if (host) host.appendChild(container);
    return () => {
      container.remove();
    };
  }, [full, mainHost, parkingHost, container]);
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
    else if (next.conversationId) {
      void changes.created(next.conversationId);
      void navigate({
        to: '/$workspaceSlug/chat/$chatId',
        params: { workspaceSlug: workspace.slug, chatId: next.conversationId },
      });
    }
    return true;
  }, [nudge, command, navigate, workspace.slug, changes]);
  const context = useMemo(
    () => ({
      state: data,
      loading: read.state.kind === 'loading',
      busy,
      error: failure,
      command,
      openChat,
      acceptNudge,
      refresh: () => {
        setError(null);
        void read.refresh();
      },
      returnFromSetup,
      mainHost: setMainHost,
    }),
    [data, read.state.kind, busy, failure, command, openChat, acceptNudge, read.refresh, returnFromSetup],
  );
  return (
    <BudContext value={context}>
      {children}
      <div hidden ref={setParkingHost} />
      {data?.conversationId &&
        createPortal(
          <Suspense fallback={<p role="status">Opening Bud...</p>}>
            <BudChat
              key={data.conversationId}
              workspaceId={workspace.id}
              chatId={data.conversationId}
              headerElement={full ? globalHeader : null}
              visible={full}
              compact={false}
            />
          </Suspense>,
          container,
        )}
    </BudContext>
  );
}
