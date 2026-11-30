/**
 * The running node agent (#1528, ADR 0004 §2, .prd/42 §3 · §8). It only ever dials out — no port is opened here:
 *
 *   control  `wss://<main>/agent/connect`, one at a time, kept up for the agent's life:
 *            challenge → auth (Ed25519 over `nodeId|nonce|ts`) → hello → ping/pong. The main side's first frame after
 *            hello (pong, ping, open-channel) means it accepted the node: the agent is `online` and its reconnect
 *            back-off starts again from the first step.
 *   data     `wss://<main>/agent/channel/<channelId>`, one per turn, when the main side sends `open-channel`: the agent
 *            first makes sure it has the CLI that SDK version pins (`cli-cache.ts`), then dials with the channel's
 *            one-time token and serves the channel with the RN-1 executor (`serveProcessChannel`) — the RN-1 frames,
 *            unchanged, one CLI per channel.
 *
 * What it guarantees:
 * - reconnect with back-off (1 s → 60 s, jitter) after any loss, until stopped or revoked;
 * - a lost control connection ends, after `controlLossGraceMs`, every CLI that was running when it was lost — the
 *   main side ends those turns too (a main restart ends them anyway). A reconnect does not save them;
 * - `revoked`: every CLI ended, the credentials deleted, the agent stops with {@link EXIT_REVOKED} and does not come
 *   back (launchd keeps it alive only while the credentials exist);
 * - every CLI is recorded with its start time while it runs; at startup the CLIs a previous agent left running are
 *   ended first (`cli-processes.ts`), and only one agent runs per agent home;
 * - on stop (SIGTERM from launchd), every CLI is ended before the agent exits.
 */
import { type FrameChannel, serveProcessChannel, webSocketFrameChannel } from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  MAX_CONTROL_FRAME_BYTES,
  type OpenChannelFrame,
} from '@soma/remote-node/control-frames';
import { createNodeAuthFrame } from '@soma/remote-node/node-auth';
import WebSocket from 'ws';
import { RECONNECT_INITIAL_MS, RECONNECT_MAX_MS, reconnectDelay } from './backoff';
import type { CliCache } from './cli-cache';
import {
  AgentLockError,
  acquireAgentLock,
  createCliProcessLedger,
  processStartTime,
  sweepOrphanClis,
} from './cli-processes';
import { deleteCredentials, type NodeCredentials } from './credentials';
import { EXIT_ALREADY_RUNNING, EXIT_FAILURE, EXIT_OK, EXIT_REVOKED } from './exit-codes';
import { writeFileAtomic } from './fs-util';
import { type MachineInfo, machineInfo } from './machine';
import type { AgentPaths } from './paths';
import { AGENT_VERSION } from './version';

export interface AgentTiming {
  readonly reconnectInitialMs: number;
  readonly reconnectMaxMs: number;
  /** How often the agent pings the main side on the control connection. */
  readonly pingIntervalMs: number;
  /** Hearing nothing on the control connection for this long ends it (and a reconnect follows). */
  readonly deadAfterMs: number;
  /** How long the CLIs that were running when the control connection was lost keep running. */
  readonly controlLossGraceMs: number;
  /** SIGTERM → SIGKILL grace when a CLI tree is ended. */
  readonly killGraceMs: number;
}

export const DEFAULT_AGENT_TIMING: AgentTiming = {
  reconnectInitialMs: RECONNECT_INITIAL_MS,
  reconnectMaxMs: RECONNECT_MAX_MS,
  pingIntervalMs: 15_000,
  deadAfterMs: 45_000,
  controlLossGraceMs: 10_000,
  killGraceMs: 3_000,
};

/** The largest frame a data channel takes from the main side (a spawn frame carries the CLI's whole argument list). */
const DATA_MAX_PAYLOAD = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** On stop, how long past the kill grace the agent waits for its CLIs' exits before ending what is left by pid. */
const STOP_BACKSTOP_MS = 5_000;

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

