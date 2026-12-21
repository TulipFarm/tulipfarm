import { useState } from 'react';
import { githubPostAsSchema, type GitHubPostAs } from '@tulipfarm/github/batch-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Label } from '@tulipfarm/sprout/label';
import { RadioGroup, RadioGroupItem } from '@tulipfarm/sprout/radio-group';
import { githubApi, githubError } from '@/lib/github';
import { useGitHubPostAs, useIntegrationChanges } from './queries';

export function GitHubPostAsSetting({ workspaceId, memberLogin }: { workspaceId: string; memberLogin: string | null }) {
  const { state } = useGitHubPostAs(workspaceId);
  const changes = useIntegrationChanges();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (state.kind === 'loading') {
    return (
      <section aria-labelledby="github-post-as-title" className="space-y-3">
        <div className="space-y-1">
          <h2 id="github-post-as-title" className="text-base font-semibold text-foreground">
            Default GitHub author
          </h2>
          <p className="text-sm text-muted-foreground">Loading GitHub author preference…</p>
        </div>
      </section>
    );
  }
  if (state.kind === 'unavailable') return null;
  if (state.kind === 'error') {
    return (
      <section aria-labelledby="github-post-as-title" className="space-y-3">
        <h2 id="github-post-as-title" className="text-base font-semibold text-foreground">
          Default GitHub author
        </h2>
        <Alert variant="destructive">
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      </section>
    );
  }
  if (!state.data.configured) return null;
  const current = state.data.postAs;
  const options: ReadonlyArray<{ value: GitHubPostAs; title: string; description: string }> = [
    {
      value: 'bot',
      title: 'TulipFarm bot',
      description:
        'Post GitHub comments, reviews, and changes as the TulipFarm bot where the app is installed. Falls back to your GitHub account on other repositories.',
    },
    {
      value: 'member',
      title: memberLogin ? `Your GitHub account (@${memberLogin})` : 'Your GitHub account',
      description: 'Post GitHub comments, reviews, and changes directly under your connected GitHub account.',
    },
    {
      value: 'ask',
      title: 'Ask every time',
      description: 'Choose between the TulipFarm bot and your GitHub account on each approval.',
    },
  ];
  const update = async (next: string) => {
    const parsed = githubPostAsSchema.safeParse(next);
    if (!parsed.success || parsed.data === current || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await githubApi.setPostAs(workspaceId, parsed.data);
      await changes.content('github-personal');
    } catch (error) {
      setFailure(githubError(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="github-post-as-title" className="space-y-3">
      <div className="space-y-1">
        <h2 id="github-post-as-title" className="text-base font-semibold text-foreground">
          Default GitHub author
        </h2>
        <p className="max-w-prose text-sm text-muted-foreground">
          Choose who posts approved GitHub comments, pull request reviews, and repository changes.
        </p>
      </div>
      {failure && (
        <Alert variant="destructive">
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}
      <RadioGroup
        aria-labelledby="github-post-as-title"
        value={current}
        disabled={busy}
        onValueChange={value => void update(value)}
      >
        <div className="space-y-2">
          {options.map(option => {
            const id = `github-post-as-${option.value}`;
            return (
              <div key={option.value} className="flex max-w-xl items-start gap-3 rounded-lg border p-3">
                <div className="pt-0.5">
                  <RadioGroupItem id={id} value={option.value} />
                </div>
                <div className="space-y-0.5">
                  <Label htmlFor={id}>{option.title}</Label>
                  <p className="text-xs text-muted-foreground">{option.description}</p>
                </div>
              </div>
            );
          })}
        </div>
      </RadioGroup>
    </section>
  );
}
