/**
 * The bot itself asks a route of its own for a person: the project's chat, which may do with a task what its person
 * could do on the dashboard, and nothing they could not. The route sees them signed in, never as an admin.
 *
 * Who asks is not in the request, where anyone could write it: it is in the async context of the call, and it counts only
 * for a request that came over no connection (`server.inject`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Socket } from 'node:net';
import type { FastifyRequest } from 'fastify';

const acting = new AsyncLocalStorage<string | undefined>();

export const actAs = <T>(userId: string, ask: () => Promise<T>): Promise<T> => {
  if (!userId) throw new Error('nobody to act as');
  return acting.run(userId, ask);
};

/** The person the bot asks this for; undefined for every request from outside. */
export const hostActorOf = (request: Pick<FastifyRequest, 'raw'>): string | undefined =>
  request.raw.socket instanceof Socket ? undefined : acting.getStore();
