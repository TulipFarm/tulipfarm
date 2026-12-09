import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CloseIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { NoticeBanner } from '@tulipfarm/sprout/notice-banner';
import { buildInfo } from '@/build-info';
import { createAppUpdateMonitor, reloadWithFreshShell } from '@/lib/app-update';
import { useViewportInset } from '@/lib/viewport-inset';

const insetProperty = '--app-update-inset';
const appUpdateMonitor = createAppUpdateMonitor({ currentBuild: buildInfo });

export function AppUpdateBanner() {
  const state = useSyncExternalStore(appUpdateMonitor.subscribe, appUpdateMonitor.getSnapshot);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => appUpdateMonitor.start(), []);

  const versionKey = state.nextBuild ? `${state.nextBuild.version}:${state.nextBuild.commit}` : 'update';
  const visible = state.available && dismissedVersion !== versionKey;
  useViewportInset(panel, insetProperty, { enabled: visible });

  if (!visible) return null;

  return (
    <div ref={panel} className="fixed inset-x-0 top-0 z-50 bg-background">
      <NoticeBanner
        aria-label="Application update"
        compact="sm"
        actions={
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              disabled={reloading}
              aria-busy={reloading}
              onClick={() => {
                setReloading(true);
                void reloadWithFreshShell();
              }}
            >
              {reloading ? 'Refreshing…' : 'Refresh'}
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Dismiss update notice"
              onClick={() => setDismissedVersion(versionKey)}
            >
              <CloseIcon size="sm" aria-hidden="true" />
            </Button>
          </div>
        }
      >
        <p role="status">
          <span className="font-medium">Update available.</span> Refresh to get the latest version of TulipFarm.
        </p>
      </NoticeBanner>
    </div>
  );
}
