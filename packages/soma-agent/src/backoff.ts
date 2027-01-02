/**
 * Reconnect back-off of the control connection (#1528): 1 s, doubling per failed attempt, capped at 60 s, with jitter
 * in the upper half of each step ("equal jitter") so many nodes cut off at once do not all come back at one instant,
 * and no node waits less than half a step. The attempt count goes back to 0 once the main host accepts the node.
 */
export const RECONNECT_INITIAL_MS = 1_000;
export const RECONNECT_MAX_MS = 60_000;
/**
 * For {@link RECONNECT_SOON_MS} after an accepted connection was lost, an attempt that reached no main host is followed by
 * the next one after this step at most: the main host most likely restarts, and it resumes the turns that restart cut from
 * one second after its return on. An attempt the main host answered and refused backs off as ever.
 */
export const RECONNECT_SOON_STEP_MS = 500;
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

/**
 * Whether an upgrade that failed with `message` (`ws`: `Unexpected server response: <status>`) was turned away by the main
 * host itself: too many handshakes or stopping (503), registration off or a wrong address (4xx). A proxy in front of a
 * main host that is away answers 502, 504 or 52x: nobody was there to refuse, and none of those is in here.
 */
export function refusedByMainHost(message: string): boolean {
  const status = Number(/^Unexpected server response: (\d{3})$/.exec(message)?.[1]);
  return status === 503 || (status >= 400 && status < 500);
}
