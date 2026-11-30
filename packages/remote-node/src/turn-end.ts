/**
 * One judgment of "nothing of this turn runs any more" (#1528, review rounds 2–3), shared by the two places that end a
 * turn's processes: the executor when a turn's CLI exits (`node-executor.ts`), and the node agent when it recovers the
 * turns a killed agent left (`soma-agent`'s `cli-processes.ts`). Both name the turn the same way and use the same set,
 * the same signals and the same confirmation — RN-1's rules — so a turn is never "cleared" on one path by a weaker
 * test than the other.
 *
 * The turn's processes: the members of the session its CLI leads (its pid is the session id), every descendant noted
 * while the CLI ran that is still the same process (pid and start time, not a zombie; this needs the process list),
 * and every same-user process that holds the turn marker ({@link TURN_MARKER_ENV}) — wherever it went. Ending them:
 * SIGTERM to the set, the grace, then SIGKILL to the set read again (a grace of 0: SIGKILL at once). Confirmed only
 * when {@link MIN_CONFIRMATION_SCANS} complete reads in a row find the whole set empty — before any signal as after
 * one; a wait covers at least that many scans at the speed measured on this node. A lookup that fails does not stop
 * the rest: the turn is "blind" (never confirmed), what the other lookups found still gets the signals, and so does
 * the CLI's process group when the caller can name it — its members cannot be watched then, so the grace is waited out
 * in full before SIGKILL, and the answer comes right after it.
 */
import { IncompleteScanError, type ProcessRow } from './process-tree';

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
  /** Signal the CLI's process group (when blind) — only where the caller knows the group is the turn's. */
  readonly signalGroup?: (signal: NodeJS.Signals) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Everything of the turn that still runs (never this process). A source that cannot be read is named in `failures`;
 * what the others found is still returned. The noted descendants need the process list: without it their identity
 * cannot be checked, so none of them is returned then.
 */
export async function turnProcesses(
  turn: TurnIdentity,
  lookups: TurnLookups,
): Promise<{ readonly found: number[]; readonly failures: string[] }> {
  const [members, rows, marked] = await Promise.allSettled([
    turn.sid === undefined ? Promise.resolve([]) : lookups.listSession(turn.sid),
    lookups.listProcesses(),
    turn.marker ? lookups.findMarked(TURN_MARKER_ENV, turn.marker, turn.since) : Promise.resolve([]),
  ]);
  const failures = [members, rows, marked].flatMap((result) =>
    result.status === 'rejected' ? [(result.reason as Error)?.message ?? String(result.reason)] : [],
  );
  const all = new Set<number>([
    ...(members.status === 'fulfilled' ? members.value : []),
    ...(marked.status === 'fulfilled' ? marked.value : []),
    // An incomplete marker scan still names what it found marked: those are ended too (the turn stays unconfirmed).
    ...(marked.status === 'rejected' && marked.reason instanceof IncompleteScanError ? marked.reason.found : []),
  ]);
  if (rows.status === 'fulfilled') {
    for (const [pid, started] of turn.noted ?? []) {
      if (rows.value.some((row) => row.pid === pid && row.started === started && !row.state.startsWith('Z'))) {
        all.add(pid);
      }
    }
  }
  all.delete(process.pid);
  return { found: [...all], failures };
}

/**
 * How a turn's end came out: `none` — nothing of it ran any more; `ended` — something did, and nothing does now (both
 * confirmed: the whole set was read as empty); `left` — something outlived SIGKILL; `blind` — a lookup failed (what
 * could be seen was still ended). Only `none` and `ended` confirm.
 */
export type TurnEnd = 'none' | 'ended' | 'left' | 'blind';

/** End everything of the turn and confirm nothing of it is left. `onBlind` hears the first failed lookup. */
export async function endTurnProcesses(
  turn: TurnIdentity,
  lookups: TurnLookups,
  options: {
    readonly killGraceMs: number;
    readonly killWaitMs?: number;
    readonly onBlind?: (reason: string) => void;
  },
): Promise<TurnEnd> {
  const sleep = lookups.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let slowestScanMs = 0;
  let blind = false;
  const scan = async (): Promise<number[]> => {
    const started = Date.now();
    const { found, failures } = await turnProcesses(turn, lookups);
    slowestScanMs = Math.max(slowestScanMs, Date.now() - started);
    if (failures.length > 0 && !blind) {
      blind = true;
      options.onBlind?.(failures.join('; '));
    }
    return found;
  };
  const signalSet = (pids: readonly number[], signal: NodeJS.Signals) => {
    lookups.signal(pids, signal);
    if (blind) lookups.signalGroup?.(signal);
  };
  const pause = () => sleep(POLL_MS);
  /**
   * After a signal: reads until MIN_CONFIRMATION_SCANS complete reads in a row find nothing (confirmed — one read is
   * not atomic: a process can be handed off between its listing and its inspection), or until the wait is over — at
   * least `baseMs` and that many scans at the speed measured — with the last read not empty (what it found). Blind,
   * no read counts as empty, so the whole wait is given.
   */
  const settle = async (baseMs: number): Promise<{ readonly confirmed: boolean; readonly left: number[] }> => {
    const begun = Date.now();
    let scans = 0;
    let emptyInARow = 0;
    for (;;) {
      const left = await scan();
      scans += 1;
      emptyInARow = left.length === 0 && !blind ? emptyInARow + 1 : 0;
      if (emptyInARow >= MIN_CONFIRMATION_SCANS) return { confirmed: true, left };
      const over =
        scans >= MIN_CONFIRMATION_SCANS &&
        Date.now() - begun >= Math.max(baseMs, MIN_CONFIRMATION_SCANS * slowestScanMs);
      if (over && emptyInARow === 0) return { confirmed: false, left };
      await pause();
    }
  };
  // Before any signal, too: MIN_CONFIRMATION_SCANS empty reads in a row confirm; the first that finds something (or
  // cannot read a source) starts the ending.
  let left: number[] = [];
  let quiet = true;
  for (let read = 0; quiet && read < MIN_CONFIRMATION_SCANS; read += 1) {
    if (read > 0) await pause();
    left = await scan();
    quiet = left.length === 0 && !blind;
  }
  if (quiet) return 'none';
  if (options.killGraceMs > 0) {
    signalSet(left, 'SIGTERM');
    const afterTerm = await settle(options.killGraceMs);
    if (afterTerm.confirmed) return 'ended';
    // The set as read at the end of the grace (settle's last read) is what gets SIGKILL.
    left = afterTerm.left;
  }
  signalSet(left, 'SIGKILL');
  // A source that cannot be read never confirms: waiting on it after SIGKILL would only delay the answer.
  if (blind) return 'blind';
  return (await settle(options.killWaitMs ?? DEFAULT_KILL_WAIT_MS)).confirmed ? 'ended' : 'left';
}
