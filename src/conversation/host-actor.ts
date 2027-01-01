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

const acting = new AsyncLocalStorage<{ userId: string; stands?: () => boolean }>();

/** `stands`: whether the person still wants it (`stillWanted`). */
export const actAs = <T>(userId: string, ask: () => Promise<T>, stands?: () => boolean): Promise<T> => {
  if (!userId) throw new Error('nobody to act as');
  return acting.run({ userId, stands }, ask);
};

/** The person the bot asks this for; undefined for every request from outside. */
export const hostActorOf = (request: Pick<FastifyRequest, 'raw'>): string | undefined =>
  request.raw.socket instanceof Socket ? undefined : acting.getStore()?.userId;

/**
 * Of a request the bot makes for a person: whether they still want it. A route that waits for something before it does
 * what was asked looks here once more right before it does. None for a request from outside: a press is not taken back.
 */
export const stillWantedOf = (request: Pick<FastifyRequest, 'raw'>): (() => boolean) | undefined =>
  hostActorOf(request) ? acting.getStore()?.stands : undefined;
