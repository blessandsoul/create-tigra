import type { FastifyReply } from 'fastify';

/** Session-bound responses and credential changes never enter an HTTP cache. */
export function preventPrivateCaching(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store');
}
