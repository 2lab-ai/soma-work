import { spawn } from 'node:child_process';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';

const DEFAULT_DRAIN_GRACE_MS = 5_000;
const DEFAULT_KILL_WAIT_MS = 1_000;

/**
 * A child the registry owns. A local one has a `pid`; a remote one (a CLI on a node, #1526) has none and says
 * `remote: true` — it is owned by session and turn like any other, but the OS of this machine cannot see it.
 */
export type TrackedClaudeProcess = SpawnedProcess & {
  readonly pid?: number;
  readonly remote?: true;
  /**
   * Remote only: false when the process ended without the node confirming the CLI's exit (the channel was lost, went
   * silent, or a SIGKILL went unanswered) — the CLI may still be running there.
   */
  readonly exitConfirmed?: boolean;
  /** Remote only: the main side's id for this process's turn (`spawn.turnId`), which a confirmation names. */
  readonly turnId?: string;
};

/**
 * Builds a remote child for one SDK spawn (`src/agent-runtime/remote/remote-claude-process.ts`). The remote side
 * hands it in, so the spawner never loads remote code itself.
 */
export type RemoteClaudeProcessFactory = (
  options: SpawnOptions,
  onStderr?: (data: string) => void,
) => TrackedClaudeProcess & { readonly remote: true };

function isRemote(child: TrackedClaudeProcess): boolean {
  return child.remote === true;
}

/** Who a Claude Code child runs for. Absent for one-shot helpers (title, dispatch, voice). */
export interface ClaudeProcessOwner {
  /** The work session (dashboard task card) the child runs a turn for. */
  readonly sessionKey: string;
}

/** A live tracked child as the process monitor sees it. */
export interface TrackedClaudeRootInfo {
  readonly pid: number;
  readonly sessionKey?: string;
  /**
   * This spawn's own number, unique in this daemon: the turn's identity. A pid is not one — the OS can give an exited
   * child's pid to the next one, and a late abort of the first must not reach what the second paused.
   */
  readonly turnId: number;
}

export interface DrainOptions {
  readonly graceMs?: number;
  readonly killWaitMs?: number;
}

/**
 * Owns every Claude Code child spawned through the Agent SDK adapter.
 *
 * The SDK's own shutdown escalation uses timers. Those timers cannot run after
 * `process.exit()`, so soma keeps a host-visible registry and drains it before
 * exiting. Children remove themselves on exit or spawn error.
 */
export class ClaudeChildProcessRegistry {
  private readonly children = new Set<TrackedClaudeProcess>();
  private readonly owners = new WeakMap<TrackedClaudeProcess, ClaudeProcessOwner>();
  private readonly turnIds = new WeakMap<TrackedClaudeProcess, number>();
  private nextTurnId = 0;
  private readonly abortListeners = new Set<(root: TrackedClaudeRootInfo) => void>();
  private readonly shutdownListeners = new Set<() => void>();
  private shutdownSignal: NodeJS.Signals | null = null;
  private changeWaiters = new Set<() => void>();
  private drainPromise: Promise<void> | null = null;
  private killFailures = new Set<number | undefined>();
  /**
   * Remote children whose exit the node never confirmed (lost or silent channel, unanswered SIGKILL, a node that could
   * not confirm its cleanup). Each holds its session — live to `hasLiveChildFor` and `waitForSessionExit` — until
   * `confirmRemoteExit` names it; time never releases it. Nothing can be signalled there any more, so `killSession`,
   * `killOwned` and `drain` pass them by. A turn an earlier process gave the node has no child here: a key of its own
   * ({@link holdRemoteTurn}).
   */
  private readonly held = new Map<object, { readonly sessionKey?: string; readonly turnId?: string }>();
  /**
   * Node confirmations that came before the exit they confirm (sessionKey → turn ids): the exit, when it comes
   * unconfirmed, finds its confirmation here and holds nothing — order-independent release. A confirmation is kept only
   * while its session has a remote child registered, and never dropped by a count (a node acked it: dropping it would
   * hold the session for good); it goes when used, or when the session's last remote child leaves. The bound is at
   * admission: the hub takes only a few turns of one session at a time (`MAX_UNCONFIRMED_TURNS_PER_SESSION`).
   */
  private readonly earlyConfirmations = new Map<string, string[]>();

