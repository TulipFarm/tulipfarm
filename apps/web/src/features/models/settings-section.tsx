import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { TableRequestError } from '@/features/tables/request-state';

export type ModelSettingsLoad<Data> =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: Data };

export type ModelSettingsSave<Command> =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'saved' }
  | { kind: 'conflict' }
  | { kind: 'rejected'; message: string }
  | { kind: 'uncertain'; command: Command };

export function useWorkspaceModelSettings<Data, Draft, Command>({
  api,
  accessVersion,
  draftOf,
  mergeRefreshed,
  conflictCode,
  loadFallbackMessage,
  onSaved,
  onReload,
}: {
  api: {
    read: (signal: AbortSignal) => Promise<Data>;
    save: (command: Command, signal: AbortSignal) => Promise<Data>;
  };
  accessVersion: number;
  draftOf: (data: Data) => Draft;
  mergeRefreshed: (current: Data, refreshed: Data) => Data;
  conflictCode: string;
  loadFallbackMessage: string;
  onSaved?: () => void;
  onReload?: () => void;
}) {
  const [load, setLoad] = useState<ModelSettingsLoad<Data>>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [save, setSave] = useState<ModelSettingsSave<Command>>({ kind: 'idle' });
  const [refreshing, setRefreshing] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const dirty = load.kind === 'ready' && draft !== null && JSON.stringify(draft) !== JSON.stringify(draftOf(load.data));
  const busy = save.kind === 'sending';

  const receive = useEffectEvent((data: Data) => {
    if (load.kind === 'ready' && (dirty || save.kind === 'uncertain' || save.kind === 'conflict')) {
      setLoad({ kind: 'ready', data: mergeRefreshed(load.data, data) });
    } else {
      setLoad({ kind: 'ready', data });
      setDraft(draftOf(data));
    }
    setRefreshing(false);
    setReadError(null);
  });

  const failed = useEffectEvent((error: unknown) => {
    const message = error instanceof TableRequestError ? error.message : loadFallbackMessage;
    if (load.kind === 'ready' && !(error instanceof TableRequestError && [401, 403, 404].includes(error.status)))
      setReadError(message);
    else setLoad({ kind: 'error', message });
    setRefreshing(false);
  });

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    setRefreshing(true);
    api.read(controller.signal).then(
      data => {
        if (!controller.signal.aborted) receive(data);
      },
      error => {
        if (!controller.signal.aborted) failed(error);
      },
    );
    return () => controller.abort();
  }, [api, attempt, accessVersion, busy]);

  useEffect(() => () => active.current?.abort(), []);

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const reload = useCallback(() => {
    setSave({ kind: 'idle' });
    onReload?.();
    setLoad({ kind: 'loading' });
    setDraft(null);
    setAttempt(value => value + 1);
  }, [onReload]);

  const update = (patch: Partial<Draft>) => {
    if (!draft) return;
    setDraft({ ...draft, ...patch });
    if (save.kind === 'saved' || save.kind === 'rejected') setSave({ kind: 'idle' });
  };

  const reset = (data: Data) => {
    setDraft(draftOf(data));
    setSave({ kind: 'idle' });
  };

  async function send(command: Command) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setSave({ kind: 'sending' });
    try {
      const receipt = await api.save(command, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      if (controller.signal.aborted) return;
      setLoad({ kind: 'ready', data: receipt });
      setDraft(draftOf(receipt));
      onSaved?.();
      setSave({ kind: 'saved' });
    } catch (error) {
      if (controller.signal.aborted && active.current !== controller) return;
      if (error instanceof TableRequestError && error.code === conflictCode) setSave({ kind: 'conflict' });
      else if (
        error instanceof TableRequestError &&
        error.status >= 400 &&
        error.status < 500 &&
        ![408, 429].includes(error.status)
      )
        setSave({ kind: 'rejected', message: error.message });
      else setSave({ kind: 'uncertain', command });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return {
    load,
    draft,
    save,
    refreshing,
    readError,
    dirty,
    busy,
    retry,
    reload,
    update,
    reset,
    send,
  };
}

export function ModelSettingsLoadState({
  sectionLabel,
  settingsName,
  load,
  refreshing,
  onRetry,
}: {
  sectionLabel: string;
  settingsName: string;
  load: { kind: 'loading' } | { kind: 'error'; message: string };
  refreshing: boolean;
  onRetry: () => void;
}) {
  if (load.kind === 'loading')
    return (
      <section aria-label={sectionLabel}>
        <p role="status" className="text-sm text-muted-foreground">
          Loading {settingsName}…
        </p>
      </section>
    );
  return (
    <section aria-label={sectionLabel} className="space-y-3">
      <Alert variant="destructive">
        <AlertDescription>{load.message}</AlertDescription>
      </Alert>
      <Button variant="outline" disabled={refreshing} onClick={onRetry}>
        Retry {settingsName}
      </Button>
    </section>
  );
}

export function ModelSettingsRefreshFeedback({
  settingsName,
  refreshing,
  readError,
  dirty,
  onRetry,
}: {
  settingsName: string;
  refreshing: boolean;
  readError: string | null;
  dirty: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      {refreshing && (
        <p role="status" className="text-sm text-muted-foreground">
          Refreshing {settingsName}…
        </p>
      )}
      {readError && (
        <div className="space-y-3">
          <Alert variant="destructive">
            <AlertDescription>
              {readError}
              {dirty && ' Your unsaved choices are retained.'}
            </AlertDescription>
          </Alert>
          <Button variant="outline" disabled={refreshing} onClick={onRetry}>
            Retry {settingsName}
          </Button>
        </div>
      )}
    </>
  );
}

export function modelSettingsSubmitState({
  settingsName,
  busy,
  writable,
  refreshing,
  readError,
  conflict,
}: {
  settingsName: string;
  busy: boolean;
  writable: boolean;
  refreshing: boolean;
  readError: string | null;
  conflict: boolean;
}) {
  if (busy) return { kind: 'busy' as const };
  if (!writable)
    return { kind: 'blocked' as const, reason: 'Reload the Models page to check your current access first.' };
  if (refreshing) return { kind: 'blocked' as const, reason: `Wait for ${settingsName} to finish refreshing.` };
  if (readError) return { kind: 'blocked' as const, reason: `Retry ${settingsName} before saving.` };
  if (conflict) return { kind: 'blocked' as const, reason: 'Reload the latest settings first.' };
  return { kind: 'ready' as const };
}

export function ModelSettingsSaveFeedback<Command>({
  save,
  savedMessage,
  settingsName,
  onReload,
}: {
  save: ModelSettingsSave<Command>;
  savedMessage: string;
  settingsName: string;
  onReload: () => void;
}) {
  return (
    <>
      {save.kind === 'saved' && (
        <p role="status" className="text-sm">
          {savedMessage}
        </p>
      )}
      {save.kind === 'rejected' && (
        <Alert variant="destructive">
          <AlertDescription>{save.message}</AlertDescription>
        </Alert>
      )}
      {save.kind === 'uncertain' && (
        <Alert>
          <AlertDescription>We could not confirm this save. Saving again sends the same change once.</AlertDescription>
        </Alert>
      )}
      {save.kind === 'conflict' && (
        <div className="space-y-2">
          <Alert variant="destructive">
            <AlertDescription>
              Another admin changed {settingsName}. Reload the latest settings, then save again. Reloading discards your
              changes here.
            </AlertDescription>
          </Alert>
          <Button variant="outline" onClick={onReload}>
            Reload latest settings
          </Button>
        </div>
      )}
    </>
  );
}
