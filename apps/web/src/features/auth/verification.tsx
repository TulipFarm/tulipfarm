import { AlertCircleIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { TurnstileChallenge } from '@/components/turnstile-challenge';
import { useEffect } from 'react';
import { useAuthOptions } from './public-query';

export const noChallenge = '';

export function AuthVerification({
  onToken,
  action = 'sign_in',
  footerHint = false,
}: {
  onToken: (token: string | null) => void;
  action?: 'sign_in' | 'create_workspace' | 'public_guide';
  footerHint?: boolean | undefined;
}) {
  const options = useAuthOptions();
  const unchallenged = options.data?.turnstileSiteKey === null;
  useEffect(() => {
    if (unchallenged) onToken(noChallenge);
  }, [unchallenged, onToken]);
  if (unchallenged) return null;
  if (options.data?.turnstileSiteKey)
    return (
      <TurnstileChallenge
        siteKey={options.data.turnstileSiteKey}
        onToken={onToken}
        action={action}
        footerHint={footerHint}
      />
    );
  if (options.isPending || options.isFetching)
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        Loading verification…
      </p>
    );
  return (
    <Alert variant="destructive">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <AlertCircleIcon className="size-4 shrink-0" aria-hidden="true" />
          <AlertDescription>Could not load verification. Please try again.</AlertDescription>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void options.refetch()}>
          Retry verification
        </Button>
      </div>
    </Alert>
  );
}
