/**
 * How a turn on work left unfinished starts (`follow-up-continue.ts`): the host's own turn, into a settled session, in
 * a free slot of its owner's — the way a pr-watch message does (`src/user-task-queue/pr-watch-ports.ts`). It waits for
 * these as long as the work is still its own to go on with (`current`), so there is no time limit. The wait is in
 * memory, its mark on the verdict: after a restart the host starts it again (`resumeWaitingUnfinishedWork`).
 */
import type { SyntheticMessageEvent } from '../cron-scheduler';
import { createSettledDelivery, type DeliveryOutcome } from '../session-pr-watch';
import { type PrWatchPortsDeps, type PrWatchSession, prWatchDeliveryPorts } from '../user-task-queue/pr-watch-ports';
import { FOLLOW_UP_TURN_ROUTE, type UnfinishedWorkDeps } from './follow-up-continue';

export function createUnfinishedWorkDelivery(
  deps: Pick<PrWatchPortsDeps, 'isHostTurnFree' | 'inject'> & {
    getSession(sessionKey: string): (PrWatchSession & { followUp?: { by?: string } }) | undefined;
    /** Something else is about to act on the session, or the host works for it: the turn waits for that too. */
    mustWait(sessionKey: string): boolean;
    logger: { debug(msg: string, meta?: Record<string, unknown>): void; warn(msg: string, meta?: unknown): void };
    retryMs?: number;
  },
): { deliver: UnfinishedWorkDeps['deliver']; stop(): void } {
  const ports = prWatchDeliveryPorts({
    getSession: deps.getSession,
    isHostTurnFree: deps.isHostTurnFree,
    userOf: (sessionKey) => deps.getSession(sessionKey)?.followUp?.by,
    inject: async (event: SyntheticMessageEvent) => {
      try {
        await deps.inject(event);
      } catch (error) {
        deps.logger.warn('Going on with unfinished work: the turn did not start', {
          channel: event.channel,
          threadTs: event.thread_ts,
          error: (error as Error)?.message ?? String(error),
        });
        throw error;
      }
    },
    route: FOLLOW_UP_TURN_ROUTE,
  });
  const delivery = createSettledDelivery({
    state: (sessionKey) => {
      const state = ports.state(sessionKey);
      return state === 'ready' && deps.mustWait(sessionKey) ? 'busy' : state;
    },
    inject: ports.inject,
    maxWaitMs: Number.POSITIVE_INFINITY,
    ...(deps.retryMs ? { retryMs: deps.retryMs } : {}),
    logger: deps.logger,
  });
  return {
    deliver: (sessionKey, text, { current, started, dropped }) => {
      const done = (outcome: DeliveryOutcome) => (outcome === 'injected' ? started() : dropped());
      void delivery.deliver(sessionKey, text, done, current).then((taken) => {
        if (!taken) dropped();
      });
    },
    stop: () => delivery.stop(),
  };
}
