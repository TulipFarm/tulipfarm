import type { ReactNode } from 'react';
import { Link, useRouterState } from '@tanstack/react-router';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';

export function OnboardingShell({
  fresh = false,
  badge,
  children,
}: {
  fresh?: boolean;
  badge?: string | undefined;
  children: ReactNode;
}) {
  const destination = useRouterState({ select: state => state.location.href });
  return (
    <div className="workspace-viewport flex h-dvh flex-col overflow-y-auto bg-background text-foreground">
      <header className="flex flex-wrap items-center justify-between gap-2 px-4 py-5 sm:px-10 [@media(max-height:740px)]:py-2">
        <div className="flex items-center gap-3">
          <img src="/logo-ink.svg" alt="TulipFarm" className="h-7 dark:hidden" />
          <img src="/logo-white.svg" alt="TulipFarm" className="hidden h-7 dark:block" />
          {badge && <Badge variant="outline">{badge}</Badge>}
        </div>
        <nav aria-label="Onboarding navigation">
          {fresh ? (
            <Button
              variant="ghost"
              size="sm"
              nativeButton={false}
              render={<Link to="/login" search={{ redirect: '/' }} />}
            >
              Log in
            </Button>
          ) : (
            <>
              <Button variant="ghost" size="sm" nativeButton={false} render={<Link to="/" />}>
                Back to TulipFarm
              </Button>
              <Button
                variant="ghost"
                size="sm"
                nativeButton={false}
                render={<Link to="/logout" search={{ redirect: destination }} />}
              >
                Log out
              </Button>
            </>
          )}
        </nav>
      </header>
      {children}
    </div>
  );
}
