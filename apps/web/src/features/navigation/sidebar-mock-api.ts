import { installReadOnlyWorkspacePreviewMock } from '@/lib/dev-mock-api';

function installSidebarMock() {
  installReadOnlyWorkspacePreviewMock({
    id: '33333333-3333-4333-8333-333333333333',
    slug: 'sidebar-mock',
    name: 'TulipFarm',
    createdAt: '2026-10-11T00:00:00Z',
    user: { id: 'sidebar-mock', name: 'Local demo', email: 'demo@example.test' },
    role: 'admin',
    manageGovernance: true,
    readOnlyError: 'disabled-in-local-mock',
    notFoundError: 'not-available-in-sidebar-mock',
    extraGetRoutes: path =>
      path.endsWith('/credits')
        ? Response.json({ available: 555, granted: 600, used: 45, held: 0, days: [], breakdown: [], series: [] })
        : null,
  });
}

if (
  import.meta.env.DEV &&
  (window.location.pathname === '/sidebar-mock' || window.location.pathname.startsWith('/sidebar-mock/'))
)
  installSidebarMock();
