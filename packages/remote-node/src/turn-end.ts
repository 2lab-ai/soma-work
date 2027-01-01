/**
 * One judgment of "nothing of this turn runs any more" (#1528, review rounds 2–3), shared by the two places that end a
 * turn's processes: the executor when a turn's CLI exits (`node-executor.ts`), and the node agent when it recovers the
 * turns a killed agent left (`soma-agent`'s `cli-processes.ts`). Both name the turn the same way and use the same set,
 * the same signals and the same confirmation — RN-1's rules — so a turn is never "cleared" on one path by a weaker
 * test than the other.
 *
 * The turn's processes: the members of the session its CLI leads (its pid is the session id), every descendant noted
 * while the CLI ran that is still the same process (pid and start time, not a zombie; this needs the process list),
 * with what it has started itself,
 * and every same-user process that holds the turn marker ({@link TURN_MARKER_ENV}) — wherever it went. Ending them
 * is a loop of scans, each reading the whole set again: whatever a scan finds — first or late, a replacement included
 * — becomes a target (identity: pid and start time) that gets SIGTERM, then SIGKILL after the grace (at least
 * `killGraceMs`, and at least {@link MIN_CONFIRMATION_SCANS} scans at the speed measured on this node; a grace of 0:
 * SIGKILL at once); each signal goes only to a target that is still the same process (pid and start time), read again
 * right before it, or — when that read fails, or its start time was never read — that this scan found: a target
 * nothing vouches for gets no signal of its own (its pid may be another program's by now); it stays, so the turn is
 * not confirmed. Confirmed once {@link MIN_CONFIRMATION_SCANS} complete scans in a row find nothing and no target is
 * left — before any signal as after one. Not confirmed at the deadline (what is still found then gets SIGKILL), or
 * when a lookup fails: the turn is "blind", what the other lookups found still gets the signals, and so does the CLI's
 * process group when the caller can name it (its members cannot be watched then) — once everything known has had its
 * grace and SIGKILL, the answer comes.
 */
import { descendantPids, IncompleteScanError, type ProcessRow } from './process-tree';

/**
 * The env var a node puts on every CLI it starts, with a fresh random value per turn: whatever keeps it — however far
 * it went (another session, another group) — is found and ended with the turn. Set by the node, never from the wire
 * (`SOMA_*` is dropped there).
 */
export const TURN_MARKER_ENV = 'SOMA_NODE_TURN';
/**
 * How many complete, empty scans in a row confirm that nothing of a turn is left; also the fewest scans a SIGTERM
 * grace covers, however slow a scan is on a loaded node (a grace is max(`killGraceMs`, this many slowest scans)).
 */
export const MIN_CONFIRMATION_SCANS = 3;
/**
 * The longest ending a turn's processes may take (ms): what is still found then gets SIGKILL, and the turn is not
 * confirmed.
 */
export const DEFAULT_CLEANUP_DEADLINE_MS = 20_000;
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
): Promise<{
  readonly found: number[];
  readonly failures: string[];
  readonly rows: readonly ProcessRow[] | undefined;
}> {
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
      if (!rows.value.some((row) => row.pid === pid && row.started === started && !row.state.startsWith('Z'))) continue;
      all.add(pid);
      // What it has started since nobody looked any more (the agent was gone): once it ends, nothing leads to those.
      const begun = new Set(descendantPids(pid, rows.value));
      for (const row of rows.value) if (begun.has(row.pid) && !row.state.startsWith('Z')) all.add(row.pid);
    }
  }
  all.delete(process.pid);
  return { found: [...all], failures, rows: rows.status === 'fulfilled' ? rows.value : undefined };
}

/**
 * How a turn's end came out: `none` — nothing of it ran any more; `ended` — something did, and nothing does now (both
 * confirmed: the whole set was read as empty); `left` — something was still found at the deadline (it got SIGKILL);
 * `blind` — a lookup failed (what could be seen was still ended). Only `none` and `ended` confirm.
 */
export type TurnEnd = 'none' | 'ended' | 'left' | 'blind';

