if (import.meta.env.DEV) {
  await Promise.all([
    import('./features/chat/approval-mock-api'),
    import('./features/soul-explorer/mock-api'),
    import('./features/settings/memory-mock-api'),
    import('./features/chat/canvas-mock-api'),
    import('./features/chat/bud-mock-api'),
    import('./features/workflows/workflow-mock-api'),
    import('./features/governance/invite-members-mock-api'),
    import('./features/navigation/sidebar-mock-api'),
    import('./features/agents/builder-mock-api'),
    import('./features/integrations/github-mock-api'),
    import('./features/models/plan-accounts-mock-api'),
    import('./features/integrations/default-knowledge-mock-api'),
    import('./features/integrations/slack-channel-settings-mock-api'),
    import('./features/chat/github-investigation-mock-api'),
  ]);
}
import { createRoot } from 'react-dom/client';
import './index.css';
import { RouterProvider } from '@tanstack/react-router';
import { router, workspaceHomeRoute } from './router';
import { takeEarlyComposer } from './lib/early-composer';
import { takeEarlySignIn } from './lib/early-sign-in';
import { applyAppearance, readAppearance } from './lib/appearance';
import { reportBuild } from './build-info';
import { trackAssetLoadErrors } from './lib/asset-recovery';
import { captureError, startAnalytics, trackPage } from './lib/analytics';
import { AnalyticsConsent } from './components/analytics-consent';
import { AppUpdateBanner } from './components/app-update-banner';

startAnalytics();
router.subscribe('onResolved', trackPage);
router.subscribe('onResolved', () => {
  const { matches } = router.state;
  if (
    matches.some(match => match.status === 'notFound' || match.status === 'error') ||
    !matches.some(match => match.routeId === workspaceHomeRoute.id && match.status === 'success')
  )
    takeEarlyComposer();
});
router.subscribe('onResolved', ({ toLocation }) => {
  if (
    toLocation.pathname.replace(/\/+$/, '') !== '/login' ||
    router.state.matches.some(match => match.status === 'error')
  )
    takeEarlySignIn();
});
trackAssetLoadErrors();
applyAppearance(readAppearance());
reportBuild();
if (
  'serviceWorker' in navigator &&
  (import.meta.env.PROD || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
)
  void navigator.serviceWorker.register('/sw.js').catch(() => {});

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element not found');
}

createRoot(rootElement, { onCaughtError: captureError, onUncaughtError: captureError }).render(
  <>
    <AppUpdateBanner />
    <RouterProvider router={router} />
    <AnalyticsConsent />
  </>,
);
