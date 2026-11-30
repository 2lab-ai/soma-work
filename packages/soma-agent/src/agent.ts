/**
 * The running node agent (#1528, ADR 0004 §2, .prd/42 §3 as amended by the decision consult of 2026-11-30). It only
 * ever dials out — no port is opened here:
 *
 *   control  `wss://<main>/agent/connect`, one at a time, kept up for the agent's life:
 *            challenge → auth (Ed25519 over `nodeId|nonce|ts`) → hello (with `liveTurns`) → ping/pong. The main side's
 *            first frame after hello (pong, ping, open-channel) means it accepted the node: the agent is `online`, its
 *            reconnect back-off starts over, and any `turn-ended` it kept is sent.
 *   data     `wss://<main>/agent/channel/<channelId>`, one per turn, when the main side sends `open-channel`. The
 *            agent dials at once (the one-time token, only in the `Authorization` header, is used within its short
 *            life), then makes sure it has the CLI that SDK version pins (`cli-cache.ts`); frames the main side sends
 *            meanwhile wait, in order, until the RN-1 executor (`serveProcessChannel`) takes the connection over.
 *
 * What it guarantees:
 * - reconnect with back-off (1 s → 60 s, jitter) after any loss, until stopped or revoked;
 * - control lost: every turn running then ends after the grace G ({@link CONTROL_LOSS_GRACE_MS}) — the main side
 *   fails those turns within G too; a reconnect does not save them;
 * - a turn whose end did not reach the main side on its own connection (that connection or control was lost), or
 *   whose CLI session is confirmed gone only later, is reported over control: `turn-ended {sessionKey, turnId,
 *   cleared}` — kept while control is down and sent after the next accepted auth. `hello.liveTurns` lists the turns
 *   whose CLI session is not yet confirmed gone;
 * - `revoked`: no grace — every CLI session is ended at once, the credentials deleted, the agent stops with
 *   {@link EXIT_REVOKED} and does not come back (launchd keeps it alive only while the credentials exist);
 * - every CLI is recorded (pid + start time) before its binary runs — a launch gate holds the exec until the record
 *   exists, and a CLI that cannot be recorded never runs; a record goes only once the CLI's whole session is confirmed
 *   gone. At startup the sessions a previous agent left are ended first (`cli-processes.ts`), and only one agent runs
 *   per agent home;
 * - on stop (SIGTERM from launchd), every CLI is ended before the agent exits.
 */
import { type FrameChannel, serveProcessChannel, webSocketFrameChannel } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  MAX_CONTROL_FRAME_BYTES,
  MAX_LIVE_TURNS,
  type OpenChannelFrame,
  type TurnRef,
} from '@soma/remote-node/control-frames';
import type { Frame } from '@soma/remote-node/frames';
import { createNodeAuthFrame } from '@soma/remote-node/node-auth';
import type { NodeExecutorEvent } from '@soma/remote-node/node-executor';
import { type ProcessRow, signalGroup, signalPids } from '@soma/remote-node/process-tree';
import WebSocket from 'ws';
import { RECONNECT_INITIAL_MS, RECONNECT_MAX_MS, reconnectDelay } from './backoff';
import type { CliCache } from './cli-cache';
import {
  type AgentLock,
  AgentLockError,
  acquireAgentLock,
  createCliProcessLedger,
  processStartTime,
  sweepOrphanClis,
} from './cli-processes';
import { deleteCredentials, type NodeCredentials } from './credentials';
import { EXIT_ALREADY_RUNNING, EXIT_FAILURE, EXIT_OK, EXIT_REVOKED } from './exit-codes';
import { type MachineInfo, machineInfo } from './machine';
import { makeOwnedDir, writeOwnedFile } from './ownership';
import type { AgentPaths } from './paths';
import { AGENT_VERSION } from './version';

/** G: how long the turns running when control is lost keep running (ms) — the main side fails them within it too. */
export const CONTROL_LOSS_GRACE_MS = 10_000;