/** End everything of the turn and confirm nothing of it is left. `onBlind` hears the first failed lookup. */
export async function endTurnProcesses(
  turn: TurnIdentity,
  lookups: TurnLookups,
  options: {
    readonly killGraceMs: number;
    /** The longest it may take (ms). Default {@link DEFAULT_CLEANUP_DEADLINE_MS}. */
    readonly deadlineMs?: number;
    readonly onBlind?: (reason: string) => void;
  },
): Promise<TurnEnd> {
  const sleep = lookups.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + (options.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS);
  let slowestScanMs = 0;
  let blind = false;
  const fail = (reason: string) => {
    if (blind) return;
    blind = true;
    options.onBlind?.(reason);
  };
  /** What is being ended: pid → its start time (when known), when it was first signalled and when it got SIGKILL. */
  const targets = new Map<number, { started?: string; termAt?: number; killedAt?: number }>();
  let signalled = false;
  let groupTermAt: number | undefined;
  const grace = () => Math.max(options.killGraceMs, MIN_CONFIRMATION_SCANS * slowestScanMs);
  /** A grace of 0 asks for no grace: the first signal is SIGKILL. */
  const first: NodeJS.Signals = options.killGraceMs > 0 ? 'SIGTERM' : 'SIGKILL';
  const isSame = (target: { started?: string }, row: ProcessRow | undefined) =>
    row !== undefined && !row.state.startsWith('Z') && (target.started === undefined || target.started === row.started);
  /**
   * Signals the targets that are still the same processes (read again now); drops the ones that are not. A target
   * whose pid and start time cannot be checked now (the read fails, or its start time was never read) is signalled
   * only when this scan found it (`current`): a pid from an earlier scan may be another program's by now.
   */
  const signalTargets = async (
    pids: readonly number[],
    signal: NodeJS.Signals,
    current: ReadonlySet<number>,
  ): Promise<number[]> => {
    if (pids.length === 0) return [];
    let rows: readonly ProcessRow[] | undefined;
    try {
      rows = await lookups.listProcesses();
    } catch (error) {
      fail((error as Error).message);
    }
    const out: number[] = [];
    for (const target of pids) {
      const known = targets.get(target);
      if (!known) continue;
      if (rows) {
        const row = rows.find((r) => r.pid === target);
        if (!isSame(known, row)) {
          targets.delete(target);
          continue;
        }
        if (known.started === undefined) {
          if (!current.has(target)) continue;
          known.started = row?.started;
        }
      } else if (!current.has(target)) continue;
      out.push(target);
    }
    if (out.length > 0) {
      signalled = true;
      lookups.signal(out, signal);
    }
    return out;
  };
  let emptyInARow = 0;
  for (;;) {
    const begun = Date.now();
    const { found, failures, rows } = await turnProcesses(turn, lookups);
    const current = new Set(found);
    slowestScanMs = Math.max(slowestScanMs, Date.now() - begun);
    if (failures.length > 0) fail(failures.join('; '));
    // A target this scan's list shows gone (or as another program) is done with.
    if (rows) {
      for (const [target, known] of targets) {
        if (
          !isSame(
            known,
            rows.find((r) => r.pid === target),
          )
        )
          targets.delete(target);
      }
    }
    for (const target of found) {
      if (!targets.has(target)) targets.set(target, { started: rows?.find((r) => r.pid === target)?.started });
    }
    // One scan is not atomic (a process can be handed off between its listing and its inspection): only
    // MIN_CONFIRMATION_SCANS complete, empty scans in a row confirm.
    emptyInARow = found.length === 0 && targets.size === 0 && !blind ? emptyInARow + 1 : 0;
    if (emptyInARow >= MIN_CONFIRMATION_SCANS) return signalled ? 'ended' : 'none';
    const now = Date.now();
    if (now >= deadline) {
      await signalTargets([...targets.keys()], 'SIGKILL', current);
      if (blind) lookups.signalGroup?.('SIGKILL');
      return blind ? 'blind' : 'left';
    }
    // One SIGKILL per target before the deadline. A blind turn's group grace starts a moment after its targets'
    // (the group signal goes out after theirs), so a target is due a little before the group; without this mark it got
    // SIGKILL again on every round of that gap. A target still listed after SIGKILL gets one more at the deadline.
    const due = [...targets].filter(
      ([, known]) => known.termAt !== undefined && known.killedAt === undefined && now - known.termAt >= grace(),
    );
    const killed = await signalTargets(
      due.map(([target]) => target),
      'SIGKILL',
      current,
    );
    for (const target of killed) {
      const known = targets.get(target);
      if (known) known.killedAt = now;
    }
    const fresh = [...targets].filter(([, known]) => known.termAt === undefined).map(([target]) => target);
    const termed = await signalTargets(fresh, first, current);
    // A grace starts when its first signal goes out, not when this round began: the reads before it may have been slow.
    const termedAt = Date.now();
    for (const target of termed) {
      const known = targets.get(target);
      if (known) known.termAt = termedAt;
    }
    if (blind) {
      if (groupTermAt === undefined) {
        lookups.signalGroup?.(first);
        groupTermAt = Date.now();
      } else if (now - groupTermAt >= grace()) {
        lookups.signalGroup?.('SIGKILL');
        // A source that cannot be read never confirms: once all that is known has had its grace and SIGKILL, waiting
        // longer would only delay the answer.
        const allKilled = [...targets.values()].every(
          (known) => known.termAt !== undefined && now - known.termAt >= grace(),
        );
        if (allKilled) return 'blind';
      }
    }
    await sleep(POLL_MS);
  }
}
