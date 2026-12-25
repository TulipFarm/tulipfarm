import Fastify from 'fastify';
import { registerWorkspaceAudit } from '../src/workspace-audit.ts';

export function auditFixture(runtime, viewer, env = process.env) {
  const app = Fastify();
  registerWorkspaceAudit(app, {
    runtime,
    env,
    auth: { api: { getSession: async () => ({ user: { id: viewer() } }) } },
  });
  return app;
}