export interface AgentTiming {
  readonly reconnectInitialMs: number;
  readonly reconnectMaxMs: number;
  /** How often the agent pings the main side on the control connection. */
  readonly pingIntervalMs: number;
  /** Hearing nothing on the control connection for this long ends it (and a reconnect follows). */
  readonly deadAfterMs: number;
  /** G — see {@link CONTROL_LOSS_GRACE_MS}. */
  readonly controlLossGraceMs: number;
  /** SIGTERM → SIGKILL grace when a CLI tree is ended. */
  readonly killGraceMs: number;
  /** How long after a CLI session could not be confirmed gone it is swept again. */
  readonly orphanRetryMs: number;
}

export const DEFAULT_AGENT_TIMING: AgentTiming = {
  reconnectInitialMs: RECONNECT_INITIAL_MS,
  reconnectMaxMs: RECONNECT_MAX_MS,
  pingIntervalMs: 15_000,
  deadAfterMs: 45_000,
  controlLossGraceMs: CONTROL_LOSS_GRACE_MS,
  killGraceMs: 3_000,
  orphanRetryMs: 30_000,
};

/** The largest frame a data connection takes from the main side (a spawn frame carries the CLI's whole argument list). */
const DATA_MAX_PAYLOAD = 16 * 1024 * 1024;
/** The most a turn's inbound frames may hold (bytes of their text) while its CLI is being fetched. */
const MAX_WAITING_FRAME_BYTES = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** On stop, how long past the kill grace the agent waits for its CLIs' exits before ending what is left by pid. */
const STOP_BACKSTOP_MS = 5_000;
/** The launch gate, in the run folder: holds a CLI's exec until the agent has recorded the process. */
const GATE_NAME = 'launch-gate.sh';
const GATE_SCRIPT = `#!/bin/sh
# soma-agent launch gate (#1528): the CLI runs only once the agent has recorded this process (pid + start time).
rec="$SOMA_AGENT_RUN_DIR/cli-$$.json"
cli="$SOMA_AGENT_CLI"
unset SOMA_AGENT_RUN_DIR SOMA_AGENT_CLI
n=0
while [ ! -f "$rec" ]; do
  n=$((n + 1))
  if [ "$n" -gt 3000 ]; then
    echo "soma-agent: this CLI process was never recorded; not starting it" >&2
    exit 70
  fi
  sleep 0.01
done
exec "$cli" "$@"
`;

export type ConnectionState = 'starting' | 'connecting' | 'online' | 'offline' | 'stopped' | 'revoked';

export interface AgentRuntimeStatus {
  readonly connection: ConnectionState;
  readonly since: string;
  readonly channels: number;
  readonly lastError?: string;
}

/** What `state.json` holds: the running agent's report, read by `soma-agent status`. */
export interface AgentStateFile extends AgentRuntimeStatus {
  readonly version: 1;
  readonly pid: number;
  readonly processStartedAt: string;
  readonly nodeId: string;
}

/** How the agent lists processes and sessions (tests replace them; the default is `ps` and the OS's session ids). */
export interface AgentProcessHooks {
  readonly table?: () => Promise<ProcessRow[]>;
  readonly listSession?: (sid: number) => Promise<number[]>;
  /** A process's start time (default `ps -o lstart=`). */
  readonly startTime?: (pid: number) => string | undefined;
}

export interface AgentOptions {
  readonly paths: AgentPaths;
  readonly credentials: NodeCredentials;
  readonly cliCache: CliCache;
  /** The base env of every CLI (`nodeCliEnv`). */
  readonly cliEnv: Readonly<Record<string, string>>;
  readonly timing?: Partial<AgentTiming>;
  /** In [0, 1): the back-off jitter (Math.random by default). */
  readonly random?: () => number;
  readonly machine?: MachineInfo;
  readonly processes?: AgentProcessHooks;
  readonly log?: (line: string) => void;
}

