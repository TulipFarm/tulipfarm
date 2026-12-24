import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { AccessDenied } from '@tulipfarm/access';
import { SystemPackageError, type createSystemPackages } from '@tulipfarm/agents/system-packages';
import { errorAttributes } from '@tulipfarm/observability';

type Installations = Pick<ReturnType<typeof createSystemPackages>, 'read' | 'resume'>;
export type InstallationRunner = ReturnType<typeof createInstallationRunner>;
type Installation = { workspaceId: string; user: string; id: string };

const waitsMs = [500, 1000, 2000, 4000, 8000, 15_000, 30_000];
const progressOf = ({ nodes }: Awaited<ReturnType<Installations['read']>>) => JSON.stringify(nodes);

async function runInstallation(
  service: Installations,
  log: FastifyBaseLogger,
  { workspaceId, user, id }: Installation,
  stopped: () => boolean,
  wait: (milliseconds: number) => Promise<void>,
) {
  try {
    let current = await service.read(workspaceId, user, id);
    const seen = new Set([progressOf(current)]);
    let waits = 0;
    while (!stopped() && (current.status === 'pending' || current.status === 'running')) {
      try {
        current = await service.resume(workspaceId, user, id, { expectedVersion: current.version });
      } catch (error) {
        if (!(error instanceof SystemPackageError && error.code === 'installation-version-conflict')) throw error;
        current = await service.read(workspaceId, user, id);
      }
      const progress = progressOf(current);
      if (!seen.has(progress)) {
        seen.add(progress);
        waits = 0;
        continue;
      }
      const milliseconds = waitsMs[waits++];
      if (milliseconds === undefined) return;
      await wait(milliseconds);
    }
  } catch (error) {
    if (!(error instanceof AccessDenied))
      log.error({ workspaceId, ...errorAttributes(error) }, 'Package installation will retry');
  }
}

export function createInstallationRunner(app: FastifyInstance, service: Installations) {
  const active = new Map<string, { again: boolean; wake: () => void; done: Promise<void> }>();
  let stopping = false;
  app.addHook('onClose', async () => {
    stopping = true;
    const runs = [...active.values()];
    for (const run of runs) run.wake();
    await Promise.all(runs.map(run => run.done));
  });
  return (installation: Installation) => {
    if (stopping) return;
    const key = `${installation.workspaceId}:${installation.id}`;
    const running = active.get(key);
    if (running) {
      running.again = true;
      running.wake();
      return;
    }
    const run = { again: false, wake: () => {}, done: Promise.resolve() };
    const wait = (milliseconds: number) =>
      new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          run.again = false;
          run.wake = () => {};
          resolve();
        };
        const timer = setTimeout(finish, milliseconds);
        timer.unref();
        run.wake = finish;
        if (stopping || run.again) finish();
      });
    active.set(key, run);
    run.done = (async () => {
      do {
        run.again = false;
        await runInstallation(service, app.log, installation, () => stopping, wait);
      } while (run.again && !stopping);
      active.delete(key);
    })();
  };
}