  get size(): number {
    return this.children.size;
  }

  track(child: TrackedClaudeProcess, owner?: ClaudeProcessOwner): TrackedClaudeProcess {
    this.children.add(child);
    if (owner) this.owners.set(child, owner);
    if (!this.turnIds.has(child)) this.turnIds.set(child, ++this.nextTurnId);

    const remove = () => {
      child.off('exit', onExit);
      child.off('error', onError);
      this.children.delete(child);
      if (isRemote(child)) this.dropEarlyConfirmationsWithoutChild(this.owners.get(child)?.sessionKey);
      this.killFailures.delete(child.pid);
      this.notifyChange();
    };
    const onExit = () => {
      // An exit the node did not confirm (its CLI may still run there) holds the session until it does — unless the
      // node's confirmation of that turn came first.
      if (isRemote(child)) {
        const sessionKey = this.owners.get(child)?.sessionKey;
        const confirmedEarly = this.takeEarlyConfirmation(sessionKey, child.turnId);
        if (child.exitConfirmed === false && !confirmedEarly) {
          this.held.set(child, { sessionKey, turnId: child.turnId });
        }
      }
      remove();
    };
    const onError = () => {
      // AbortSignal-backed ChildProcess emits AbortError before a stubborn
      // child necessarily exits. Keep spawned children registered so shutdown
      // can still escalate them to SIGKILL. A local child with no pid never
      // spawned. A remote child has no pid at all: it always reports its exit,
      // which is when it leaves.
      if (child.pid === undefined && !isRemote(child)) remove();
    };
    child.once('exit', onExit);
    child.once('error', onError);

    if (this.shutdownSignal) {
      this.kill(child, this.shutdownSignal);
    }
    this.notifyChange();
    return child;
  }

  /** Live local children (they have a pid), with the session each runs for. A remote child is not the monitor's. */
  roots(): TrackedClaudeRootInfo[] {
    const out: TrackedClaudeRootInfo[] = [];
    for (const child of this.children) {
      if (isRemote(child) || child.pid === undefined || child.exitCode !== null) continue;
      out.push(this.infoOf(child, child.pid));
    }
    return out;
  }

  private infoOf(child: TrackedClaudeProcess, pid: number): TrackedClaudeRootInfo {
    const owner = this.owners.get(child);
    const turnId = this.turnIds.get(child) ?? 0;
    return owner ? { pid, sessionKey: owner.sessionKey, turnId } : { pid, turnId };
  }

  /**
   * Called when a child's turn is aborted (stop button, steering abort). The
   * process monitor resumes what it paused in that session, so an abort ends
   * a paused tree instead of leaving it stopped forever.
   */
  onAbort(listener: (root: TrackedClaudeRootInfo) => void): () => void {
    this.abortListeners.add(listener);
    return () => this.abortListeners.delete(listener);
  }

  /**
   * Called synchronously when the host starts shutting its children down (drain, crash kill). The process monitor
   * continues every process it paused, so nothing is left stopped after the daemon is gone.
   */
  onShutdown(listener: () => void): () => void {
    this.shutdownListeners.add(listener);
    return () => this.shutdownListeners.delete(listener);
  }

  private notifyShutdown(): void {
    for (const listener of [...this.shutdownListeners]) {
      try {
        listener();
      } catch {
        // One listener's failure must not keep the others (or the kill) from running.
      }
    }
  }

  /** @internal the spawner reports an aborted child here. */
  notifyAborted(child: TrackedClaudeProcess): void {
    if (child.pid === undefined) return;
    const info = this.infoOf(child, child.pid);
    for (const listener of [...this.abortListeners]) {
      try {
        listener(info);
      } catch {
        // A listener's failure must not keep the abort from reaching the others.
      }
    }
  }

