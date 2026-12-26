import type { FastifyInstance } from 'fastify';
import { buildInfo } from './build-info.ts';
import { livenessSchema } from './health-schema.ts';

export function registerLiveness(app: FastifyInstance) {
  app.get('/health/live', { schema: livenessSchema }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { status: 'ok', version: buildInfo.version, commit: buildInfo.commit };
  });
}
