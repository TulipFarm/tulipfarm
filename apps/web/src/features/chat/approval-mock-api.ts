import { installReadOnlyWorkspacePreviewMock } from '@/lib/dev-mock-api';

export function installApprovalPreviewApi() {
  installReadOnlyWorkspacePreviewMock({
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'approval-mock',
    name: 'Approval mock',
    createdAt: '2026-10-11T00:00:00Z',
    readOnlyError: 'mock-read-only',
    notFoundError: 'not-available-in-approval-mock',
    eventSource: true,
    passthroughNonV1EventSource: true,
  });
}

if (import.meta.env.DEV && window.location.pathname.startsWith('/approval-mock/')) {
  installApprovalPreviewApi();
}