  async drain(options: DrainOptions = {}): Promise<void> {
    if (this.drainPromise) return this.drainPromise;

    const graceMs = options.graceMs ?? DEFAULT_DRAIN_GRACE_MS;
    const killWaitMs = options.killWaitMs ?? DEFAULT_KILL_WAIT_MS;
    this.assertDuration('graceMs', graceMs);
    this.assertDuration('killWaitMs', killWaitMs);

    this.drainPromise = this.drainOnce(graceMs, killWaitMs);
    return this.drainPromise;
  }

  private async drainOnce(graceMs: number, killWaitMs: number): Promise<void> {
    if (this.shutdownSignal !== 'SIGKILL') this.shutdownSignal = 'SIGTERM';
    this.notifyShutdown();
    // The grace period starts at the SIGTERM, after the shutdown listeners (the monitor's resume pass can take a while
    // on a loaded host): the children get all of it.
    const deadline = Date.now() + graceMs;
    this.killLiveChildren(this.shutdownSignal);

    while (this.hasLiveChildren() && this.shutdownSignal !== 'SIGKILL') {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await this.waitForChange(remainingMs);
    }

    this.shutdownSignal = 'SIGKILL';
    this.killLiveChildren('SIGKILL');
    if (this.hasLiveChildren() && killWaitMs > 0) {
      await this.waitForChange(killWaitMs);
    }

    if (this.hasLiveChildren() || this.killFailures.size > 0) {
      const pids = [...this.children]
        .filter((child) => child.exitCode === null)
        .map((child) => (isRemote(child) ? 'remote' : (child.pid ?? 'unknown')))
        .join(', ');
      throw new Error(`Claude child cleanup failed; survivors: ${pids || 'signal delivery failure'}`);
    }
  }

  /** #1473 — is a child still running a turn for `sessionKey`? */
  hasLiveChildFor(sessionKey: string): boolean {
    for (const child of this.children) {
      if (child.exitCode === null && this.owners.get(child)?.sessionKey === sessionKey) return true;
    }
    for (const hold of this.held.values()) {
      if (hold.sessionKey === sessionKey) return true;
    }
    return false;
  }

  /**
   * #1531 — whether `sessionKey`'s previous CLI is on a node: a live remote child, or a remote exit the node has not
   * confirmed. Its end is the node's to confirm (kill grace, confirmation scans, or the grace of a lost connection),
   * so the next turn's cleanup waits for it longer than for a local CLI.
   */
  isPreviousCliOnNode(sessionKey: string): boolean {
    for (const child of this.children) {
      if (isRemote(child) && child.exitCode === null && this.owners.get(child)?.sessionKey === sessionKey) return true;
    }
    for (const hold of this.held.values()) {
      if (hold.sessionKey === sessionKey) return true;
    }
    return false;
  }

  /**
   * The node confirmed that the remote CLI of `sessionKey`'s turn `turnId` is gone (its session cleaned up): release
   * the hold that turn's unconfirmed exit put on the session. True when one was released. RN-2 calls this when a
   * node reports back over its control connection.
   */
  confirmRemoteExit(sessionKey: string, turnId: string): boolean {
    for (const [child, hold] of this.held) {
      if (hold.sessionKey === sessionKey && hold.turnId === turnId) {
        this.held.delete(child);
        this.notifyChange();
        return true;
      }
    }
    // No hold (yet): the exit has not come — the report overtook the data connection's end — or came confirmed. Kept,
    // so an unconfirmed exit of that turn that comes later holds nothing.
    this.keepEarlyConfirmation(sessionKey, turnId);
    return false;
  }

  /**
   * A node names a turn live that an earlier process of this host gave it: its CLI may be at work there. It holds the
   * session as an unconfirmed exit of our own does, until the node confirms it or a person releases it.
   */
  holdRemoteTurn(sessionKey: string, turnId: string): void {
    this.held.set({}, { sessionKey, turnId });
  }

