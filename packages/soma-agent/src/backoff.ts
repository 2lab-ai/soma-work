/**
 * Reconnect back-off of the control connection (#1528): 1 s, doubling per failed attempt, capped at 60 s, with jitter
 * in the upper half of each step ("equal jitter") so many nodes cut off at once do not all come back at one instant,
 * and no node waits less than half a step. The attempt count goes back to 0 once the main host accepts the node.
 */
export const RECONNECT_INITIAL_MS = 1_000;
export const RECONNECT_MAX_MS = 60_000;
/**
 * How long after an accepted connection was lost every wait is the first step: the main host most likely restarts, and
 * the turns that restart cut are resumed within seconds of its return.
 */
export const RECONNECT_SOON_MS = 10 * 60_000;

export interface BackoffOptions {
  readonly initialMs?: number;
  readonly maxMs?: number;
  /** A number in [0, 1) — Math.random by default. */
  readonly random?: () => number;
}

/** The wait before reconnect attempt number `attempt` (0 = the first one after a loss). */
export function reconnectDelay(attempt: number, options: BackoffOptions = {}): number {
  const initial = options.initialMs ?? RECONNECT_INITIAL_MS;
  const max = options.maxMs ?? RECONNECT_MAX_MS;
  const random = options.random ?? Math.random;
  const ceiling = Math.min(max, initial * 2 ** Math.min(Math.max(attempt, 0), 30));
  const half = ceiling / 2;
  return Math.round(half + Math.min(Math.max(random(), 0), 1) * half);
}
