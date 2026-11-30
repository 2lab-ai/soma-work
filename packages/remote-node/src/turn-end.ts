/**
 * One judgment of "nothing of this turn runs any more" (#1528, review round 2), shared by the two places that end a
 * turn's processes: the executor when a turn's CLI exits (`node-executor.ts`), and the node agent when it recovers the
 * turns a killed agent left (`soma-agent`'s `cli-processes.ts`). Both name the turn the same way and use the same set,
 * the same signals and the same confirmation, so a turn is never "cleared" on one path by a weaker test than the other.
 *
 * The turn's processes: the members of the session its CLI leads (its pid is the session id), every descendant noted
 * while the CLI ran that is still the same process (pid and start time, not a zombie), and every same-user process that
 * holds the turn marker ({@link TURN_MARKER_ENV}) — wherever it went. Ending them: SIGTERM to the set, the grace, then
 * SIGKILL to the set read again (a grace of 0: SIGKILL at once), and a confirmation that reads the whole set again —
 * only an empty read confirms, and a wait covers at least {@link MIN_CONFIRMATION_SCANS} full scans at the speed
 * measured on this node. A lookup that fails throws: the caller reports "not confirmed".
 */
import type { ProcessRow } from './process-tree';

/**
 * The env var a node puts on every CLI it starts, with a fresh random value per turn: whatever keeps it — however far
 * it went (another session, another group) — is found and ended with the turn. Set by the node, never from the wire
 * (`SOMA_*` is dropped there).
 */
export const TURN_MARKER_ENV = 'SOMA_NODE_TURN';
/**
 * The fewest full scans each confirmation wait covers (after SIGTERM, after SIGKILL), however slow a scan is on a
 * loaded node: a wait is max(its base time, this many times the slowest scan so far).
 */
export const MIN_CONFIRMATION_SCANS = 3;
/** How long a turn's processes get between SIGKILL and the confirmation that none is left (ms). */
export const DEFAULT_KILL_WAIT_MS = 2_000;
const POLL_MS = 100;

/** A turn, as both paths name it. */
export interface TurnIdentity {
  /** The session the CLI leads (its pid) — absent when that id no longer names the turn's session. */
  readonly sid?: number;
  /** The turn marker's value ({@link TURN_MARKER_ENV}). */
  readonly marker?: string;
  /** When the turn's CLI started (ms since the epoch): a process older than that cannot be the turn's. */
  readonly since: number;
  /** Descendants noted while the CLI ran: pid → start time. */
  readonly noted?: ReadonlyMap<number, string>;
}

/** How the processes are seen and signalled (the defaults read the OS; tests replace them). */
export interface TurnLookups {
  readonly listSession: (sid: number) => Promise<number[]>;
  readonly listProcesses: () => Promise<ProcessRow[]>;
  readonly findMarked: (name: string, value: string, since: number) => Promise<number[]>;
  readonly signal: (pids: readonly number[], signal: NodeJS.Signals) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Everything of the turn that still runs (never this process). Throws when any lookup fails — unless `readable`: then
 * what the lookups that worked found (to end what can be ended when the turn cannot be confirmed).
 */
export async function turnProcesses(
  turn: TurnIdentity,
  lookups: TurnLookups,
  options: { readonly readable?: boolean } = {},
): Promise<number[]> {
  const reads = [
    turn.sid === undefined ? Promise.resolve([]) : lookups.listSession(turn.sid),
    lookups.listProcesses(),
    turn.marker ? lookups.findMarked(TURN_MARKER_ENV, turn.marker, turn.since) : Promise.resolve([]),
  ] as const;
  const [members, rows, marked] = options.readable
    ? ((await Promise.allSettled(reads)).map((read) => (read.status === 'fulfilled' ? read.value : [])) as [
        number[],
        ProcessRow[],
        number[],
      ])
    : await Promise.all(reads);
  const all = new Set<number>([...members, ...marked]);
  for (const [pid, started] of turn.noted ?? []) {
    if (rows.some((row) => row.pid === pid && row.started === started && !row.state.startsWith('Z'))) all.add(pid);
  }
  all.delete(process.pid);
  return [...all];
}

/**
 * How a turn's end came out: `none` — nothing of it ran any more; `ended` — something did, and nothing does now (both
 * confirmed: the whole set was read as empty); `left` — something outlived SIGKILL (not confirmed).
 */
export type TurnEnd = 'none' | 'ended' | 'left';

/**
 * End everything of the turn and confirm nothing of it is left. When a lookup fails the turn is not confirmed (this
 * throws), but what the other lookups found still gets SIGKILL first.
 */
export async function endTurnProcesses(
  turn: TurnIdentity,
  lookups: TurnLookups,
  options: { readonly killGraceMs: number; readonly killWaitMs?: number },
): Promise<TurnEnd> {
  const sleep = lookups.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let slowestScanMs = 0;
  const scan = async (): Promise<number[]> => {
    const started = Date.now();
    const found = await turnProcesses(turn, lookups);
    slowestScanMs = Math.max(slowestScanMs, Date.now() - started);
    return found;
  };
  // Waits long enough for MIN_CONFIRMATION_SCANS scans at the speed measured; only an empty read confirms.
  const settle = async (baseMs: number): Promise<number[]> => {
    const begun = Date.now();
    let left = await scan();
    let scans = 1;
    while (
      left.length > 0 &&
      (Date.now() - begun < Math.max(baseMs, MIN_CONFIRMATION_SCANS * slowestScanMs) || scans < MIN_CONFIRMATION_SCANS)
    ) {
      await sleep(POLL_MS);
      left = await scan();
      scans += 1;
    }
    return left;
  };
  try {
    let left = await scan();
    if (left.length === 0) return 'none';
    if (options.killGraceMs > 0) {
      lookups.signal(left, 'SIGTERM');
      // The set as read again at the end of the grace (settle's last read) is what gets SIGKILL.
      left = await settle(options.killGraceMs);
      if (left.length === 0) return 'ended';
    }
    lookups.signal(left, 'SIGKILL');
    return (await settle(options.killWaitMs ?? DEFAULT_KILL_WAIT_MS)).length === 0 ? 'ended' : 'left';
  } catch (error) {
    // Not confirmed — but what can still be seen of the turn is ended now, not left for a later try.
    lookups.signal(await turnProcesses(turn, lookups, { readable: true }), 'SIGKILL');
    throw error;
  }
}