export interface RunningAgent {
  /** Resolves with the exit code once the agent has stopped (stop(), revoked, or it could not start). */
  readonly done: Promise<number>;
  /** End every CLI, close the connection, release the agent home; resolves with the exit code. */
  stop(): Promise<number>;
  status(): AgentRuntimeStatus;
}

/** The ws origin of the main host: `https://x` → `wss://x`, `http://127.0.0.1:1` → `ws://127.0.0.1:1`. */
export function webSocketOrigin(url: string): string {
  const origin = new URL(url);
  return `${origin.protocol === 'https:' ? 'wss:' : 'ws:'}//${origin.host}`;
}

function textOf(raw: WebSocket.RawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return Buffer.from(raw).toString('utf8');
}

/** One turn on this node: its data connection and what is known of its CLI. */
interface TurnState {
  readonly ref: TurnRef;
  readonly channelId: string;
  pid?: number;
  /** The executor could not see all of the cleanup: the CLI session is not confirmed gone. */
  blind: boolean;
  /** The turn's `exit` went out (or was meant to): its end is known. */
  exited: boolean;
}

export function startAgent(options: AgentOptions): RunningAgent {
  const timing: AgentTiming = { ...DEFAULT_AGENT_TIMING, ...options.timing };
  const { paths, credentials } = options;
  const log = options.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const machine = options.machine ?? machineInfo();
  const ledger = createCliProcessLedger(paths.run);
  const wsOrigin = webSocketOrigin(credentials.url);
  const processStartedAt = processStartTime(process.pid) ?? '';
  const gatePath = `${paths.run}/${GATE_NAME}`;
  const sweepHooks = { table: options.processes?.table, listSession: options.processes?.listSession };

  let state: ConnectionState = 'starting';
  let since = new Date().toISOString();
  let lastError: string | undefined;
  let finishing = false;
  let attempt = 0;
  let control: WebSocket | undefined;
  /** The control connection the main side accepted (turn-ended goes only there). */
  let accepted: WebSocket | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lock: AgentLock | undefined;
  const channels = new Set<FrameChannel>();
  const turns = new Map<string, TurnState>();
  const graceTimers = new Set<ReturnType<typeof setTimeout>>();
  /** turn-ended frames not yet sent, by `sessionKey turnId` (a later report for the same turn replaces one). */
  const pendingEnds = new Map<string, { ref: TurnRef; cleared: boolean }>();

  let resolveDone: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let finishing$: Promise<number> | undefined;

  const writeState = () => {
    if (!lock) return; // Only the agent that holds the home reports for it.
    const file: AgentStateFile = {
      version: 1,
      pid: process.pid,
      processStartedAt,
      nodeId: credentials.nodeId,
      connection: state,
      since,
      channels: channels.size,
      ...(lastError ? { lastError } : {}),
    };
    try {
      writeOwnedFile(paths, 'state.json', `${JSON.stringify(file, null, 2)}\n`, 0o600);
    } catch (error) {
      log(`cannot write ${paths.state}: ${(error as Error).message}`);
    }
  };

  const setState = (next: ConnectionState) => {
    if (next !== state) {
      state = next;
      since = new Date().toISOString();
    }
    writeState();
  };

  // ── turn-ended ───────────────────────────────────────────────────────────────────────────────────────────────────

  const flushTurnEnded = () => {
    const socket = accepted;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const [key, end] of [...pendingEnds]) {
      socket.send(encodeControlFrame({ type: 'turn-ended', ...end.ref, cleared: end.cleared }), (error) => {
        // Not out: kept for the next accepted connection (unless a newer report replaced it).
        if (error && !pendingEnds.has(key)) pendingEnds.set(key, end);
      });
      pendingEnds.delete(key);
    }
  };

  const reportTurnEnded = (ref: TurnRef, cleared: boolean) => {
    pendingEnds.set(`${ref.sessionKey} ${ref.turnId}`, { ref, cleared });
    flushTurnEnded();
  };

  /** The turns whose CLI session is not yet confirmed gone: running here, or recorded and not cleared. */
  const liveTurns = (): TurnRef[] => {
    const seen = new Map<string, TurnRef>();
    for (const turn of turns.values()) seen.set(`${turn.ref.sessionKey} ${turn.ref.turnId}`, turn.ref);
    for (const record of ledger.list()) {
      seen.set(`${record.sessionKey} ${record.turnId}`, { sessionKey: record.sessionKey, turnId: record.turnId });
    }
    return [...seen.values()].slice(0, MAX_LIVE_TURNS);
  };

  // ── kept records ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Sweep the records — of finished turns only, unless `includeRunning` (revoked, stop: everything goes). */
  const sweep = async (graceMs: number, why: string, includeRunning = false) => {
    const running = includeRunning
      ? new Set<number>()
      : new Set([...turns.values()].flatMap((turn) => (turn.pid === undefined ? [] : [turn.pid])));
    const result = await sweepOrphanClis(paths.run, {
      graceMs,
      exclude: running,
      hooks: sweepHooks,
      onError: (message) => log(`${why}: ${message}`),
    });
    if (result.ended.length > 0) log(`${why}: ended ${result.ended.length} CLI session(s) left running`);
    for (const record of result.cleared) {
      if (record.sessionKey && record.turnId) {
        reportTurnEnded({ sessionKey: record.sessionKey, turnId: record.turnId }, true);
      }
    }
    if (result.kept.length > 0) {
      log(`${why}: ${result.kept.length} CLI session(s) not confirmed gone; kept for the next try`);
      scheduleRetrySweep();
    }
    return result;
  };

  const scheduleRetrySweep = () => {
    if (finishing || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void sweep(timing.killGraceMs, 'sweep').catch((error) => log(`sweep: ${(error as Error).message}`));
    }, timing.orphanRetryMs);
    retryTimer.unref?.();
  };

  // ── data connections ─────────────────────────────────────────────────────────────────────────────────────────────

  const openChannel = async (frame: OpenChannelFrame) => {
    const turn: TurnState = {
      ref: { sessionKey: frame.sessionKey, turnId: frame.turnId },
      channelId: frame.channelId,
      blind: false,
      exited: false,
    };
    turns.set(frame.channelId, turn);
    const endTurn = () => {
      turns.delete(frame.channelId);
    };

    // C4: the data connection first — the one-time token is used now, the CLI is fetched after.
    const socket = new WebSocket(`${wsOrigin}/agent/channel/${encodeURIComponent(frame.channelId)}`, {
      headers: { authorization: `Bearer ${frame.token}` },
      maxPayload: DATA_MAX_PAYLOAD,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    const inner = webSocketFrameChannel(socket);
    channels.add(inner);
    writeState();

    // Frames that arrive before the executor takes over wait here, in order.
    const waiting: Frame[] = [];
    let waitingBytes = 0;
    let attached = false;
    const listeners: Array<(frame: Frame) => void> = [];
    inner.onFrame((received) => {
      if (attached) {
        for (const listener of listeners) listener(received);
        return;
      }
      waiting.push(received);
      waitingBytes += 'data' in received ? received.data.length : 64;
      if (waitingBytes > MAX_WAITING_FRAME_BYTES) {
        inner.send({ type: 'error', message: 'the node was still getting the CLI, and too much input waited for it' });
        inner.close('input backlog');
      }
    });
    inner.onClose((info) => {
      channels.delete(inner);
      writeState();
      if (!info.initiatedLocally) log(`channel ${frame.channelId} closed: ${info.reason}`);
      if (turn.pid === undefined && !turn.exited) {
        // Nothing ran on it, and nothing will: the turn is over, with nothing left behind.
        turn.exited = true;
        endTurn();
        reportTurnEnded(turn.ref, true);
      }
      // A CLI that runs is ended by the executor; its exit (seen in `send` below) reports the turn.
    });

    /** What the executor sees: the connection, with the turn's `exit` noted on its way out. */
    const executorChannel: FrameChannel = {
      send(out) {
        const delivered = inner.send(out);
        if (out.type === 'exit' && !turn.exited) {
          turn.exited = true;
          const cleared = out.cleared === true && !turn.blind;
          if (turn.pid !== undefined) {
            if (cleared) ledger.remove(turn.pid);
            else {
              log(
                `channel ${frame.channelId}: could not confirm CLI pid ${turn.pid}'s session gone; its record is kept`,
              );
              scheduleRetrySweep();
            }
          }
          endTurn();
          // The exit did not reach the main side on this connection: tell it over control.
          if (!delivered) reportTurnEnded(turn.ref, cleared);
        }
        return delivered;
      },
      onFrame: (listener) => {
        listeners.push(listener);
      },
      onClose: (listener) => inner.onClose(listener),
      close: (reason) => inner.close(reason),
      get isClosed() {
        return inner.isClosed;
      },
      get bufferedAmount() {
        return inner.bufferedAmount;
      },
    };

    let executable: string | undefined;
    try {
      executable = await options.cliCache.resolve(frame.sdkVersion, frame.cliVersion);
    } catch (error) {
      // The executor still takes the connection: it refuses the spawn, so the main side learns at once.
      log(
        `channel ${frame.channelId}: no CLI ${frame.cliVersion} for SDK ${frame.sdkVersion}: ${(error as Error).message}`,
      );
    }
    if (finishing || inner.isClosed) return;

    const onExecutorEvent = (event: NodeExecutorEvent) => {
      switch (event.type) {
        case 'spawned': {
          turn.pid = event.pid;
          // Recorded before the CLI's binary runs: the launch gate waits for this file.
          const startedAt = (options.processes?.startTime ?? processStartTime)(event.pid);
          try {
            if (!startedAt) throw new Error('its start time could not be read');
            ledger.record({
              pid: event.pid,
              startedAt,
              sessionKey: turn.ref.sessionKey,
              turnId: turn.ref.turnId,
              channelId: frame.channelId,
            });
          } catch (error) {
            const reason = (error as Error).message;
            log(`channel ${frame.channelId}: could not record CLI pid ${event.pid} (${reason}); not starting it`);
            inner.send({ type: 'error', message: `refused: could not record the CLI process (${reason})` });
            signalGroup(event.pid, 'SIGKILL');
            signalPids([event.pid], 'SIGKILL');
            return;
          }
          log(
            `channel ${frame.channelId}: CLI ${frame.cliVersion} started (pid ${event.pid}, turn ${turn.ref.turnId})`,
          );
          return;
        }
        case 'created-cwd':
          log(`channel ${frame.channelId}: made the working folder ${event.cwd} in the work root`);
          return;
        case 'cleanup-blind':
          turn.blind = true;
          log(
            `channel ${frame.channelId}: cleanup-blind — could not confirm CLI pid ${event.pid}'s session: ${event.reason}`,
          );
          return;
        case 'exited':
          log(`channel ${frame.channelId}: CLI pid ${event.pid} exited (${event.code ?? event.signal})`);
          return;
        case 'refused':
          log(`channel ${frame.channelId}: spawn refused: ${event.reason}`);
          return;
        case 'channel-lost':
          log(`channel ${frame.channelId}: lost (${event.reason}); ending CLI pid ${event.pid}`);
          return;
      }
    };

    serveProcessChannel(executorChannel, {
      baseEnv: executable
        ? { ...options.cliEnv, SOMA_AGENT_RUN_DIR: paths.run, SOMA_AGENT_CLI: executable }
        : options.cliEnv,
      resolveCli: (version) => (executable && version === frame.cliVersion ? gatePath : undefined),
      workRoot: credentials.workRoot,
      listSession: options.processes?.listSession,
      killGraceMs: timing.killGraceMs,
      onEvent: (event) => onExecutorEvent(event),
    });
    // Hand over what waited, in order, then let frames through as they come.
    setImmediate(() => {
      while (waiting.length > 0) {
        const next = waiting.shift() as Frame;
        for (const listener of listeners) listener(next);
      }
      attached = true;
    });
  };

  // ── control connection ───────────────────────────────────────────────────────────────────────────────────────────

  const scheduleReconnect = () => {
    if (finishing || reconnectTimer) return;
    const delay = reconnectDelay(attempt, {
      initialMs: timing.reconnectInitialMs,
      maxMs: timing.reconnectMaxMs,
      random: options.random,
    });
    attempt += 1;
    log(`control: disconnected${lastError ? ` (${lastError})` : ''}; reconnecting in ${delay} ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };

  /** G: the turns running now end after the grace, whatever happens to the connection meanwhile. */
  const endChannelsAfterGrace = () => {
    const doomed = [...channels];
    if (doomed.length === 0) return;
    log(`control connection lost: ${doomed.length} running turn(s) end in ${timing.controlLossGraceMs} ms`);
    const timer = setTimeout(() => {
      graceTimers.delete(timer);
      for (const channel of doomed) channel.close('control connection lost');
    }, timing.controlLossGraceMs);
    graceTimers.add(timer);
  };

  const connect = () => {
    if (finishing) return;
    setState('connecting');
    const socket = new WebSocket(`${wsOrigin}/agent/connect`, {
      maxPayload: MAX_CONTROL_FRAME_BYTES * 2,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    control = socket;
    let helloSent = false;
    let isAccepted = false;
    let lastHeard = Date.now();
    const send = (frame: ControlFrame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(encodeControlFrame(frame));
    };
    const abandon = (why: string) => {
      lastError = why;
      log(`control: ${why}`);
      send({ type: 'bye', reason: why.slice(0, 200) });
      socket.terminate();
    };
    const accept = () => {
      if (isAccepted) return;
      isAccepted = true;
      accepted = socket;
      attempt = 0;
      lastError = undefined;
      log(`online as ${credentials.nodeId} at ${credentials.url}`);
      setState('online');
      flushTurnEnded();
    };

    const heartbeat = setInterval(() => {
      if (Date.now() - lastHeard > timing.deadAfterMs) {
        abandon(`no answer from the main host for ${timing.deadAfterMs} ms`);
        return;
      }
      if (helloSent) send({ type: 'ping' });
    }, timing.pingIntervalMs);
    heartbeat.unref?.();

    socket.on('open', () => {
      lastHeard = Date.now();
    });
    socket.on('message', (raw) => {
      lastHeard = Date.now();
      let frame: ControlFrame;
      try {
        frame = decodeControlFrame(textOf(raw), 'main');
      } catch (error) {
        abandon(`protocol: ${(error as Error).message}`);
        return;
      }
      switch (frame.type) {
        case 'challenge':
          if (helloSent) return abandon('protocol: a second challenge');
          send(
            createNodeAuthFrame({ privateKey: credentials.privateKey, nodeId: credentials.nodeId, nonce: frame.nonce }),
          );
          send({
            type: 'hello',
            agentVersion: AGENT_VERSION,
            os: machine.os,
            arch: machine.arch,
            cores: machine.cores,
            memBytes: machine.memBytes,
            workRoot: credentials.workRoot,
            cliVersions: [
              ...new Set(options.cliCache.cached().flatMap((entry) => (entry.cliVersion ? [entry.cliVersion] : []))),
            ],
            liveTurns: liveTurns(),
          });
          helloSent = true;
          // The answer to this ping is the first sign the main side accepted the node.
          send({ type: 'ping' });
          return;
        case 'ping':
          if (!helloSent) return abandon('protocol: ping before the challenge');
          accept();
          send({ type: 'pong' });
          return;
        case 'pong':
          if (!helloSent) return abandon('protocol: pong before the challenge');
          accept();
          return;
        case 'open-channel':
          if (!helloSent) return abandon('protocol: open-channel before the challenge');
          accept();
          void openChannel(frame).catch((error) => log(`channel ${frame.channelId}: ${(error as Error).message}`));
          return;
        case 'revoked':
          log('the main host revoked this node: ending every CLI and deleting the credentials');
          void finish(EXIT_REVOKED, { revoked: true });
          return;
        case 'bye':
          lastError = frame.reason;
          log(`the main host closed the connection: ${frame.reason}`);
          socket.close(1000);
          return;
      }
    });
    socket.on('error', (error) => {
      lastError = error.message;
    });
    socket.on('close', () => {
      clearInterval(heartbeat);
      if (control === socket) control = undefined;
      if (accepted === socket) accepted = undefined;
      if (finishing) return;
      if (isAccepted) endChannelsAfterGrace();
      setState('offline');
      scheduleReconnect();
    });
  };

  // ── stop ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  const finish = (code: number, how: { revoked?: boolean } = {}): Promise<number> => {
    if (finishing$) return finishing$;
    finishing = true;
    finishing$ = (async () => {
      try {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (retryTimer) clearTimeout(retryTimer);
        for (const timer of graceTimers) clearTimeout(timer);
        graceTimers.clear();
        const reason = how.revoked ? 'node revoked' : 'agent stopping';
        for (const channel of [...channels]) channel.close(reason);
        if (how.revoked) {
          // C7: no grace — every recorded CLI session is ended now.
          await sweep(0, 'revoked', true).catch((error) => log(`revoked: ${(error as Error).message}`));
        }
        // The executors end their trees (SIGTERM, then SIGKILL after the grace); their exits clear the records.
        const deadline = Date.now() + timing.killGraceMs + STOP_BACKSTOP_MS;
        while (Date.now() < deadline && (turns.size > 0 || ledger.list().length > 0)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (ledger.list().length > 0) {
          log(`stop: ${ledger.list().length} CLI(s) still recorded after the grace; ending them by pid`);
          await sweep(0, 'stop', true).catch((error) => log(`stop: ${(error as Error).message}`));
        }
        if (!how.revoked) flushTurnEnded();
        if (control) {
          try {
            if (control.readyState === WebSocket.OPEN) control.send(encodeControlFrame({ type: 'bye', reason }));
            control.close(1000);
          } catch {
            control.terminate();
          }
        }
      } catch (error) {
        log(`stopping: ${(error as Error).message}`);
      } finally {
        try {
          if (how.revoked) deleteCredentials(paths);
        } catch (error) {
          log(`could not delete the credentials: ${(error as Error).message}`);
        }
        setState(how.revoked ? 'revoked' : 'stopped');
        lock?.release();
        lock = undefined;
        control?.terminate();
        resolveDone(code);
      }
      return code;
    })();
    return finishing$;
  };

  // ── start ────────────────────────────────────────────────────────────────────────────────────────────────────────

  (async () => {
    try {
      makeOwnedDir(paths, 'run', 0o700);
      lock = acquireAgentLock(paths.run);
    } catch (error) {
      log((error as Error).message);
      finishing = true;
      resolveDone(error instanceof AgentLockError ? EXIT_ALREADY_RUNNING : EXIT_FAILURE);
      return;
    }
    setState('starting');
    makeOwnedDir(paths, 'cli', 0o700);
    writeOwnedFile(paths, `run/${GATE_NAME}`, GATE_SCRIPT, 0o700);
    // Before anything destructive: is the lock still this agent's (two agents taking a stale lock over at once)?
    if (!lock.held()) {
      log('another soma-agent took this agent home over; stopping');
      lock = undefined;
      finishing = true;
      resolveDone(EXIT_ALREADY_RUNNING);
      return;
    }
    await sweep(timing.killGraceMs, 'startup');
    if (finishing) return;
    connect();
  })().catch((error) => {
    log(`cannot start: ${(error as Error).message}`);
    void finish(EXIT_FAILURE);
  });

  return {
    done,
    stop: () => (finishing && !finishing$ ? done : finish(EXIT_OK)),
    status: () => ({ connection: state, since, channels: channels.size, ...(lastError ? { lastError } : {}) }),
  };
}
