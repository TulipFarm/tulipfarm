import {
  workspaceSchema,
  workspaceListSchema,
  workspaceSetupSchema,
  type CreateWorkspace,
} from '@tulipfarm/workspaces/contracts';
import { apiOrigin } from './auth';
import { jsonResponse, readJson, requestJson, responseError } from './http';

export class WorkspaceRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter?: string | undefined,
  ) {
    super(message);
  }
}

type CreationRequest = CreateWorkspace & { challengeToken?: string };

function request(path: string, input?: CreationRequest, signal?: AbortSignal) {
  return requestJson(`${apiOrigin}/v1${path}`, {
    signal,
    tolerateInvalid: false,
    ...(input ? { method: 'POST', body: input } : {}),
    onError: (response, body) =>
      new WorkspaceRequestError(
        response.status,
        responseError(body, 'Could not contact workspace storage. Please try again.'),
        response.headers.get('Retry-After') ?? undefined,
      ),
  });
}

export async function createWorkspace(input: CreationRequest) {
  return workspaceSchema.parse(await request('/workspaces', input));
}

export async function getWorkspace(slug: string, signal?: AbortSignal) {
  return workspaceSchema.parse(await request(`/workspaces/${encodeURIComponent(slug)}`, undefined, signal));
}

export async function saveLastWorkspace(slug: string, signal: AbortSignal) {
  const response = await jsonResponse(`${apiOrigin}/v1/workspaces/${encodeURIComponent(slug)}/last-used`, {
    method: 'PUT',
    signal,
  });
  if (!response.ok) {
    throw new WorkspaceRequestError(
      response.status,
      responseError(await readJson(response), 'Could not save your last workspace. Reload to try again.'),
    );
  }
}

export async function listWorkspaces(signal?: AbortSignal) {
  return workspaceListSchema.parse(await request('/workspaces', undefined, signal));
}

export async function getWorkspaceSetup(id: string, signal?: AbortSignal) {
  return workspaceSetupSchema.parse(await request(`/workspace-setups/${encodeURIComponent(id)}`, undefined, signal));
}
