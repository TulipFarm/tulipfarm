import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserInput } from '@tulipfarm/browser/contracts';
import { browserViewport } from '@tulipfarm/browser/contracts';
import {
  enqueueInput,
  inputBatch,
  inputModifiers,
  isPlainPrintableKey,
  shortcutModifiers,
  viewportPoint,
} from './screen-input';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { CanvasSection } from '@tulipfarm/sprout/canvas';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import {
  browserApi,
  browserClipboardSchema,
  browserErrorMessage,
  browserFrameSchema,
  browserSessionStateSchema,
  type BrowserSessionState,
  type BrowserTarget,
} from './api';
import { loadedLoginPrompt, SaveLoginDialog, SignInPicker } from './login-picker';
import { siteOfPage } from './logins';

const startingMs = 60_000;
const maxRefusals = 5;
const textCoalesceMs = 35;
const copiedNoticeMs = 4_000;

type ClipboardNotice = { kind: 'copied' } | { kind: 'pending'; text: string };

type Live =
  | { kind: 'connecting' }
  | { kind: 'closed' }
  | { kind: 'error'; message: string }
  | { kind: 'open'; state: BrowserSessionState };

const buttons = ['left', 'middle', 'right'] as const;

export function LiveBrowserCanvas({
  workspaceId,
  target,
  onPrompt,
}: {
  workspaceId: string;
  target: BrowserTarget;
  onPrompt?: (prompt: string) => void;
}) {
  const kind = target.kind;
  const ownerId = target.kind === 'chat' ? target.chatId : target.taskId;
  const api = useMemo(
    () =>
      browserApi(workspaceId, kind === 'chat' ? { kind: 'chat', chatId: ownerId } : { kind: 'run', taskId: ownerId }),
    [workspaceId, kind, ownerId],
  );
  const chatId = target.kind === 'chat' ? target.chatId : null;
  const [live, setLive] = useState<Live>({ kind: 'connecting' });
  const [frame, setFrame] = useState<{ data: string; width: number; height: number } | null>(null);
  const [error, setError] = useState('');
  const [clipboard, setClipboard] = useState<ClipboardNotice | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const signingIn = useRef<string | null>(null);
  const opening = useRef({ since: 0, seen: false, refused: 0 });

  useEffect(() => {
    if (clipboard?.kind !== 'copied') return;
    const timer = setTimeout(() => setClipboard(null), copiedNoticeMs);
    return () => clearTimeout(timer);
  }, [clipboard]);

  useEffect(() => {
    opening.current = { since: Date.now(), seen: false, refused: 0 };
  }, [api]);

  useEffect(() => {
    setLive({ kind: 'connecting' });
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const source = new EventSource(api.liveUrl, { withCredentials: true });
    source.addEventListener('state', event => {
      const parsed = browserSessionStateSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
      if (!parsed.success) return;
      opening.current.seen = true;
      opening.current.refused = 0;
      setLive({ kind: 'open', state: parsed.data });
    });
    source.addEventListener('frame', event => {
      const parsed = browserFrameSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
      if (parsed.success) setFrame(parsed.data);
    });
    source.addEventListener('clipboard', event => {
      const parsed = browserClipboardSchema.safeParse(JSON.parse((event as MessageEvent<string>).data));
      if (!parsed.success) return;
      const text = parsed.data.text;
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(
          () => setClipboard({ kind: 'copied' }),
          () => setClipboard({ kind: 'pending', text }),
        );
      } else {
        setClipboard({ kind: 'pending', text });
      }
    });
    source.addEventListener('error', () => {
      api.state(controller.signal).then(
        state => {
          if (state) {
            if (source.readyState !== EventSource.CLOSED) return;
            const refused = ++opening.current.refused;
            if (refused > maxRefusals) setLive({ kind: 'error', message: browserErrorMessage(null) });
            else retry = setTimeout(() => setAttempt(value => value + 1), 1_000 * 2 ** (refused - 1));
            return;
          }
          source.close();
          if (!opening.current.seen && Date.now() - opening.current.since < startingMs) {
            retry = setTimeout(() => setAttempt(value => value + 1), 2_000);
            return;
          }
          setLive({ kind: 'closed' });
        },
        failure => {
          if (controller.signal.aborted) return;
          source.close();
          setLive({ kind: 'error', message: browserErrorMessage(failure) });
        },
      );
    });
    return () => {
      controller.abort();
      clearTimeout(retry);
      source.close();
    };
  }, [api, attempt]);

  const state = live.kind === 'open' ? live.state : null;
  const signIn = state?.signIn ?? null;
  useEffect(() => {
    if (signIn || !chatId) return;
    const site = signingIn.current;
    signingIn.current = null;
    if (site && !state?.logins.some(login => login.site === site)) setSaving(site);
  }, [signIn, chatId, state?.logins]);

  const pending = useRef<{
    api: typeof api;
    inputs: BrowserInput[];
    sending: boolean;
    timer: ReturnType<typeof setTimeout> | undefined;
  }>({
    api,
    inputs: [],
    sending: false,
    timer: undefined,
  });
  useEffect(
    () => () => {
      clearTimeout(pending.current.timer);
      pending.current.timer = undefined;
    },
    [],
  );
  const drain = useCallback((current: typeof pending.current) => {
    clearTimeout(current.timer);
    current.timer = undefined;
    if (current.sending || !current.inputs.length) return;
    current.sending = true;
    void (async () => {
      while (current.inputs.length) {
        const batch = current.inputs.splice(0, inputBatch(current.inputs));
        try {
          await current.api.input(batch);
          setError('');
        } catch (failure) {
          setError(browserErrorMessage(failure));
        }
      }
      current.sending = false;
    })();
  }, []);
  const send = useCallback(
    (input: BrowserInput) => {
      if (signIn) signingIn.current = signIn;
      const queue = pending.current;
      if (queue.api !== api) {
        clearTimeout(queue.timer);
        pending.current = { api, inputs: [], sending: false, timer: undefined };
      }
      const current = pending.current;
      enqueueInput(current.inputs, input);
      if (current.sending) return;
      if (input.type === 'text') {
        if (!current.timer) current.timer = setTimeout(() => drain(current), textCoalesceMs);
        return;
      }
      drain(current);
    },
    [api, drain, signIn],
  );

  const screen = useRef<HTMLDivElement>(null);
  const size = frame ?? browserViewport;
  useEffect(() => {
    const element = screen.current;
    if (!element) return;
    let pending: { x: number; y: number; deltaX: number; deltaY: number } | null = null;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = viewportPoint(element.getBoundingClientRect(), event.clientX, event.clientY, size);
      const first = !pending;
      pending = {
        ...point,
        deltaX: (pending?.deltaX ?? 0) + event.deltaX,
        deltaY: (pending?.deltaY ?? 0) + event.deltaY,
      };
      if (!first) return;
      setTimeout(() => {
        const clamp = (value: number) => Math.max(-5000, Math.min(5000, value));
        if (pending) send({ type: 'wheel', ...pending, deltaX: clamp(pending.deltaX), deltaY: clamp(pending.deltaY) });
        pending = null;
      }, 80);
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [send, size]);

  const pointer = (event: React.PointerEvent<HTMLDivElement>, type: 'mousePressed' | 'mouseReleased') => {
    event.preventDefault();
    const point = viewportPoint(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY, size);
    if (type === 'mousePressed') event.currentTarget.focus({ preventScroll: true });
    send({
      type: 'mouse',
      event: type,
      ...point,
      button: buttons[event.button] ?? 'left',
      clickCount: Math.min(Math.max(event.detail, 1), 3),
      modifiers: inputModifiers(event),
    });
  };
  const key = (event: React.KeyboardEvent<HTMLDivElement>, type: 'keyDown' | 'keyUp') => {
    if (event.key.length > 64) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'v') return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      if (type === 'keyDown') send({ type: 'copy' });
      return;
    }
    if (isPlainPrintableKey(event)) {
      event.preventDefault();
      if (type === 'keyDown') send({ type: 'text', text: event.key });
      return;
    }
    event.preventDefault();
    send({
      type: 'key',
      event: type,
      key: event.key,
      code: event.code.slice(0, 64),
      modifiers: shortcutModifiers(event),
    });
  };

  if (live.kind === 'connecting')
    return (
      <CanvasSection title="Browser" meta="Connecting…">
        <Skeleton shape="panel" />
      </CanvasSection>
    );
  if (live.kind === 'closed')
    return (
      <CanvasSection title="Browser">
        <StatePanel
          kind="unavailable"
          heading="h3"
          title={chatId ? 'The browser has closed' : 'The browser isn’t open'}
          description={
            chatId
              ? 'It closes after 10 minutes without use. Ask the agent to open it again.'
              : 'It opens when the agent first uses it and closes when the run ends.'
          }
        />
      </CanvasSection>
    );
  if (live.kind === 'error')
    return (
      <CanvasSection title="Browser">
        <StatePanel kind="error" heading="h3" title="Couldn’t show the browser" description={live.message}>
          <Button
            variant="outline"
            onClick={() => {
              opening.current = { since: Date.now(), seen: false, refused: 0 };
              setAttempt(value => value + 1);
            }}
          >
            Try again
          </Button>
        </StatePanel>
      </CanvasSection>
    );

  const page = live.state;
  return (
    <CanvasSection
      title={page.title || 'Browser'}
      meta={page.url}
      actions={
        chatId &&
        siteOfPage(page.url) && (
          <Button variant="outline" size="sm" onClick={() => setSaving(siteOfPage(page.url))}>
            Save &amp; share login
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-3">
        {chatId && saving !== null && (
          <SaveLoginDialog workspaceId={workspaceId} chatId={chatId} site={saving} close={() => setSaving(null)} />
        )}
        {chatId && page.signIn && page.needsPerson && (
          <SignInPicker
            workspaceId={workspaceId}
            chatId={chatId}
            site={page.signIn}
            reason={page.needsPerson}
            onLoaded={next => {
              setLive({ kind: 'open', state: next });
              onPrompt?.(loadedLoginPrompt(page.signIn ?? ''));
            }}
          />
        )}
        {page.needsPerson && !(chatId && page.signIn) && (
          <Alert>
            <AlertTitle>The agent needs you</AlertTitle>
            <AlertDescription>
              {page.needsPerson}{' '}
              {chatId
                ? 'Do it in the browser below, then tell the agent in chat.'
                : 'Do it in the browser below, then reply to the run.'}
            </AlertDescription>
          </Alert>
        )}
        {clipboard?.kind === 'copied' && (
          <p role="status" className="text-xs text-muted-foreground">
            Copied from browser to your clipboard.
          </p>
        )}
        {clipboard?.kind === 'pending' && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-xs text-foreground">
            <span>Copied inside the browser. Click to copy it to your clipboard.</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const text = clipboard.text;
                void navigator.clipboard?.writeText(text).then(
                  () => setClipboard({ kind: 'copied' }),
                  () => setError('Couldn’t write to your clipboard. Check browser clipboard permissions.'),
                );
              }}
            >
              Copy to clipboard
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <div
          ref={screen}
          role="application"
          aria-label="Browser screen. Click and type to use the page."
          aria-roledescription="remote browser"
          tabIndex={0}
          onPointerDown={event => pointer(event, 'mousePressed')}
          onPointerUp={event => pointer(event, 'mouseReleased')}
          onContextMenu={event => event.preventDefault()}
          onKeyDown={event => key(event, 'keyDown')}
          onKeyUp={event => key(event, 'keyUp')}
          onPaste={event => {
            event.preventDefault();
            const text = event.clipboardData.getData('text/plain').slice(0, 2000);
            if (text) send({ type: 'text', text });
          }}
          className="overflow-hidden rounded-md border border-border bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {frame ? (
            <img
              src={`data:image/jpeg;base64,${frame.data}`}
              alt={`Live view of ${page.title || page.url}`}
              draggable={false}
              className="block h-auto w-full cursor-pointer select-none"
            />
          ) : (
            <Skeleton shape="panel" />
          )}
        </div>
      </div>
    </CanvasSection>
  );
}

export const liveBrowserCanvasId = (chatId: string) => `live-browser:${chatId}`;
export const isBrowserTool = (tool: string) => tool.startsWith('browser.');
