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
import { budStateSchema, defaultAssistantName, type BudState } from '@tulipfarm/conversations/bud-contracts';
import { apiOrigin } from '@/lib/auth';
import { takeOnboardingToContinue } from '@/lib/onboarding';
import { jsonResponse, readJson, responseError } from '@/lib/http';
import { featureKey, freshness, useFeatureRead } from '@/lib/query';
import { useFeatureContext } from '@/lib/query/provider';
import { onWindowReturn } from '@/lib/window-return';
import { workspaceRoute } from '@/router';
import { actorKeys } from '@/features/tables/actor-keys';
import {
  BudContext,
  rememberAssistantName,
  rememberedAssistantName,
  type BudCommand,
  type BudCommandOptions,
} from './bud-context';
import { BudRequestError, request } from './bud-api';
import { ChatHeaderContext } from './header-context';
import { sourcePickerIntegration } from './recommendation-keys';
import { useConversationChanges } from './queries';
import { useNameQuestion } from './use-name-question';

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
    load: async signal => {
      const state = await request(workspace.id, signal);
      return state.onboarding === 'active' && state.conversationId
        ? request(workspace.id, signal, { kind: 'sync' })
        : state;
    },
    staleTime: freshness.chat,
    pollWhile: data =>
      (data.onboarding === 'active' && !!data.conversationId) ||
      data.preferences.some(item => item.status === 'asking' || item.status === 'proposed'),
    interval: 15_000,
    maxChecks: 120,
  });
  const data = read.state.kind === 'ready' ? read.state.data : null;
  const membershipId = scope.kind === 'workspace' ? scope.membershipId : '';
  const remembered = useMemo(() => rememberedAssistantName(workspace.id, membershipId), [workspace.id, membershipId]);
  const name = data?.name ?? remembered ?? defaultAssistantName;
  const [mainHost, setMainHost] = useState<HTMLDivElement | null>(null);
  const [parkingHost, setParkingHost] = useState<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const failure =
    error ??
    (read.state.kind === 'error' || (read.state.kind === 'ready' && read.state.error)
      ? `${name} could not load. Reload ${name} to try again.`
      : null);
  const writing = useRef(false);
  const writes = useRef(0);
  const continuing = useRef(false);
  const mounted = useRef(true);
  const [container] = useState(() => {
    const element = document.createElement('div');
    element.dataset.budConversation = '';
    element.className = 'flex min-h-0 flex-1 flex-col';
    return element;
  });
  const full = !!data?.conversationId && pathname === `/${workspace.slug}/chat/${data.conversationId}`;
  const [openedChat, setOpenedChat] = useState<string | null>(null);
  if (full && openedChat !== data.conversationId) setOpenedChat(data.conversationId);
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
    continuing.current = true;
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
      .catch(() => {})
      .finally(() => {
        continuing.current = false;
      });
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
    async (input: BudCommand, { silent = false }: BudCommandOptions = {}) => {
      if (writing.current || !current()) return null;
      writing.current = true;
      writes.current += 1;
      setBusy(true);
      setError(null);
      try {
        const next = await request(workspace.id, new AbortController().signal, input);
        if (!mounted.current || !current()) return null;
        runtime.client.setQueryData(featureKey(scope, key), next);
        return next;
      } catch (cause) {
        if (mounted.current && current()) {
          if (!silent)
            setError(
              cause instanceof BudRequestError && cause.message === 'credits-exhausted'
                ? `${name} needs workspace credits to start a reply. Add credits, then try again.`
                : cause instanceof BudRequestError && cause.status === 409
                  ? `This changed before it could be saved. Reload ${name} and review the current value.`
                  : `${name} could not finish that action. Your input is still here. Try again.`,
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
    [workspace.id, current, runtime, scope, name],
  );
  const background = useCallback(
    async (input: BudCommand) => {
      if (writing.current || !current()) return null;
      const before = writes.current;
      const next = await request(workspace.id, AbortSignal.timeout(15_000), input).catch(() => null);
      if (!next || !mounted.current || !current()) return null;
      if (writes.current === before) runtime.client.setQueryData(featureKey(scope, key), next);
      else void runtime.applyChange(scope, { kind: 'change', keys: [key], background: true });
      return next;
    },
    [workspace.id, current, runtime, scope],
  );
  const [opening, setOpening] = useState(false);
  if (opening && full && data.naming === 'asked') setOpening(false);
  useNameQuestion({
    home: `/${workspace.slug}`,
    waiting: data?.naming === 'pending' || (opening && data?.naming === 'asked'),
    held: () => continuing.current || writing.current,
    ask: async (prompt, free) => {
      let asked = data?.naming === 'asked' ? data.conversationId : null;
      if (!asked) {
        setOpening(true);
        const next = await background({ kind: 'ask-name' });
        if (!next?.conversationId) return;
        void changes.created(next.conversationId);
        if (next.naming !== 'asked' || !free()) return;
        asked = next.conversationId;
      }
      setOpening(false);
      await navigate({
        to: '/$workspaceSlug/chat/$chatId',
        params: { workspaceSlug: workspace.slug, chatId: asked },
        state: prompt ? { firstChat: { prompt } } : {},
        ignoreBlocker: true,
      });
    },
  });
  const savedName = data?.name;
  const chatId = data?.conversationId;
  const shownName = useRef(savedName);
  useEffect(() => {
    if (!savedName) return;
    rememberAssistantName(workspace.id, membershipId, savedName);
    const previous = shownName.current;
    shownName.current = savedName;
    if (!previous || previous === savedName) return;
    void runtime.applyChange(scope, {
      kind: 'change',
      keys: [actorKeys.directory(workspace.id)],
      background: true,
    });
    if (chatId) void changes.interaction(chatId);
  }, [savedName, chatId, workspace.id, membershipId, runtime, scope, changes]);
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
      name,
      loading: read.state.kind === 'loading',
      busy,
      error: failure,
      command,
      background,
      openChat,
      acceptNudge,
      refresh: () => {
        setError(null);
        void read.refresh();
      },
      returnFromSetup,
      mainHost: setMainHost,
    }),
    [
      data,
      name,
      read.state.kind,
      busy,
      failure,
      command,
      background,
      openChat,
      acceptNudge,
      read.refresh,
      returnFromSetup,
    ],
  );
  return (
    <BudContext value={context}>
      {children}
      <div hidden ref={setParkingHost} />
      {data?.conversationId &&
        openedChat === data.conversationId &&
        createPortal(
          <Suspense fallback={<p role="status">Opening {name}...</p>}>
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
