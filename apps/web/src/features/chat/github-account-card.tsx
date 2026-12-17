import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { githubApi } from '@/lib/github';
import { useGitHubAccounts, useGitHubSelection, useIntegrationChanges } from '@/features/integrations/queries';
import { useFeatureContext } from '@/lib/query/provider';

function CompactGitHubRow({
  children,
  actionLabel,
  onAction,
}: {
  children: ReactNode;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div
      aria-label="GitHub account"
      className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs text-muted-foreground"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <BrandIcon brand="github" size="inline" />
        <span className="truncate">{children}</span>
      </span>
      <Button size="sm" variant="ghost" onClick={onAction}>
        {actionLabel}
      </Button>
    </div>
  );
}

export function GitHubAccountCard({
  workspaceId,
  chatId,
  slug,
  disabled,
  picked,
  task = false,
  taskWorking = false,
}: {
  workspaceId: string;
  chatId: string;
  slug: string;
  disabled: boolean;
  picked: (login: string) => void;
  task?: boolean;
  taskWorking?: boolean;
}) {
  const accountsRead = useGitHubAccounts(workspaceId);
  const selectionRead = useGitHubSelection(workspaceId, chatId, task, true, 0);
  const changes = useIntegrationChanges();
  const { runtime, scope, current } = useFeatureContext();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const load = () => Promise.all([accountsRead.refresh(), selectionRead.refresh()]);
  const accountsState = accountsRead.state;
  const selectionState = selectionRead.state;
  const stale =
    (accountsState.kind === 'ready' && !!accountsState.error) ||
    (selectionState.kind === 'ready' && !!selectionState.error);
  async function select(accountId: string, login: string) {
    if (busy.current || accountsState.kind !== 'ready' || selectionState.kind !== 'ready' || stale || disabled) return;
    const admitted = runtime.fence(scope, current);
    busy.current = true;
    setSaving(true);
    setError(null);
    try {
      await (task ? githubApi.selectTask : githubApi.select)(
        workspaceId,
        chatId,
        accountId,
        selectionState.data.version,
      );
      const notify = mounted.current && admitted();
      await changes.selection(chatId, task);
      if (notify && admitted()) picked(login);
    } catch {
      if (mounted.current && admitted()) {
        setError(
          task
            ? 'The account selection is unconfirmed. Pause task work and check accounts before trying again.'
            : 'The account could not be confirmed. Finish or cancel any pending reply, then try again.',
        );
        await load();
      }
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  if (accountsState.kind === 'unavailable' || selectionState.kind === 'unavailable') {
    if (task) {
      return (
        <CompactGitHubRow actionLabel="Retry" onAction={() => void load()}>
          GitHub accounts unavailable
        </CompactGitHubRow>
      );
    }
    return (
      <StatePanel
        kind="unavailable"
        title="GitHub account access unavailable"
        description="Your session or account access changed."
      >
        <Button variant="outline" onClick={() => void load()}>
          Retry loading accounts
        </Button>
      </StatePanel>
    );
  }
  if (accountsState.kind === 'error' || selectionState.kind === 'error') {
    if (task) {
      return (
        <CompactGitHubRow actionLabel="Retry" onAction={() => void load()}>
          Could not load GitHub accounts
        </CompactGitHubRow>
      );
    }
    return (
      <StatePanel kind="error" title="Could not load GitHub accounts" description="The account list is unknown.">
        <Button variant="outline" onClick={() => void load()}>
          Retry loading accounts
        </Button>
      </StatePanel>
    );
  }
  if (accountsState.kind !== 'ready' || selectionState.kind !== 'ready')
    return (
      <div role="status" aria-label="Loading GitHub accounts">
        <Skeleton />
        <span className="sr-only">Loading GitHub accounts…</span>
      </div>
    );
  const accounts = accountsState.data;
  const selection = selectionState.data;
  const usable = accounts.accounts.filter(account => account.state === 'active' && account.identity);
  const hidden = accounts.accounts.length - usable.length;
  if (task && !stale && !accounts.accounts.length && !selection.accountId) return null;
  const selectedAccount = usable.find(
    account => account.id === selection.accountId && account.generation === selection.generation,
  );
  if (task && selectedAccount && disabled && !expanded && !stale && !error && !saving) {
    return (
      <CompactGitHubRow actionLabel="Change" onAction={() => setExpanded(true)}>
        GitHub: <strong className="font-medium text-foreground">{selectedAccount.identity?.login}</strong>
      </CompactGitHubRow>
    );
  }
  return (
    <section aria-label="Choose a GitHub account" className="space-y-3 rounded-xl border p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">Choose a GitHub account</h3>
          <p className="text-sm text-muted-foreground">
            {task
              ? 'Delegate this personal account only to this task. Select an account while the task is paused or asking for your answer.'
              : 'TulipFarm uses this account for GitHub in this chat. Changing to another account starts fresh context.'}
          </p>
        </div>
        {task && selectedAccount && (
          <Button size="sm" variant="ghost" onClick={() => setExpanded(false)}>
            Done
          </Button>
        )}
      </div>
      {stale && (
        <div className="space-y-2">
          <p role="alert">GitHub accounts could not be refreshed.</p>
          <Button variant="outline" onClick={() => void load()}>
            Check accounts again
          </Button>
        </div>
      )}
      {!accounts.configured ? (
        <p className="text-sm">Personal GitHub is not configured on this server.</p>
      ) : usable.length === 0 ? (
        <p className="text-sm">
          {hidden
            ? 'No connected GitHub account is ready. Reconnect or connect an account in Integrations.'
            : 'No personal GitHub accounts connected.'}
        </p>
      ) : (
        <ul className="flex flex-wrap gap-2" aria-label="GitHub accounts">
          {usable.map(account => (
            <li key={account.id}>
              <Button
                variant={account.id === selection.accountId ? 'secondary' : 'outline'}
                disabled={
                  saving ||
                  disabled ||
                  stale ||
                  (account.id === selection.accountId && account.generation === selection.generation)
                }
                aria-pressed={account.id === selection.accountId}
                onClick={() => {
                  if (account.identity) void select(account.id, account.identity.login);
                }}
              >
                {account.identity?.login}
                {account.id === selection.accountId && account.generation === selection.generation ? ' · Selected' : ''}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {accounts.configured && usable.length > 0 && hidden > 0 && (
        <p className="text-sm text-muted-foreground">
          {hidden === 1 ? '1 account needs attention' : `${hidden} accounts need attention`} in Integrations.
        </p>
      )}
      {disabled && (!task || taskWorking) && (
        <p role="status" className="text-sm text-muted-foreground">
          {task
            ? 'Account selection is locked while task work is active.'
            : 'Finish or cancel the pending reply before choosing an account.'}
        </p>
      )}
      {saving && (
        <p role="status" className="text-sm text-muted-foreground">
          Saving GitHub account…
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button
        variant="link"
        nativeButton={false}
        render={
          <Link
            to="/$workspaceSlug/integrations"
            params={{ workspaceSlug: slug }}
            search={task ? {} : { returnChat: chatId }}
            hash="github-accounts"
            target="_blank"
            rel="noopener noreferrer"
          />
        }
      >
        Manage GitHub integrations
      </Button>
    </section>
  );
}