  /** #1546 — the turns whose unconfirmed remote exits hold `sessionKey` now. */
  heldTurnsOf(sessionKey: string): string[] {
    const turns: string[] = [];
    for (const hold of this.held.values()) if (hold.sessionKey === sessionKey) turns.push(hold.turnId ?? 'unknown');
    return turns;
  }

  /**
   * #1546 (carried into RN-3) — a person releases `sessionKey`'s holds by hand (`agent release`, an admin, recorded):
   * unconfirmed remote exits a node may never confirm (a node gone for good, a turn it can only report `cleared:false`).
   * The turns released. The node keeps its record and retries its report; a later confirmation of a released turn finds
   * no hold and is a no-op. Whoever waits for the session is woken.
   */
  releaseHeldSession(sessionKey: string): string[] {
    const released: string[] = [];
    for (const [child, hold] of this.held) {
      if (hold.sessionKey !== sessionKey) continue;
      this.held.delete(child);
      released.push(hold.turnId ?? 'unknown');
    }
    if (released.length > 0) this.notifyChange();
    return released;
  }

  /** Keep it while the session has a remote child registered (else there is no exit it could be for). */
  private keepEarlyConfirmation(sessionKey: string, turnId: string): void {
    if (!this.hasRemoteChildFor(sessionKey)) return;
    const turns = this.earlyConfirmations.get(sessionKey) ?? [];
    if (!turns.includes(turnId)) turns.push(turnId);
    this.earlyConfirmations.set(sessionKey, turns);
  }

  private hasRemoteChildFor(sessionKey: string): boolean {
    for (const child of this.children) {
      if (isRemote(child) && this.owners.get(child)?.sessionKey === sessionKey) return true;
    }
    return false;
  }

  /** The session's last remote child left: the confirmations it kept have nothing left to apply to. */
  private dropEarlyConfirmationsWithoutChild(sessionKey: string | undefined): void {
    if (sessionKey !== undefined && !this.hasRemoteChildFor(sessionKey)) this.earlyConfirmations.delete(sessionKey);
  }

  /** Whether the node confirmed `sessionKey`'s turn `turnId` before its exit came; the confirmation is used up. */
  private takeEarlyConfirmation(sessionKey: string | undefined, turnId: string | undefined): boolean {
    if (sessionKey === undefined || turnId === undefined) return false;
    const turns = this.earlyConfirmations.get(sessionKey);
    const at = turns?.indexOf(turnId) ?? -1;
    if (!turns || at < 0) return false;
    turns.splice(at, 1);
    if (turns.length === 0) this.earlyConfirmations.delete(sessionKey);
    return true;
  }