export function startAgent(options: AgentOptions): RunningAgent {
  const timing: AgentTiming = { ...DEFAULT_AGENT_TIMING, ...options.timing };
  const { paths, credentials } = options;
  const log = options.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const machine = options.machine ?? machineInfo();
  const ledger = createCliProcessLedger(paths.run);
  const wsOrigin = webSocketOrigin(credentials.url);
  const processStartedAt = processStartTime(process.pid) ?? '';

  let state: ConnectionState = 'starting';
  let since = new Date().toISOString();
  let lastError: string | undefined;
  let finishing = false;
  let attempt = 0;
  /** Bumped when a control connection opens or is lost: a channel asked for on a lost connection is not opened. */
  let generation = 0;
  let control: WebSocket | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseLock: (() => void) | undefined;
  const channels = new Set<FrameChannel>();
  const graceTimers = new Set<ReturnType<typeof setTimeout>>();

  let resolveDone: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let finishing$: Promise<number> | undefined;

  const writeState = () => {
    if (!releaseLock) return; // Only the agent that holds the home reports for it.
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
      writeFileAtomic(paths.state, `${JSON.stringify(file, null, 2)}\n`, 0o600);
    } catch (error) {
      log(`cannot write ${paths.state}: ${(error as Error).message}`);
    }
  };

  const setState = (next: ConnectionState, error?: string) => {
    if (error !== undefined) lastError = error;
    if (next !== state) {
      state = next;
      since = new Date().toISOString();
    }
    writeState();
  };

  // ── data channels ────────────────────────────────────────────────────────────────────────────────────────────────

  const openChannel = async (frame: OpenChannelFrame) => {
    const askedOn = generation;
    let executable: string | undefined;
    try {
      executable = await options.cliCache.resolve(frame.sdkVersion, frame.cliVersion);
    } catch (error) {
      // The channel is still opened: the executor refuses the spawn, so the main side learns at once.
      log(
        `channel ${frame.channelId}: no CLI ${frame.cliVersion} for SDK ${frame.sdkVersion}: ${(error as Error).message}`,
      );
    }
    if (finishing) return;
    if (askedOn !== generation) {
      // The connection that asked is gone, and the main side ended that turn with it.
      log(`channel ${frame.channelId}: not opened — the control connection that asked for it was lost`);
      return;
    }
    const socket = new WebSocket(`${wsOrigin}/agent/channel/${encodeURIComponent(frame.channelId)}`, {
      headers: { authorization: `Bearer ${frame.token}` },
      maxPayload: DATA_MAX_PAYLOAD,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    const channel = webSocketFrameChannel(socket);
    channels.add(channel);
    writeState();
    channel.onClose((info) => {
      channels.delete(channel);
      writeState();
      if (!info.initiatedLocally) log(`channel ${frame.channelId} closed: ${info.reason}`);
    });
    serveProcessChannel(channel, {
      baseEnv: options.cliEnv,
      resolveCli: (version) => (executable && version === frame.cliVersion ? executable : undefined),
      killGraceMs: timing.killGraceMs,
      onEvent: (event) => {
        switch (event.type) {
          case 'spawned':
            ledger.record({
              pid: event.pid,
              startedAt: processStartTime(event.pid) ?? '',
              turnId: event.turnId,
              channelId: frame.channelId,
            });
            log(`channel ${frame.channelId}: CLI ${frame.cliVersion} started (pid ${event.pid}, turn ${event.turnId})`);
            return;
          case 'exited':
            ledger.remove(event.pid);
            log(`channel ${frame.channelId}: CLI pid ${event.pid} exited (${event.code ?? event.signal})`);
            return;
          case 'refused':
            log(`channel ${frame.channelId}: spawn refused: ${event.reason}`);
            return;
          case 'channel-lost':
            log(`channel ${frame.channelId}: lost (${event.reason}); ending CLI pid ${event.pid}`);
            return;
        }
      },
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

  /** The CLIs running now end after the grace, whatever happens to the connection meanwhile. */
  const endChannelsAfterGrace = () => {
    const doomed = [...channels];
    if (doomed.length === 0) return;
    log(`control connection lost: ${doomed.length} running CLI(s) end in ${timing.controlLossGraceMs} ms`);
    const timer = setTimeout(() => {
      graceTimers.delete(timer);
      for (const channel of doomed) channel.close('control connection lost');
    }, timing.controlLossGraceMs);
    graceTimers.add(timer);
  };

  const connect = () => {
    if (finishing) return;
    generation += 1;
    setState('connecting');
    const socket = new WebSocket(`${wsOrigin}/agent/connect`, {
      maxPayload: MAX_CONTROL_FRAME_BYTES * 2,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    control = socket;
    let helloSent = false;
    let accepted = false;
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
      if (accepted) return;
      accepted = true;
      attempt = 0;
      lastError = undefined;
      log(`online as ${credentials.nodeId} at ${credentials.url}`);
      setState('online');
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
      generation += 1;
      clearInterval(heartbeat);
      if (control === socket) control = undefined;
      if (finishing) return;
      if (accepted) endChannelsAfterGrace();
      setState('offline');
      scheduleReconnect();
    });
  };

  // ── stop ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  const finish = (code: number, how: { revoked?: boolean } = {}): Promise<number> => {
    if (finishing$) return finishing$;
    finishing = true;
    finishing$ = (async () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      for (const timer of graceTimers) clearTimeout(timer);
      graceTimers.clear();
      const reason = how.revoked ? 'node revoked' : 'agent stopping';
      for (const channel of [...channels]) channel.close(reason);
      if (control) {
        try {
          if (control.readyState === WebSocket.OPEN) control.send(encodeControlFrame({ type: 'bye', reason }));
          control.close(1000);
        } catch {
          control.terminate();
        }
      }
      // The executors end their trees (SIGTERM, then SIGKILL after the grace) and their 'exited' clears the ledger.
      // What is still recorded well after that (a stuck executor) is ended by pid, as at startup.
      const deadline = Date.now() + timing.killGraceMs + STOP_BACKSTOP_MS;
      while (Date.now() < deadline && ledger.list().length > 0) await new Promise((r) => setTimeout(r, 25));
      const left = ledger.list();
      if (left.length > 0) {
        log(`stop: ${left.length} CLI(s) still recorded after the grace; ending them by pid`);
        await sweepOrphanClis(paths.run, { graceMs: 0 });
      }
      if (how.revoked) deleteCredentials(paths);
      setState(how.revoked ? 'revoked' : 'stopped');
      releaseLock?.();
      releaseLock = undefined;
      control?.terminate();
      resolveDone(code);
      return code;
    })();
    return finishing$;
  };

  // ── start ────────────────────────────────────────────────────────────────────────────────────────────────────────

  (async () => {
    try {
      releaseLock = acquireAgentLock(paths.run);
    } catch (error) {
      log((error as Error).message);
      finishing = true;
      resolveDone(error instanceof AgentLockError ? EXIT_ALREADY_RUNNING : EXIT_FAILURE);
      return;
    }
    setState('starting');
    const swept = await sweepOrphanClis(paths.run, { graceMs: timing.killGraceMs });
    if (swept.ended.length > 0) log(`ended ${swept.ended.length} CLI(s) a previous agent left running`);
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
