import { ActivityFailure, proxyActivities } from '@temporalio/workflow';
import type { AppActivities } from './app-activities.ts';
import type { AppServerActivities } from './app-server-activities.ts';

type AppInput = { readonly workspaceId: string };

const { buildApp } = proxyActivities<AppActivities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 3, initialInterval: '5 seconds' },
});

const { stageAppRelease } = proxyActivities<AppActivities>({
  startToCloseTimeout: '10 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 5, initialInterval: '5 seconds' },
});

const { failAppOperation, switchAppRelease, projectAppEdge } = proxyActivities<AppActivities>({
  startToCloseTimeout: '1 minute',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 10, initialInterval: '2 seconds' },
});

const {
  prepareAppServer,
  recordAppServerCandidate,
  failAppServerOperation,
  removeAppHost,
  prepareDraftHost,
  recordDraftHost,
  failDraftHost,
} = proxyActivities<AppServerActivities>({
  startToCloseTimeout: '1 minute',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 10, initialInterval: '2 seconds' },
});

const { provisionAppServer, provisionDraftHost } = proxyActivities<AppServerActivities>({
  startToCloseTimeout: '7 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 3, initialInterval: '5 seconds' },
});

const { switchAppServer } = proxyActivities<AppServerActivities>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 3, initialInterval: '5 seconds' },
});

export async function appBuild(input: AppInput & { readonly buildId: string }) {
  return (await buildApp(input)).status;
}

async function release(input: AppInput & { readonly operationId: string }) {
  let staged: boolean;
  try {
    staged = await stageAppRelease(input);
  } catch (error) {
    if (!(error instanceof ActivityFailure)) throw error;
    await failAppOperation({ ...input, message: 'The files could not be copied to the app site. Try again.' });
    return 'failed';
  }
  if (!staged) return 'ended';
  const switched = await switchAppRelease(input);
  if (switched.switched) await projectAppEdge({ workspaceId: input.workspaceId, appId: switched.appId });
  return switched.status;
}

export async function appPublish(input: AppInput & { readonly operationId: string }) {
  return release(input);
}

export async function appRollback(input: AppInput & { readonly operationId: string }) {
  return release(input);
}

export async function appProjectEdge(input: AppInput & { readonly appId: string }) {
  await projectAppEdge(input);
}

async function retire(appId: string, hostRef: string | null) {
  if (hostRef !== null) await removeAppHost({ appId, hostRef });
}

async function serve(input: AppInput & { readonly operationId: string }) {
  const target = await prepareAppServer(input);
  if (!target) return 'ended';
  const giveUp = async (message: string) => {
    await retire(target.appId, (await failAppServerOperation({ ...input, message })).retiredHostRef);
    return 'failed';
  };
  let hostRef: string;
  try {
    const provisioned = await provisionAppServer({ ...input, ...target });
    if (!provisioned.ok) return 'failed';
    hostRef = provisioned.hostRef;
  } catch (error) {
    if (!(error instanceof ActivityFailure)) throw error;
    return giveUp('The app server could not start. Try again.');
  }
  const recorded = await recordAppServerCandidate({ ...input, hostRef });
  await retire(target.appId, recorded.retiredHostRef);
  if (recorded.status !== 'staging') return recorded.status;
  let switched: Awaited<ReturnType<typeof switchAppServer>>;
  try {
    switched = await switchAppServer({ ...input, hostRef });
  } catch (error) {
    if (!(error instanceof ActivityFailure)) throw error;
    return giveUp('The app could not be switched to its new server. Try again.');
  }
  await retire(target.appId, switched.retiredHostRef);
  if (switched.switched) await projectAppEdge({ workspaceId: input.workspaceId, appId: switched.appId });
  return switched.status;
}

export async function appServerPublish(input: AppInput & { readonly operationId: string }) {
  return serve(input);
}

export async function appServerRollback(input: AppInput & { readonly operationId: string }) {
  return serve(input);
}

export async function appServerResize(input: AppInput & { readonly operationId: string }) {
  return serve(input);
}

export async function appDraftHost(input: AppInput & { readonly appId: string; readonly generation: number }) {
  const giveUp = async () => {
    await failDraftHost({ ...input, message: 'The app server could not start. Try again.' });
    return 'failed';
  };
  let hostRef: string;
  try {
    const target = await prepareDraftHost(input);
    if (!target) return 'ended';
    const provisioned = await provisionDraftHost({ ...input, ...target });
    if (!provisioned.ok) return 'failed';
    hostRef = provisioned.hostRef;
  } catch (error) {
    if (!(error instanceof ActivityFailure)) throw error;
    return giveUp();
  }
  const recorded = await recordDraftHost({ ...input, hostRef });
  await retire(input.appId, recorded.retiredHostRef);
  return recorded.retiredHostRef === null ? 'ready' : 'superseded';
}
