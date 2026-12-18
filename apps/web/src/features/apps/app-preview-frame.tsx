import { useCallback, useEffect, useId, useState } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { WindowIcon } from '@tulipfarm/icons';
import { appApi } from './api';

type FrameState =
  | { kind: 'loading' }
  | { kind: 'ready'; entryUrl: string; ticket: string; origin: string }
  | { kind: 'blocked' }
  | { kind: 'error'; message: string };

export function AppPreviewFrame({
  workspaceId,
  appId,
  title,
  mode = 'draft',
  reloadKey = 0,
}: {
  workspaceId: string;
  appId: string;
  title: string;
  mode?: 'draft' | 'live';
  reloadKey?: number;
}) {
  const frameName = `tf-app-frame-${useId()}`;
  const [state, setState] = useState<FrameState>({ kind: 'loading' });
  const [nonce, setNonce] = useState(0);

  const mint = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const issued = await appApi(workspaceId).previewTicket(appId, mode);
      const origin = new URL(issued.entryUrl).origin;
      setState({ kind: 'ready', entryUrl: issued.entryUrl, ticket: issued.ticket, origin });
    } catch (error) {
      setState({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Could not open this app.',
      });
    }
  }, [workspaceId, appId, mode]);

  useEffect(() => {
    void mint();
  }, [mint, reloadKey, nonce]);

  useEffect(() => {
    if (state.kind !== 'ready') return;
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = state.entryUrl;
    form.target = frameName;
    form.style.display = 'none';
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'ticket';
    input.value = state.ticket;
    form.appendChild(input);
    document.body.appendChild(form);
    form.submit();
    form.remove();
  }, [state, frameName]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (state.kind !== 'ready' || event.origin !== state.origin) return;
      const payload = event.data as { type?: string } | null;
      // oxlint-disable-next-line tulipfarm/product-copy -- Gateway postMessage event name.
      if (payload?.type === 'preview-expired') {
        setNonce(n => n + 1);
        // oxlint-disable-next-line tulipfarm/product-copy -- Gateway postMessage event name.
      } else if (payload?.type === 'preview-blocked') {
        setState({ kind: 'blocked' });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [state]);

  if (state.kind === 'loading') {
    return (
      <div role="status" aria-label="Loading app" className="flex h-full flex-col gap-3 p-4">
        <Skeleton />
        <Skeleton />
      </div>
    );
  }

  if (state.kind === 'blocked') {
    return (
      <div className="p-4">
        <StatePanel
          kind="error"
          heading="h3"
          icon={WindowIcon}
          title="App session cookie was blocked"
          description="Allow partitioned cookies for this site and try again."
        >
          <Button variant="outline" onClick={() => setNonce(n => n + 1)}>
            Try again
          </Button>
        </StatePanel>
      </div>
    );
  }

  if (state.kind === 'error') {
    return (
      <div className="p-4">
        <StatePanel kind="error" heading="h3" title="Could not load app" description={state.message}>
          <Button variant="outline" onClick={() => setNonce(n => n + 1)}>
            Try again
          </Button>
        </StatePanel>
      </div>
    );
  }

  return (
    <div className="relative flex h-full w-full flex-col">
      <iframe
        name={frameName}
        title={title}
        className="h-full w-full flex-1 border-0 bg-background"
        sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-downloads"
      />
    </div>
  );
}