  /**
   * #1473 — wait until no child runs a turn for `sessionKey` (the session's previous CLI has exited), `timeoutMs`
   * passes, or `signal` aborts. True when none is left.
   */
  async waitForSessionExit(sessionKey: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.hasLiveChildFor(sessionKey)) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || signal?.aborted) return false;
      let onAbort: (() => void) | undefined;
      await Promise.race([
        this.waitForChange(remainingMs),
        new Promise<void>((resolve) => {
          onAbort = resolve;
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
    return true;
  }

  /** #1473 — signal every child still running a turn for `sessionKey` (a stopped turn whose CLI did not close). */
  killSession(sessionKey: string, signal: NodeJS.Signals): number {
    let signalled = 0;
    for (const child of this.children) {
      if (child.exitCode !== null || this.owners.get(child)?.sessionKey !== sessionKey) continue;
      this.kill(child, signal);
      signalled += 1;
    }
    return signalled;
  }

  /**
   * #1473 — signal the child spawned for `owner` (one query's own owner object: the turn that started it, not every
   * turn of its session).
   */
  killOwned(owner: ClaudeProcessOwner, signal: NodeJS.Signals): number {
    let signalled = 0;
    for (const child of this.children) {
      if (child.exitCode !== null || this.owners.get(child) !== owner) continue;
      this.kill(child, signal);
      signalled += 1;
    }
    return signalled;
  }

  killAllSync(signal: NodeJS.Signals): void {
    this.notifyShutdown();
    for (const child of this.children) {
      if (child.exitCode === null) {
        this.kill(child, signal);
      }
    }
  }

  /** Test isolation only. */
  resetForTests(): void {
    this.children.clear();
    this.held.clear();
    this.earlyConfirmations.clear();
    this.shutdownSignal = null;
    this.drainPromise = null;
    this.killFailures.clear();
    this.notifyChange();
  }

  private hasLiveChildren(): boolean {
    for (const child of this.children) {
      if (child.exitCode === null) return true;
    }
    return false;
  }

  private killLiveChildren(signal: NodeJS.Signals): void {
    for (const child of this.children) {
      if (child.exitCode === null) this.kill(child, signal);
    }
  }

  private waitForChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const done = () => {
        clearTimeout(timer);
        this.changeWaiters.delete(done);
        resolve();
      };
      this.changeWaiters.add(done);
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      // Close the exit-between-check-and-listener race: if the last child
      // disappeared before this waiter was registered, settle immediately (a held session ends by confirmation).
      if (!this.hasLiveChildren() && this.held.size === 0) done();
    });
  }

  private notifyChange(): void {
    for (const resolve of [...this.changeWaiters]) resolve();
  }

  private assertDuration(name: string, value: number): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`${name} must be a finite non-negative number`);
    }
  }

  private kill(child: TrackedClaudeProcess, signal: NodeJS.Signals): void {
    try {
      if (!child.kill(signal) && child.exitCode === null) {
        this.killFailures.add(child.pid);
      }
    } catch {
      if (child.exitCode === null) this.killFailures.add(child.pid);
    }
    // A child the owner paused (SIGSTOP, the dashboard's 프로세스 tab) holds any other signal pending until it runs
    // again: continue it so SIGTERM lands now instead of waiting out the grace for SIGKILL. Through the handle, so a
    // child that already exited (and whose pid the OS may have reused) is never signalled.
    if (signal !== 'SIGKILL' && child.exitCode === null) continueChild(child);
  }
}

const registry = new ClaudeChildProcessRegistry();

/**
 * SIGCONT through the child's own handle — never a bare pid, which the OS may have handed to another program. Not for a
 * remote child: nothing here paused it, and its kill is a frame the node acts on.
 */
function continueChild(child: TrackedClaudeProcess): void {
  if (process.platform === 'win32' || isRemote(child) || child.exitCode !== null || child.signalCode) return;
  try {
    child.kill('SIGCONT');
  } catch {
    // Already gone: nothing to continue.
  }
}

export function getClaudeChildProcessRegistry(): ClaudeChildProcessRegistry {
  return registry;
}

/**
 * Build the SDK spawn hook while preserving its local-process contract.
 * stderr is always drained so a noisy child can never block on a full pipe.
 *
 * With `remote`, the CLI runs on a node instead (#1526): the factory builds the child (its stderr goes to the same
 * sink; it handles the SDK's abort signal itself) and the registry tracks it under the same owner. Without it, the
 * local spawn below is unchanged.
 */
export function createTrackedClaudeProcessSpawner(
  onStderr?: (data: string) => void,
  owner?: ClaudeProcessOwner,
  remote?: RemoteClaudeProcessFactory,
): (options: SpawnOptions) => SpawnedProcess {
  if (remote) return (options) => registry.track(remote(options, onStderr), owner);
  return ({ command, args, cwd, env, signal }) => {
    const child = spawn(command, args, {
      cwd,
      env,
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    child.stderr?.on('data', (chunk) => {
      onStderr?.(chunk.toString());
    });

    // Node sends the kill signal on abort first (its listener was added by spawn). A child the owner paused
    // (SIGSTOP) holds that signal pending until it runs again, so continue it, and let the monitor continue
    // the paused processes under it.
    // The listener stays after the child exits: the SDK can abort after the CLI has already gone (close() with a
    // grace), and the processes paused under it must still be continued. continueChild skips an exited child.
    signal?.addEventListener(
      'abort',
      () => {
        continueChild(child);
        registry.notifyAborted(child);
      },
      { once: true },
    );

    return registry.track(child, owner);
  };
}
