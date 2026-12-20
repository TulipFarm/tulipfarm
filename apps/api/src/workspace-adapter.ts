import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export async function requireWorkspaceAdapter(request: FastifyRequest, reply: FastifyReply) {
  if (!workspaceAdapter(request)) return reply.code(404).send();
}

export function workspaceAdapter(request: FastifyRequest) {
  const secret = process.env.BETTER_AUTH_SECRET;
  const value = request.headers['x-workspace-adapter'];
  const remote = request.raw.socket.remoteAddress;
  return (
    (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') &&
    !!secret &&
    typeof value === 'string' &&
    Buffer.byteLength(value) === 64 &&
    timingSafeEqual(
      Buffer.from(createHmac('sha256', secret).update('workspace-adapter-v1').digest('hex')),
      Buffer.from(value),
    )
  );
}
