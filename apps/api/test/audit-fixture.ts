import Fastify from 'fastify';
import { authConfig } from '../src/auth.ts';
import { registerWorkspaceAudit } from '../src/workspace-audit.ts';

export const origin = authConfig().webOrigin;

export function auditFixture(runtime, viewer, env = process.env) {
  const app = Fastify();
  registerWorkspaceAudit(app, {
    runtime,
    env,
    auth: { api: { getSession: async () => ({ user: { id: viewer() } }) } },
  });
  return app;
}
