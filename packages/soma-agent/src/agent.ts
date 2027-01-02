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
 *            life), then makes sure it has the CLI that SDK version pins (`cli-cache.ts`) and that nothing of an earlier
 *            turn of that session still runs here; frames the main side sends meanwhile wait, in order, until the RN-1
 *            executor (`serveProcessChannel`) takes the connection over —
 *            bounded by the bytes they took on the wire and by their number, a second `spawn` refused before it is
 *            kept, and handed over only while the connection is still good (open, and its control not lost).
 *
 * What it guarantees:
 * - reconnect with back-off (1 s → 60 s, jitter) after any loss, until stopped or revoked;
 * - control lost: every turn whose CLI runs then ends after the grace G ({@link CONTROL_LOSS_GRACE_MS}) — the main
 *   side fails those turns within G too; a reconnect does not save them. A turn whose CLI has not started is closed at
 *   once and starts none;
 * - RN-10b (#1676, A52): a turn whose `open-channel` carried `resume` runs on a resumable turn link instead
 *   (`@soma/remote-node/turn-link`): when its connection goes — with control or alone — its CLI keeps running for the
 *   window ({@link AgentTiming.resumeWindowMs}), and the agent re-attaches it (`turn-resume.ts`: `resume-turn` on the
 *   accepted control connection, the granted one-time token, the link's resume exchange). Nothing it sent or was sent is
 *   lost or taken twice; past the window, or when the main side refuses, the turn ends as any lost turn does. Its
 *   `turn-ended` waits until its link is done (what the main side must still get goes first);
 * - the node decides a turn's `cleared` once (the executor's answer, and nothing the agent could not see), and the
 *   `exit` on the data connection, the record and `turn-ended` all carry that one answer;
 * - every turn's final result — and a later confirmation that its CLI session is gone — is reported over control as
 *   `turn-ended {sessionKey, turnId, cleared}` (idempotent; how the data connection closed proves nothing), kept on
 *   disk before the CLI's record goes (`turn-reports.ts`), and sent again after every accepted auth — of this agent or
 *   the next one — until the main side answers `turn-ended-ack`. `hello.liveTurns` lists the turns whose CLI session is
 *   not yet confirmed gone;
 * - `revoked`: no grace — every CLI session is ended at once, the credentials deleted, the agent stops with
 *   {@link EXIT_REVOKED} and does not come back (launchd keeps it alive only while the credentials exist);
 * - every turn is on disk (`preparing`: session key, turn id) before its data connection opens — a turn the agent
 *   cannot write down gets no data connection — and every CLI is recorded (pid + start time, its turn marker and
 *   start) under that turn's own run id before its binary runs: a launch gate holds the exec until its own run's
 *   record names its own pid, and a CLI that cannot be recorded never runs. A record goes only once the turn's result
 *   is kept and, for a CLI that ran, its processes are confirmed gone. At startup the turns a previous agent left are
 *   ended first: one still `preparing` never ran a CLI and is reported `cleared: true` (an agent killed while it
 *   fetched the CLI); the others are judged as the executor judges a turn's end (`cli-processes.ts`), and one it cannot
 *   confirm is reported `cleared: false` and kept. Only one agent runs per agent home, and only in a home that is the
 *   agent's own (`ownership.ts`) — checked again once the lock is held, since `uninstall` removes under that lock;
 * - on stop (SIGTERM from launchd), every CLI is ended before the agent exits;
 * - a turn whose spawn carries a turn token (#1531) gets its LLM and git through the agent's loopback turn proxy
 *   (`turn-proxy.ts`, 127.0.0.1 only): its CLI's env points there, and the proxy's requests and the main side's answers
 *   ride the turn's data connection as `api` and `rpc` frames. The token opens nothing once the connection is gone.
 *   Its relayed MCP servers (`soma-agent mcp-relay`, #1532) reach the main side the same way (`mcp` frames), and the
 *   main side's file bridge reads files of the turn's folder only (`rpc` `file-read`).
 * - RN-10a (#1675) — an `update` offer is taken only with no turn live (none here, none recorded on disk): else
 *   `update-deferred`. The bundle is fetched, checked and put in place by `self-update.ts` (an `open-channel` before the
 *   swap cancels it — `update-deferred` — and the turn runs); once in place the agent answers `updating` and stops with
 *   {@link EXIT_UPDATE_RESTART} (its service, or `restart.ts`, starts the new bundle). A bundle on trial passes at its
 *   first acceptance; one not accepted by its deadline puts the previous bundle back and stops the same way. A rollback
 *   is reported once, after the next acceptance (`update-failed`);
 * - the node profile (#1533): before the CLI starts, the turn's plugin bundles (by content hash — its cache, or fetched
 *   with `rpc` `profile-read` and checked), an empty project config root of the turn's own (gone with its connection)
 *   and the turn's uploads are made here (`node-profile.ts`); the CLI's arguments get the node's paths for them. A
 *   profile that cannot be made refuses the spawn.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import {
  type FrameChannel,
  serveProcessChannel,
  webSocketFrameChannel,
  webSocketMessageChannel,
} from '@soma/remote-node';
import {
  type ControlFrame,
  decodeControlFrame,
  encodeControlFrame,
  MAX_CONTROL_FRAME_BYTES,
  MAX_CONTROL_PATH_FACTS_PATHS,
  MAX_LIVE_TURNS,
  type OpenChannelFrame,
  type PathFactsFrame,
  type TurnRef,
  type UpdateFailureReason,
  type UpdateFrame,
} from '@soma/remote-node/control-frames';
import { type Frame, fromWireData, isTurnChannelFrame, type RpcFrame } from '@soma/remote-node/frames';
import { createNodeAuthFrame } from '@soma/remote-node/node-auth';
import type { NodeExecutorEvent } from '@soma/remote-node/node-executor';
import { decodePathFactsQuery } from '@soma/remote-node/path-facts';
import { type ProcessRow, signalGroup, signalPids } from '@soma/remote-node/process-tree';
import { createTurnLink, decodeLinkMessage, RESUME_WINDOW_MS } from '@soma/remote-node/turn-link';
import WebSocket from 'ws';
import {
  RECONNECT_INITIAL_MS,
  RECONNECT_MAX_MS,
  RECONNECT_SOON_MS,
  RECONNECT_SOON_STEP_MS,
  reconnectDelay,
  refusedByMainHost,
} from './backoff';
import { checkNodeCheckout, type NodeCheckoutTarget, protectedLinkTargets } from './checkout';
import type { CliCache } from './cli-cache';
import {
  type AgentLock,
  AgentLockError,
  acquireAgentLock,
  createCliProcessLedger,
  newRunId,
  processStartTime,
  type SeenRun,
  SWEEP_KILL_GRACE_MS,
  sweepOrphanClis,
  type UnreadableRecord,
} from './cli-processes';
import { deleteCredentials, type NodeCredentials } from './credentials';
import { EXIT_ALREADY_RUNNING, EXIT_FAILURE, EXIT_OK, EXIT_REVOKED, EXIT_UPDATE_RESTART } from './exit-codes';
import { makeDir, writeFileAtomic } from './fs-util';
import { type MachineInfo, machineInfo } from './machine';
import { overlapping, pathLinkFolders, runnablePath, TURN_TEMP_ROOTS } from './node-env';
import { materializeProfile, type ProfileReadKind, programFolders } from './node-profile';
import { createNodeReadServer } from './node-reads';
import { AgentHomeError, requireAgentHome } from './ownership';
import { answerPathFacts } from './path-facts';
import { type AgentPaths, agentHomeOf } from './paths';
import type { UpdateOutcome } from './self-update';
import { cliConfigDir, withTurnMirror } from './turn-mirror';
import { createTurnProcessHost, nodeTurnProcessDeps, type TurnProcessDeps } from './turn-processes';
import { startTurnProxy, type TurnHandle, type TurnProxy } from './turn-proxy';
import { createTurnReportStore } from './turn-reports';
import { createTurnResumer, RESUME_ANSWER_TIMEOUT_MS, RESUME_RETRY_MS } from './turn-resume';
import { AGENT_VERSION } from './version';

/** G: how long the turns running when control is lost keep running (ms) — the main side fails them within it too. */
export const CONTROL_LOSS_GRACE_MS = 10_000;

export interface AgentTiming {
  readonly reconnectInitialMs: number;
  readonly reconnectMaxMs: number;
  /** How long after an accepted connection was lost the agent looks again at this step, without backing off. */
  readonly reconnectSoonMs: number;
  readonly reconnectSoonStepMs: number;
  /** How often the agent pings the main side on the control connection. */
  readonly pingIntervalMs: number;
  /** Hearing nothing on the control connection for this long ends it (and a reconnect follows). */
  readonly deadAfterMs: number;
  /** An open control connection on which the main side has not taken this node by then ends (and a reconnect follows). */
  readonly acceptWithinMs: number;
  /** G — see {@link CONTROL_LOSS_GRACE_MS}. */
  readonly controlLossGraceMs: number;
  /** SIGTERM → SIGKILL grace when a CLI tree is ended. */
  readonly killGraceMs: number;
  /** How long after a CLI session could not be confirmed gone it is swept again. */
  readonly orphanRetryMs: number;
  /**
   * The longest a sweep may take to end one recorded turn's processes (ms): what outlives SIGKILL is signalled again
   * each round until then, and the turn is left unconfirmed. Default `turn-end`'s DEFAULT_CLEANUP_DEADLINE_MS.
   */
  readonly cleanupDeadlineMs?: number;
  /** RN-10b — how long a resumable turn whose connection was lost keeps its CLI running, waiting to be re-attached. */
  readonly resumeWindowMs: number;
  /** RN-10b — how long a `resume-turn` may go unanswered before the control connection is taken for dead. */
  readonly resumeAnswerMs: number;
  /** RN-10b — the pause before a turn whose new connection failed is asked back again. */
  readonly resumeRetryMs: number;
  /** How long a turn waits, behind its data connection, for the CLI of an earlier turn of its session; then it is refused. */
  readonly earlierTurnWaitMs: number;
  /** How often it looks meanwhile: this at first, ten times as long after a minute and a half. */
  readonly earlierTurnLookMs: number;
}

export const DEFAULT_AGENT_TIMING: AgentTiming = {
  reconnectInitialMs: RECONNECT_INITIAL_MS,
  reconnectMaxMs: RECONNECT_MAX_MS,
  reconnectSoonMs: RECONNECT_SOON_MS,
  reconnectSoonStepMs: RECONNECT_SOON_STEP_MS,
  pingIntervalMs: 15_000,
  deadAfterMs: 45_000,
  acceptWithinMs: 15_000,
  controlLossGraceMs: CONTROL_LOSS_GRACE_MS,
  killGraceMs: SWEEP_KILL_GRACE_MS,
  orphanRetryMs: 30_000,
  resumeWindowMs: RESUME_WINDOW_MS,
  resumeAnswerMs: RESUME_ANSWER_TIMEOUT_MS,
  resumeRetryMs: RESUME_RETRY_MS,
  earlierTurnWaitMs: 10 * 60_000,
  earlierTurnLookMs: 100,
};

/** The largest frame a data connection takes from the main side (a spawn frame carries the CLI's whole argument list). */
const DATA_MAX_PAYLOAD = 16 * 1024 * 1024;
/** The most a turn's inbound frames may hold while its CLI is being fetched: bytes as they came off the wire … */
export const MAX_WAITING_FRAME_BYTES = 16 * 1024 * 1024;
/** … and frames. */
export const MAX_WAITING_FRAMES = 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** #1533 — how long one `profile-read` answer may take (a piece of a plugin bundle or an upload). */
const PROFILE_READ_TIMEOUT_MS = 60_000;
/**
 * #1533 — the profile's call ids start here: the turn proxy numbers its git calls from 1 on the same connection, and an
 * answer goes to the caller that owns its id.
 */
const PROFILE_CALL_FIRST_ID = 0x40000000;
/** On stop, how long past the kill grace the agent waits for its CLIs' exits before ending what is left by pid. */
const STOP_BACKSTOP_MS = 5_000;
/** RN-9 (#1540) — control `path-facts` questions read at once; past it, `busy` (each slot frees when its read settles). */
const CONTROL_FACTS_AT_ONCE = 4;
/** RN-9 — how long a control `path-facts` answer may take before it is given up (`path-facts-failed`). */
const CONTROL_FACTS_TIMEOUT_MS = 20_000;
/** The launch gate, in the run folder: holds a CLI's exec until the agent has recorded the process. */
const GATE_NAME = 'launch-gate.sh';
const GATE_SCRIPT = `#!/bin/sh
# soma-agent launch gate (#1528): the CLI runs only once the agent has recorded this process (pid + start time) in
# this turn's own record — never on another record, an earlier turn's naming the same pid included.
rec="$SOMA_AGENT_RUN_DIR/turn-$SOMA_AGENT_RUN_ID.json"
run="$SOMA_AGENT_RUN_ID"
cli="$SOMA_AGENT_CLI"
unset SOMA_AGENT_RUN_DIR SOMA_AGENT_RUN_ID SOMA_AGENT_CLI
case "$run" in
  ''|*[!0-9a-f]*)
    echo "soma-agent: no run id for this CLI process; not starting it" >&2
    exit 70
    ;;
esac
n=0
while :; do
  line=
  if [ -f "$rec" ]; then
    IFS= read -r line < "$rec" || :
  fi
  case "$line" in
    *'"pid":'$$,*) exec "$cli" "$@" ;;
  esac
  n=$((n + 1))
  if [ "$n" -gt 3000 ]; then
    echo "soma-agent: this CLI process was never recorded; not starting it" >&2
    exit 70
  fi
  sleep 0.01
done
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
  /** Review R1 of #1616 — the sha256 of the bundle this agent was started from (the installer tells an old one). */
  readonly bundleSha256?: string;
}

/** How the agent lists processes and sessions (tests replace them; the default is `ps` and the OS's session ids). */
export interface AgentProcessHooks {
  readonly table?: () => Promise<ProcessRow[]>;
  readonly listSession?: (sid: number) => Promise<number[]>;
  /** Same-user processes holding a turn marker (default `markedProcesses`). */
  readonly findMarked?: (name: string, value: string, since: number) => Promise<number[]>;
  /** How the sweep signals a process (default `kill`). */
  readonly signal?: (pid: number, signal: NodeJS.Signals) => void;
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
  /**
   * #1532 — how to run this agent's own program (`[node, script]`): a turn's CLI starts `soma-agent mcp-relay <id>`
   * for a relayed MCP server, and the turn proxy puts a `soma-agent` that runs this on the turn's PATH. Absent: no
   * relay can start on this node (the CLI reports the server failed; nothing else changes).
   */
  readonly selfCommand?: readonly string[];
  /** RN-6 — how a turn's processes are read and signalled (tests); default this node's `ps`, `vm_stat` and signals. */
  readonly turnProcesses?: TurnProcessDeps;
  /** The sha256 of the bundle this agent runs, reported in `state.json` (review R1 of #1616). */
  readonly bundleSha256?: string;
  /** RN-10a (#1675) — its own update (absent: offers are answered `not-installed`). */
  readonly selfUpdate?: AgentSelfUpdate;
}

/**
 * RN-10a (#1675) — the agent's own update (`self-update.ts` behind it; tests stand in). Absent: an `update` offer is
 * answered `update-failed {reason: not-installed}`.
 */
export interface AgentSelfUpdate {
  /** Fetch, check and put the offered bundle in place; `signal` (a turn came) cancels it before the swap. */
  apply(offer: UpdateFrame, signal: AbortSignal): Promise<UpdateOutcome>;
  /** This run is a bundle on trial: the main host must accept it by then (ms since the epoch). */
  readonly trialDeadlineAt?: number;
  /** The main host accepted this agent: a trial of its bundle passes. */
  accepted(): void;
  /** The trial's deadline passed with no acceptance: put the previous bundle back. True when it did. */
  rollback(): boolean;
  /** A failed update the main host has not been told of (a rollback) — taken once. */
  takeReport(): { readonly version: string; readonly reason: UpdateFailureReason } | undefined;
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

/** The size of a message as it came off the wire (a fragmented one arrives as a list of buffers). */
function wireBytes(raw: WebSocket.RawData): number {
  if (Buffer.isBuffer(raw)) return raw.length;
  if (Array.isArray(raw)) return raw.reduce((sum, part) => sum + part.length, 0);
  return raw.byteLength;
}

/** One turn on this node: its data connection and what is known of its CLI. */
interface TurnState {
  readonly ref: TurnRef;
  /** This turn on this node: what names its record on disk (`cli-processes.ts`). */
  readonly runId: string;
  readonly channelId: string;
  readonly channel: FrameChannel;
  pid?: number;
  /** The executor could not see all of the cleanup: the CLI session is not confirmed gone. */
  blind: boolean;
  /** Control was lost before this turn's CLI started: it takes no spawn. */
  noSpawn: boolean;
  /** The turn marker and when the CLI started (from the executor's `spawned`) — kept with the turn's result. */
  marker?: string;
  since?: number;
  /** RN-6 — the CLI's start time as recorded (with `pid`, its identity), and whether it has exited. */
  startedAt?: string;
  cliExited?: boolean;
  /** The node's one answer on the turn's end — undefined while it is not over. */
  cleared?: boolean;
  /** RN-10b — its channel is a resumable turn link (its `open-channel` carried `resume`). */
  readonly resumable: boolean;
  /** Whether it waits for an earlier turn of its session, and for its connection if that goes meanwhile. */
  waits?: () => boolean;
}

/** Whether there is a process of that pid; one nobody may ask about is there. No `ps`: this is asked of hundreds. */
function isThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function startAgent(options: AgentOptions): RunningAgent {
  const timing: AgentTiming = { ...DEFAULT_AGENT_TIMING, ...options.timing };
  const { paths, credentials } = options;
  // Bot review of #1564 at 718a1319 (P1) — the CLI runs programs by name outside the sandbox: its PATH holds no folder a
  // turn writes (the work root, the temp folders an owner's sandbox-off turn writes, relative entries).
  const cliEnv: Readonly<Record<string, string>> = (() => {
    const PATH = runnablePath(options.cliEnv.PATH, [
      ...(credentials.workRoot ? [credentials.workRoot] : []),
      ...TURN_TEMP_ROOTS,
    ]);
    return PATH === undefined ? options.cliEnv : { ...options.cliEnv, PATH };
  })();
  const log = options.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  /** RN-6 — this node's process readers, made on the first turn (one capacity reader: its CPU is a change between reads). */
  let processDeps: TurnProcessDeps | undefined;
  const turnProcessDeps = () => {
    processDeps ??= options.turnProcesses ?? nodeTurnProcessDeps(credentials.nodeId);
    return processDeps;
  };
  const machine = options.machine ?? machineInfo();
  const ledger = createCliProcessLedger(paths.run);
  const reports = createTurnReportStore(paths.run);
  const hooks = options.processes ?? {};
  const wsOrigin = webSocketOrigin(credentials.url);
  const processStartedAt = processStartTime(process.pid) ?? '';
  const gatePath = `${paths.run}/${GATE_NAME}`;
  // RN-9 (#1540, D6) — a card's chosen checkout, checked on this disk (`checkout.ts`): at each spawn, and before each
  // read of it (`node-reads.ts` — the 변경점 of a checkout card).
  const checkCheckout = (checkout: NodeCheckoutTarget) =>
    checkNodeCheckout(checkout, {
      ...(cliEnv.HOME ? { home: cliEnv.HOME } : {}),
      agentHome: paths.home,
      ...(credentials.workRoot ? { workRoot: credentials.workRoot } : {}),
      // Review R3 R3 — the checkout's configured programs are looked up in the CLI's PATH.
      ...(cliEnv.PATH !== undefined ? { programPath: cliEnv.PATH } : {}),
    });
  const sweepHooks = {
    table: hooks.table,
    listSession: hooks.listSession,
    findMarked: hooks.findMarked,
    signal: hooks.signal,
    startTime: hooks.startTime,
  };

  let state: ConnectionState = 'starting';
  let since = new Date().toISOString();
  let lastError: string | undefined;
  let finishing = false;
  let attempt = 0;
  /** When the accepted control connection was lost; unset while there is one. */
  let lostAt: number | undefined;
  let control: WebSocket | undefined;
  /** The control connection the main side accepted (turn-ended goes only there). */
  let accepted: WebSocket | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** RN-10a — the update under way: cancelled by a turn until it is `committed` (the bundle swapped in). */
  let update: { readonly version: string; readonly controller: AbortController; committed: boolean } | undefined;
  /** RN-10a — the main host accepted this agent at least once (a trial passes then). */
  let everAccepted = false;
  let trialTimer: ReturnType<typeof setTimeout> | undefined;
  let lock: AgentLock | undefined;
  const channels = new Set<FrameChannel>();
  const turns = new Map<string, TurnState>();
  /** The loopback turn proxy, started with the first turn and kept for the agent's life. */
  let turnProxy: Promise<TurnProxy> | undefined;
  const ensureTurnProxy = (): Promise<TurnProxy> => {
    turnProxy ??= startTurnProxy({
      runDir: paths.run,
      log,
      ...(options.selfCommand ? { selfCommand: options.selfCommand } : {}),
      // #1534 — `path-facts` answers the home the turns' CLIs expand `~` with: their env's — and (review round 1 of
      // #1564) this agent's own home, which the main side keeps every node turn out of.
      ...(cliEnv.HOME ? { home: cliEnv.HOME } : {}),
      agentHome: agentHomeOf(paths),
    }).catch((error: Error) => {
      turnProxy = undefined;
      throw error;
    });
    return turnProxy;
  };
  const graceTimers = new Set<ReturnType<typeof setTimeout>>();
  /**
   * turn-ended frames the main side has not acknowledged, by `sessionKey turnId` (a later report for the same turn
   * replaces one), with the control connection each was last sent on — the in-memory side of `turn-reports.ts`.
   */
  const pendingEnds = new Map<string, { ref: TurnRef; cleared: boolean; sentOn?: WebSocket }>();
  /** RN-10b — each resumable turn's byte counter, so a re-attached connection counts its messages too. */
  const resumeBytes = new Map<string, (raw: WebSocket.RawData) => void>();
  /** RN-10b — the resumable turns' links, re-attached when their connection goes (`turn-resume.ts`). */
  const resumer = createTurnResumer({
    send: (frame) => {
      const socket = accepted;
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(encodeControlFrame(frame));
      return true;
    },
    dial: (ref, channelId, token) => {
      const socket = new WebSocket(`${wsOrigin}/agent/channel/${encodeURIComponent(channelId)}`, {
        headers: { authorization: `Bearer ${token}` },
        maxPayload: DATA_MAX_PAYLOAD,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      });
      const count = resumeBytes.get(turnKey(ref));
      if (count) socket.on('message', count);
      return webSocketMessageChannel(socket, decodeLinkMessage);
    },
    abandonControl: (why) => {
      const socket = accepted;
      if (!socket) return;
      lastError = why;
      log(`control: ${why}; reconnecting`);
      socket.terminate();
    },
    onFinished: (ref) => {
      resumeBytes.delete(turnKey(ref));
      flushTurnEnded();
    },
    log,
    answerTimeoutMs: timing.resumeAnswerMs,
    retryMs: timing.resumeRetryMs,
  });

  let resolveDone: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let finishing$: Promise<number> | undefined;

  let stateWritten: string | undefined;
  const writeState = () => {
    if (!lock) return; // Only the agent that holds the home reports for it.
    const file: AgentStateFile = {
      version: 1,
      pid: process.pid,
      processStartedAt,
      nodeId: credentials.nodeId,
      ...(options.bundleSha256 ? { bundleSha256: options.bundleSha256 } : {}),
      connection: state,
      since,
      channels: channels.size,
      ...(lastError ? { lastError } : {}),
    };
    const text = `${JSON.stringify(file, null, 2)}\n`;
    if (text === stateWritten) return;
    try {
      writeFileAtomic(paths.state, text, 0o600);
      stateWritten = text;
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

  const turnKey = (ref: TurnRef) => `${ref.sessionKey} ${ref.turnId}`;

  /** Send every unacknowledged report not yet sent on the accepted control connection (each is kept until acked). */
  const flushTurnEnded = () => {
    const socket = accepted;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const end of pendingEnds.values()) {
      if (end.sentOn === socket) continue;
      // RN-10b — not while the turn's link still holds what the main side must get (it ends a detached turn it gets
      // the report of): sent once the link is done.
      if (resumer.holds(end.ref)) continue;
      end.sentOn = socket;
      socket.send(encodeControlFrame({ type: 'turn-ended', ...end.ref, cleared: end.cleared }));
    }
  };

  /**
   * A turn's final result: kept on disk first (`turn-reports.ts`), then sent over control and resent until the main
   * side acknowledges it. False when it could not be kept on disk (the caller then keeps the CLI's record, so the result
   * can be found again). A result never goes back to "not confirmed" once the turn was reported cleared.
   */
  const reportTurnEnded = (
    ref: TurnRef,
    cleared: boolean,
    detail: { readonly marker?: string; readonly turnStartedAt?: number } = {},
  ): boolean => {
    if (pendingEnds.get(turnKey(ref))?.cleared && !cleared) return true;
    let kept = true;
    try {
      reports.save({ sessionKey: ref.sessionKey, turnId: ref.turnId, cleared, ...detail });
    } catch (error) {
      kept = false;
      log(`turn ${ref.turnId}: cannot keep its result on disk (${(error as Error).message}); it is sent anyway`);
    }
    pendingEnds.set(turnKey(ref), { ref, cleared });
    flushTurnEnded();
    return kept;
  };

  const acknowledged = (ack: { sessionKey: string; turnId: string; cleared: boolean }) => {
    const end = pendingEnds.get(turnKey(ack));
    // An ack of an older report (cleared:false, since replaced by cleared:true) leaves the newer one queued.
    if (!end || end.cleared !== ack.cleared) return;
    try {
      reports.acknowledge(ack);
    } catch (error) {
      log(`turn ${ack.turnId}: cannot remove its acknowledged result: ${(error as Error).message}`);
      return;
    }
    pendingEnds.delete(turnKey(ack));
  };

  /** The turns whose CLI session is not yet confirmed gone: running here, or recorded and not cleared. */
  const liveTurns = (): TurnRef[] => {
    const seen = new Map<string, TurnRef>();
    for (const turn of turns.values()) if (turn.cleared !== true) seen.set(turnKey(turn.ref), turn.ref);
    for (const record of ledger.list()) {
      seen.set(turnKey(record), { sessionKey: record.sessionKey, turnId: record.turnId });
    }
    return [...seen.values()].slice(0, MAX_LIVE_TURNS);
  };

  // ── kept records ─────────────────────────────────────────────────────────────────────────────────────────────────

  /** Sweep the records — of finished turns only, unless `includeRunning` (revoked, stop: everything goes). */
  const sweep = async (graceMs: number, why: string, includeRunning = false) => {
    // The turns still going here (their end not decided — a CLI running, or one still being prepared) are theirs.
    const running = includeRunning
      ? new Set<string>()
      : new Set([...turns.values()].flatMap((turn) => (turn.cleared !== undefined ? [] : [turn.runId])));
    const result = await sweepOrphanClis(paths.run, {
      graceMs,
      cleanupDeadlineMs: timing.cleanupDeadlineMs,
      exclude: running,
      hooks: sweepHooks,
      seen: (runId) => cliRuns.get(runId),
      // With its record, so that no write still to come brings that back.
      onRemoved: (runId) => {
        cliRuns.delete(runId);
        ledger.remove(runId);
      },
      onError: (message) => log(`${why}: ${message}`),
      // Kept on disk before the record goes: a result is never only in memory.
      onCleared: (record) => {
        ledger.isOver(record.runId);
        const kept = reportTurnEnded(
          { sessionKey: record.sessionKey, turnId: record.turnId },
          true,
          record.state === 'spawned' ? { marker: record.marker, turnStartedAt: record.turnStartedAt } : {},
        );
        if (!kept) throw new Error(`the result of turn ${record.turnId} could not be kept; its record stays`);
      },
    });
    if (result.ended.length > 0) log(`${why}: ended ${result.ended.length} CLI session(s) left running`);
    if (result.kept.length > 0) {
      result.kept.forEach(keepNoted);
      log(`${why}: ${result.kept.length} CLI session(s) not confirmed gone; kept for the next try`);
      if (why === 'startup') {
        // A previous agent's turn, over but not confirmed: the main side hears it once (cleared:true follows later).
        for (const record of ledger.list()) {
          if (!result.kept.includes(record.runId) || pendingEnds.has(turnKey(record))) continue;
          reportTurnEnded(
            { sessionKey: record.sessionKey, turnId: record.turnId },
            false,
            record.state === 'spawned' ? { marker: record.marker, turnStartedAt: record.turnStartedAt } : {},
          );
        }
      }
      scheduleRetrySweep();
    }
    return result;
  };

  const scheduleRetrySweep = () => {
    if (finishing || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retrySweep();
    }, timing.orphanRetryMs);
    retryTimer.unref?.();
  };
  /** One at a time: two of the same records signal and report the same turns, and take twice as long. */
  let sweeping = false;
  /** How many have begun. One that began after a record was seen looks at it. */
  let sweeps = 0;
  const retrySweep = () => {
    if (finishing) return; // Its own sweep has them.
    if (sweeping) {
      scheduleRetrySweep(); // It may have begun before what this one is for.
      return;
    }
    clearTimeout(retryTimer);
    retryTimer = undefined;
    sweeping = true;
    sweeps += 1;
    void sweep(timing.killGraceMs, 'sweep')
      .catch((error) => {
        log(`sweep: ${(error as Error).message}`);
        scheduleRetrySweep();
      })
      .finally(() => {
        sweeping = false;
      });
  };

  // ── data connections ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * A turn's end is decided once: every final result goes over control (idempotent — the main side ignores repeats)
   * and is kept until acknowledged, whatever the data connection did. A close of the data connection, even a clean
   * one, is no proof the main side took the `exit` (a channel it closed takes no more frames).
   */
  const endTurn = (turn: TurnState, cleared: boolean): boolean => {
    turn.cleared = cleared;
    turns.delete(turn.channelId);
    const kept = reportTurnEnded(turn.ref, cleared, { marker: turn.marker, turnStartedAt: turn.since });
    // No CLI of it ever started, so nothing of it runs: its record goes once its result is kept.
    if (turn.pid === undefined) {
      if (kept) forget(turn);
      else scheduleRetrySweep();
    }
    return kept;
  };

  /**
   * What is left here of the session's earlier turns, as far as this agent can tell. `turn`: one it opened that has not
   * ended (its CLI runs, or may still start). Else what the records say of CLIs no turn here runs any more, of an
   * earlier agent maybe. `self`: the turn that asks. It waits for those before it: of two that come at once, one goes.
   */
  const leftOfSession = (self: TurnState) => {
    for (const turn of turns.values()) {
      if (turn === self) break;
      if (turn.ref.sessionKey === self.ref.sessionKey) return 'turn';
    }
    return ledger.leftFor(self.ref.sessionKey, timing.earlierTurnLookMs);
  };

  /** The records nobody can read that the log has named: each once, not at every look. */
  const toldUnreadable = new Set<string>();
  const tellUnreadable = ({ unreadable, reason }: UnreadableRecord) => {
    if (toldUnreadable.has(unreadable)) return;
    toldUnreadable.add(unreadable);
    const what =
      unreadable === paths.run
        ? 'until it can be'
        : 'while it is there. Remove it once no Claude CLI of an earlier turn runs here';
    log(`${unreadable} cannot be read (${reason}): no turn starts on this node ${what}`);
  };

  /** The CLI runs of this agent whose record is there: the record, and what the executor has seen the CLI start (live). */
  const cliRuns = new Map<
    string,
    SeenRun & {
      readonly record: Parameters<typeof ledger.record>[0];
      /** End the CLI now, if it still runs; its executor ends what it has started. */
      readonly end: (reason: string) => void;
      /** The log has said that it cannot be written. */
      told?: true;
      /** What its record names, while that counts as whole. */
      written?: ReadonlyMap<number, string>;
      /** Those that were gone at a look: nobody asks for them again. */
      readonly gone: Map<number, string>;
    }
  >();
  /** The record may outlive its turn, and this process: a later agent knows only what stands there. */
  const keepNoted = (runId: string) => {
    const run = cliRuns.get(runId);
    if (!run) return;
    // Once: on a disk that is full this comes back with every helper.
    const tell = (what: string) => {
      if (!run.told) log(`turn ${run.record.turnId}: cannot add what its CLI had started to its record: ${what}`);
      run.told = true;
    };
    // Those that are there: a long turn has started thousands.
    const there = new Map<number, string>();
    for (const [pid, started] of run.noted) {
      if (run.gone.get(pid) === started) continue;
      (isThere(pid) ? there : run.gone).set(pid, started);
    }
    // Nothing new: the record stays as it is. To write it is to take its mark away first, and a full disk keeps it away.
    const { written } = run;
    if (written && [...there].every(([pid, started]) => written.get(pid) === started)) return;
    run.written = undefined;
    try {
      const failed = ledger.addNoted({ ...run.record, noted: [...there] });
      if (failed) tell(failed.message);
      else run.written = there;
    } catch (error) {
      // A later agent would take that record for whole. This one still knows what runs there.
      tell(`${(error as Error).message}; ending the turn`);
      run.end('the node cannot write down what the turn has started');
    }
  };

  /** Remove a turn's record (a failure leaves it to a later sweep). */
  const forget = (turn: TurnState) => {
    try {
      ledger.remove(turn.runId);
      cliRuns.delete(turn.runId);
    } catch (error) {
      log(`turn ${turn.ref.turnId}: cannot remove its record: ${(error as Error).message}`);
      scheduleRetrySweep();
    }
  };

  /** One turn's wait for the earlier ones of its session ({@link leftOfSession}). */
  const earlierTurns = (self: TurnState) => {
    const since = performance.now();
    let sweepsBefore: number | undefined;
    const waited = () => performance.now() - since;
    return {
      waited,
      /** Something of them is left. A sweep comes for it, one that began after the first look. */
      left(): boolean {
        const left = leftOfSession(self);
        if (typeof left === 'object') tellUnreadable(left);
        if (left && left !== 'turn') {
          sweepsBefore ??= sweeps;
          if (sweeps === sweepsBefore) retrySweep();
        }
        return left !== undefined;
      },
      pause: () =>
        new Promise<void>((resolve) =>
          setTimeout(resolve, timing.earlierTurnLookMs * Math.min(10, 1 + waited() / 10_000)),
        ),
    };
  };

  const openChannel = async (frame: OpenChannelFrame) => {
    // RN-10a — a turn before the swap cancels the update (it answers `update-deferred`); after it, the agent is
    // restarting into the new bundle and takes no turn (the main side's channel ends with the control connection).
    if (update?.committed) {
      log(`channel ${frame.channelId}: the agent is restarting into a new bundle; not opening it`);
      return;
    }
    if (update) {
      log(`channel ${frame.channelId}: a turn came; the update to ${update.version} waits`);
      update.controller.abort('turn-came');
    }
    const runId = newRunId();
    // On disk before its data connection opens: an agent that dies from here on — while it fetches the CLI, say —
    // leaves the next one this turn to report. A turn that cannot be written down gets no data connection (its
    // one-time token is never used, and the main side forgets a turn whose token was not used).
    try {
      ledger.prepare({ runId, sessionKey: frame.sessionKey, turnId: frame.turnId, channelId: frame.channelId });
    } catch (error) {
      log(`channel ${frame.channelId}: cannot keep the turn on disk (${(error as Error).message}); not opening it`);
      return;
    }
    // C4: the data connection first — the one-time token is used now, the CLI is fetched after.
    const socket = new WebSocket(`${wsOrigin}/agent/channel/${encodeURIComponent(frame.channelId)}`, {
      headers: { authorization: `Bearer ${frame.token}` },
      maxPayload: DATA_MAX_PAYLOAD,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    // Registered before the frame channel's own listener, so each frame is counted by its message as received.
    let lastMessageBytes = 0;
    const countBytes = (raw: WebSocket.RawData) => {
      lastMessageBytes = wireBytes(raw);
    };
    socket.on('message', countBytes);
    const ref: TurnRef = { sessionKey: frame.sessionKey, turnId: frame.turnId };
    // RN-10b — a turn the main side gave a resume secret runs on a resumable turn link (re-attached after a drop).
    let inner: FrameChannel;
    /**
     * Its connection is there, and what was said here is acknowledged. No CLI starts before: a stop may stand on the main
     * side while the connection is gone, and is sent once it is back. So an empty word is said at each loss, which the main
     * side acknowledges behind all that stood there.
     */
    let settled = () => true;
    /** That word, by its number. */
    let word = 0;
    /** Its connection was lost, and nothing of the turn was checked anew since. */
    let wasLost = false;
    if (frame.resume !== undefined) {
      const link = createTurnLink({ windowMs: timing.resumeWindowMs });
      settled = () => link.state === 'attached' && link.stats().ackedSeq >= word;
      link.onState((state) => {
        if (state !== 'detached' || turn.pid !== undefined) return;
        wasLost = true;
        link.send({ type: 'stderr', data: '' });
        word = link.stats().lastSeq;
      });
      link.attach(webSocketMessageChannel(socket, decodeLinkMessage));
      resumer.add(ref, frame.resume, link);
      resumeBytes.set(turnKey(ref), countBytes);
      inner = link;
    } else {
      inner = webSocketFrameChannel(socket);
    }
    const turn: TurnState = {
      ref,
      runId,
      channelId: frame.channelId,
      channel: inner,
      blind: false,
      noSpawn: false,
      resumable: frame.resume !== undefined,
    };
    turns.set(frame.channelId, turn);
    // RN-6 — the turn's processes: its CLI's tree only (the CLI while it is the recorded process), and what it paused
    // continued at its end.
    const processes = createTurnProcessHost(
      turn.ref.sessionKey,
      () =>
        turn.pid !== undefined && turn.startedAt !== undefined && turn.cliExited !== true
          ? { pid: turn.pid, startedAt: turn.startedAt }
          : undefined,
      turnProcessDeps(),
    );
    channels.add(inner);
    writeState();

    /**
     * Whether the connection may still start a CLI: open (or opening), its control not lost, the agent not stopping. A
     * resumable turn's link stays open across its connections (RN-10b): it is usable while the link is.
     */
    const usable = () =>
      !finishing &&
      !turn.noSpawn &&
      !inner.isClosed &&
      (turn.resumable || socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING);

    // Frames that arrive before the executor takes over wait here, in order — bounded, and a second spawn refused.
    const waiting: Frame[] = [];
    let waitingBytes = 0;
    let spawnSeen = false;
    let refused = false;
    let attached = false;
    const listeners: Array<(frame: Frame) => void> = [];
    const deliver = (received: Frame) => {
      // No CLI starts on a connection that is no longer good; one already running keeps its frames (its grace).
      if (turn.pid === undefined && !usable()) return;
      // RN-6 — the main side ends the turn: what a person paused in it runs again first, so the signal is heard (a
      // stopped process does not act on SIGTERM) — and nothing is paused after.
      if (received.type === 'kill') processes.release();
      for (const listener of listeners) listener(received);
    };
    const refuseInput = (why: string) => {
      refused = true;
      waiting.length = 0;
      inner.send({ type: 'error', message: `refused: ${why}` });
      inner.close('input refused');
    };
    /** When its CLI was first held back though it was ready (`mayStart`). */
    let heldSince: number | undefined;
    /** The turn as the loopback proxy serves it (from its spawn's turn token on). */
    let proxied: TurnHandle | undefined;
    /** Review R1 of #1553 — the end of what the turn's profile made for it alone (its project config root). */
    let releaseProfile: (() => void) | undefined;
    /** #1533 — the node profile's own `profile-read` calls, made before the CLI starts: their answers, by id. */
    const profileCalls = new Map<number, { settle: (frame: RpcFrame | undefined) => void }>();
    let nextProfileCall = PROFILE_CALL_FIRST_ID;
    const profileRead = (
      token: string | undefined,
      kind: ProfileReadKind,
      id: string,
      offset: number,
      length: number,
    ) =>
      new Promise<{ size: number; data: Buffer }>((resolve, reject) => {
        if (!token) return reject(new Error('the spawn frame names a profile but no turn token to fetch it with'));
        const callId = nextProfileCall++;
        const timer = setTimeout(() => {
          // RN-10b (G6) — given up on here: not made by a replay after a reconnect.
          inner.withdraw?.('rpc', callId, ['call']);
          settle(undefined);
        }, PROFILE_READ_TIMEOUT_MS);
        timer.unref?.();
        const settle = (answer: RpcFrame | undefined) => {
          clearTimeout(timer);
          profileCalls.delete(callId);
          if (!answer) return reject(new Error(`the main host did not answer for ${kind} ${id.slice(0, 12)}`));
          if (answer.type === 'fail') return reject(new Error(answer.message));
          if (answer.type !== 'result') return reject(new Error('unexpected answer'));
          resolve({ size: Number(answer.result.size), data: fromWireData(answer.result.data ?? '') });
        };
        profileCalls.set(callId, { settle });
        const params = { kind, id, offset: String(offset), length: String(length) };
        const sent = inner.send({ ch: 'rpc', type: 'call', id: callId, method: 'profile-read', token, params });
        if (!sent) settle(undefined);
      });
    inner.onFrame((received) => {
      // The turn's other channels (`api` · `rpc`, C11): the main side's answers go to the proxy, never to the CLI —
      // or (#1533) to the profile being made, when they answer one of its calls.
      if (isTurnChannelFrame(received)) {
        if (received.ch === 'rpc' && received.type !== 'call' && profileCalls.has(received.id)) {
          profileCalls.get(received.id)?.settle(received);
        } else if (received.ch === 'rpc' && received.type === 'call' && !proxied) {
          // RN-6 — a call the main side made before this turn's spawn reached the node (its process tree, a file): the
          // turn proxy does not serve the turn yet. Answered now, so the main side never waits out its timeout for it.
          log(`channel ${frame.channelId}: a ${received.method} call came before the turn started here; answered so`);
          inner.send({
            ch: 'rpc',
            type: 'fail',
            id: received.id,
            message: 'the turn has not started on this node yet',
          });
        } else proxied?.deliver(received);
        return;
      }
      if (attached) {
        deliver(received);
      } else if (refused) {
        // Already refused: nothing more is kept.
      } else if (received.type === 'spawn' && spawnSeen) {
        refuseInput('a second spawn on one turn’s connection');
      } else if (waiting.length >= MAX_WAITING_FRAMES || waitingBytes + lastMessageBytes > MAX_WAITING_FRAME_BYTES) {
        refuseInput('the node was still getting the CLI, and too much input waited for it');
      } else {
        if (received.type === 'spawn') spawnSeen = true;
        waitingBytes += lastMessageBytes;
        waiting.push(received);
      }
    });
    inner.onClose((info) => {
      processes.release();
      proxied?.end();
      for (const call of [...profileCalls.values()]) call.settle(undefined);
      releaseProfile?.();
      channels.delete(inner);
      waiting.length = 0;
      writeState();
      if (!info.initiatedLocally) log(`channel ${frame.channelId} closed: ${info.reason}`);
      // Nothing ran on it, and nothing will: the turn is over, with nothing left behind.
      if (turn.pid === undefined && turn.cleared === undefined) endTurn(turn, true);
    });

    /** What the executor sees: the connection, with the turn's one `cleared` put on its `exit`. */
    const executorChannel: FrameChannel = {
      send(out) {
        if (out.type !== 'exit') return inner.send(out);
        if (turn.cleared !== undefined) return inner.send({ ...out, cleared: turn.cleared });
        // Decided once: the executor's answer, and nothing it could not see. Every report carries this; the result is
        // on disk before the CLI's record goes.
        const cleared = out.cleared === true && !turn.blind;
        const kept = endTurn(turn, cleared);
        if (turn.pid !== undefined) {
          // The next turn of the session waits for the processes, not for this record, which a full disk may hold here.
          if (cleared) ledger.isOver(turn.runId);
          if (cleared && kept) forget(turn);
          else {
            log(`channel ${frame.channelId}: CLI pid ${turn.pid}'s turn is not confirmed ended; its record is kept`);
            scheduleRetrySweep();
          }
        }
        return inner.send({ ...out, cleared });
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
      // RN-10b (G9) — a resumable link waiting for its connection: the executor holds output, does not end the turn.
      get waiting() {
        return inner.waiting;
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
    let proxy: TurnProxy | undefined;
    try {
      proxy = await ensureTurnProxy();
    } catch (error) {
      // A turn that brings a turn token is refused by the executor (no LLM path); the others run as before.
      log(`channel ${frame.channelId}: the turn proxy could not start: ${(error as Error).message}`);
    }
    // The CLI of an earlier turn of the session may still run here: that one ends first. A main host that was killed and is
    // back resumes the session at once, and has the cut turn ended only now (its `resume-turn` is answered
    // `resume-refused`). Or a turn ended without a sign that its processes are gone: the next sweep comes now, for all that
    // wait. What the main side sends meanwhile waits as it did while the CLI was fetched; a stop in it ends the wait.
    const before = earlierTurns(turn);
    const stopped = () => waiting.some((held) => held.type === 'kill');
    let left = before.left();
    const waited = left;
    // One in a chosen checkout ends with its control connection, as ever: its owner may take the folder back meanwhile.
    if (waited && turn.resumable) turn.waits = () => waiting.some((held) => held.type === 'spawn' && !held.checkout);
    // Once it waits it goes on only with its connection there: what it needs next may have to come over it.
    while (waited && usable() && !refused && !stopped() && (left || !settled())) {
      await before.pause();
      left = before.left();
      // A look that comes late (this process was held up) starts nothing either.
      if (before.waited() >= timing.earlierTurnWaitMs) {
        refuseInput('an earlier turn of its session has not ended here in time');
      }
    }
    // From here to the executor nothing is awaited: what was true at the last look still is.
    if (!usable() || refused) {
      // Closed, refused, or its control lost while the CLI was fetched: what waited is dropped, and nothing starts.
      waiting.length = 0;
      if (!inner.isClosed) inner.close(turn.noSpawn ? 'control connection lost' : 'the connection is no longer usable');
      return;
    }
    if (waited && stopped()) {
      // It is over here, with no folder made and no seal: what is left of an earlier turn may still write into the
      // conversation.
      waiting.length = 0;
      inner.send({ type: 'error', message: 'the main side ended the turn before its CLI started' });
      executorChannel.send({ type: 'exit', code: null, signal: null, cleared: true });
      inner.close('stopped');
      return;
    }

    const onExecutorEvent = (event: NodeExecutorEvent) => {
      switch (event.type) {
        case 'spawned': {
          turn.pid = event.pid;
          turn.marker = event.marker;
          turn.since = event.since;
          // Recorded before the CLI's binary runs: the launch gate waits for this file.
          const startedAt = (hooks.startTime ?? processStartTime)(event.pid);
          try {
            if (!startedAt) throw new Error('its start time could not be read');
            const record = {
              runId,
              pid: event.pid,
              startedAt,
              born: processStartTime(event.pid, 'UTC'),
              sessionKey: turn.ref.sessionKey,
              turnId: turn.ref.turnId,
              channelId: frame.channelId,
              marker: event.marker,
              turnStartedAt: event.since,
            };
            ledger.record(record);
            const end = (reason: string) => {
              if (turn.cliExited) return;
              inner.send({ type: 'error', message: `${reason}: it was ended` });
              signalGroup(event.pid, 'SIGKILL');
              signalPids([event.pid], 'SIGKILL');
            };
            cliRuns.set(runId, {
              record,
              noted: event.noted,
              looking: event.looking,
              end,
              written: new Map(),
              gone: new Map(),
            });
          } catch (error) {
            const reason = (error as Error).message;
            log(`channel ${frame.channelId}: could not record CLI pid ${event.pid} (${reason}); not starting it`);
            inner.send({ type: 'error', message: `refused: could not record the CLI process (${reason})` });
            signalGroup(event.pid, 'SIGKILL');
            signalPids([event.pid], 'SIGKILL');
            return;
          }
          // RN-6 — the identity the turn's process host roots its tree at (the recorded one).
          turn.startedAt = startedAt;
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
        case 'cleanup-starting':
          // RN-6 — the CLI exited and the executor is about to end what it left: what a person paused in the turn runs
          // again first, so it hears the SIGTERM (a stopped process would only meet the SIGKILL after the grace), and
          // nothing is paused after. Its pid is no longer the CLI's to root the tree at.
          turn.cliExited = true;
          processes.release();
          // What is left is known by these names only: an agent killed meanwhile leaves them to the next one.
          keepNoted(runId);
          return;
        case 'noted':
          // At once: an agent that is killed now leaves a record that names all it has seen. It comes with a look at the
          // process list that found something new, four times a second at most.
          keepNoted(runId);
          return;
        case 'exited':
          // RN-6 — the CLI is gone (its pid may be another program's soon); a release still owed is retried here.
          turn.cliExited = true;
          processes.release();
          log(`channel ${frame.channelId}: CLI pid ${event.pid} exited (${event.code ?? event.signal})`);
          return;
        case 'refused':
          log(`channel ${frame.channelId}: spawn refused: ${event.reason}`);
          return;
        case 'channel-lost':
          // RN-6 — the tree is about to get SIGTERM: what the turn paused runs again first.
          processes.release();
          log(`channel ${frame.channelId}: lost (${event.reason}); ending CLI pid ${event.pid}`);
          return;
      }
    };

    // RN-8 (#1539) — a spawn that asks for it gets its conversation mirrored on this connection, sealed before its exit.
    const mirrored = withTurnMirror(executorChannel, {
      configDir: cliConfigDir(cliEnv),
      ...(credentials.workRoot ? { workRoot: credentials.workRoot } : {}),
      log: (line) => log(`channel ${frame.channelId}: ${line}`),
    });
    serveProcessChannel(mirrored, {
      baseEnv: executable
        ? { ...cliEnv, SOMA_AGENT_RUN_DIR: paths.run, SOMA_AGENT_RUN_ID: runId, SOMA_AGENT_CLI: executable }
        : cliEnv,
      resolveCli: (version) => (executable && version === frame.cliVersion ? gatePath : undefined),
      // The turn token makes the proxy serve this turn, on this connection; the CLI's env points at it.
      spawnEnv: (spawn, env, folderFd) => {
        if (spawn.turnToken === undefined) return {};
        if (!proxy) throw new Error('its loopback turn proxy is not running');
        proxied?.end();
        proxied = proxy.addTurn(
          spawn.turnToken,
          {
            send: (out) => inner.send(out),
            // RN-10b (G5 · G6) — on a resumable turn link, what a client gave up on is withdrawn, not replayed.
            withdraw: (ch, id, types) => inner.withdraw?.(ch, id, types) ?? 0,
            get isClosed() {
              return inner.isClosed;
            },
          },
          // The turn's folder: the only place the main side may read a file from (#1532, the file bridge). RN-9
          // (review K3) — a checkout turn's: the folder that passed the check, held open (not its path again).
          { workDir: spawn.cwd, processes, ...(folderFd !== undefined ? { folderFd } : {}) },
        );
        return proxied.env(env);
      },
      workRoot: credentials.workRoot,
      // RN-9 (#1540, D6) — a card's chosen checkout, checked on this disk at this spawn (`checkout.ts`).
      checkCheckout,
      // #1533 — the node profile: the turn's plugin copies, its project config root and its uploads, made here. The
      // root is the turn's own and goes when its connection does (review R1 of #1553). RN-9 — with a chosen checkout
      // (where the CLI works and the turn writes) named, the uploads still in the card's folder.
      materialize: async (spawn, cwd, checkout, cardFolderFd) => {
        releaseProfile?.(); // Made for a start that could not be.
        const made = await materializeProfile({
          profile: spawn.profile,
          folder: cwd,
          // RN-9 (review K2) — the card's folder held open since before the checkout's check: the uploads go there.
          ...(cardFolderFd !== undefined ? { folderFd: cardFolderFd } : {}),
          ...(checkout !== undefined ? { checkout } : {}),
          pluginsDir: paths.plugins,
          projectConfigDir: paths.projectConfig,
          // Review round 1 of #1564 — the turn's project settings close this agent's home to its commands and tools;
          // review round 2 — and keep every command off the folders this node runs programs from.
          agentHome: agentHomeOf(paths),
          // Bot review of #1564 at f3af6e14 — and the agent's own entry point (what a relayed MCP server starts).
          // Review K4' — with a checkout, also where the programs of the CLI's PATH lead through links into or above it
          // (any one refuses the turn, naming it) — read fresh at this spawn (review R3 R4: never a cached answer).
          programFolders: [
            ...programFolders(
              cliEnv,
              [process.execPath, ...(options.selfCommand ?? [])],
              [
                ...(credentials.workRoot ? [credentials.workRoot] : []),
                ...TURN_TEMP_ROOTS,
                ...(checkout !== undefined ? [checkout] : []),
              ],
            ),
            ...(checkout !== undefined ? overlapping(pathLinkFolders(cliEnv.PATH), checkout) : []),
          ],
          ...(credentials.workRoot ? { workRoot: credentials.workRoot } : {}),
          read: (kind, id, offset, length) => profileRead(spawn.turnToken, kind, id, offset, length),
          log: (line) => log(`channel ${frame.channelId}: ${line}`),
        });
        releaseProfile = made.release;
        if (inner.isClosed) made.release();
        return made.args;
      },
      // No CLI starts while its connection is gone, nor on what was checked before it came back.
      mayStart: () => {
        const may = !wasLost;
        wasLost &&= !settled();
        if (may) return true;
        heldSince ??= performance.now();
        if (performance.now() - heldSince >= timing.earlierTurnWaitMs) {
          refuseInput('the main host did not answer on its connection in time');
        }
        return false;
      },
      listProcesses: hooks.table,
      listSession: hooks.listSession,
      findMarked: hooks.findMarked,
      killGraceMs: timing.killGraceMs,
      onEvent: (event) => onExecutorEvent(event),
    });
    // Hand over what waited, in order and in this same step (nothing can close the connection in between), then let
    // frames through as they come.
    attached = true;
    for (const next of waiting.splice(0)) deliver(next);
  };

  // ── path facts with no turn running (RN-9) ─────────────────────────────────────────────────────────────────────

  /** Control `path-facts` questions being read now (each settles before its slot is free). */
  let factsReading = 0;
  /**
   * RN-9 (#1540, D6) — answer the main side's `path-facts` on the control connection (an owner allowing a root, a card's
   * owner choosing its checkout): RN-5's answer (`answerPathFacts` — facts only, read-only, the git probe async with its
   * timeout), at most {@link MAX_CONTROL_PATH_FACTS_PATHS} paths, {@link CONTROL_FACTS_AT_ONCE} at once, given up after
   * {@link CONTROL_FACTS_TIMEOUT_MS}. Anything else is answered `path-facts-failed` — never a closed control connection.
   */
  const answerControlFacts = (frame: PathFactsFrame, reply: (frame: ControlFrame) => void) => {
    const failed = (reason: string) => reply({ type: 'path-facts-failed', id: frame.id, reason: reason.slice(0, 500) });
    let params: Record<string, string>;
    try {
      const parsed: unknown = JSON.parse(frame.query);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        !Object.values(parsed).every((value) => typeof value === 'string')
      ) {
        throw new Error('the query is not its questions by name');
      }
      params = parsed as Record<string, string>;
      if (decodePathFactsQuery(params).paths.length > MAX_CONTROL_PATH_FACTS_PATHS) {
        throw new Error(`a control path-facts call asks about at most ${MAX_CONTROL_PATH_FACTS_PATHS} paths`);
      }
    } catch (error) {
      failed(`refused: ${(error as Error).message}`);
      return;
    }
    if (factsReading >= CONTROL_FACTS_AT_ONCE) {
      failed('busy: too many path-facts questions at once');
      return;
    }
    factsReading += 1;
    let answered = false;
    const timer = setTimeout(() => {
      if (answered) return;
      answered = true;
      failed('the facts were not read in time');
    }, CONTROL_FACTS_TIMEOUT_MS);
    timer.unref?.();
    answerPathFacts(params, {
      home: cliEnv.HOME ?? os.homedir(),
      agentHome: agentHomeOf(paths),
      // Review R3 R3 — the checkout's configured programs are looked up in the CLI's PATH, as at the spawn.
      ...(cliEnv.PATH !== undefined ? { programPath: cliEnv.PATH } : {}),
      // Review K4 — where this node runs programs from outside the sandbox: a checkout may hold none of them.
      programs: () =>
        programFolders(
          cliEnv,
          [process.execPath, ...(options.selfCommand ?? [])],
          [...(credentials.workRoot ? [credentials.workRoot] : []), ...TURN_TEMP_ROOTS],
        ),
      // Review K4' — and where the programs of its CLI's PATH lead through links, near the place asked.
      // Review R3 R4 — the choose-time answer may reuse a folder's minute; the spawn's look (the profile's) never does.
      programLinks: (near) => overlapping(pathLinkFolders(cliEnv.PATH, Date.now, { reuse: true }), near),
      // Review K7' — and where its startup and credential places lead through links, near the place asked.
      // Review R3 R5 — with the places it could not walk in full (any one refuses, named).
      protectedLinks: async (near) => {
        const links = await protectedLinkTargets(cliEnv.HOME ?? os.homedir());
        // Review R7 P1 — every folder a `..` leaves: the answer names those strictly inside the scope asked (the root).
        return { targets: overlapping(links.targets, near), unseen: links.unseen, left: links.left };
      },
    })
      .then(
        (result) => {
          if (answered) return;
          answered = true;
          const answer = JSON.stringify(result);
          if (answer.length > MAX_CONTROL_FRAME_BYTES - 1024) failed('the answer is too large for one frame');
          else reply({ type: 'path-facts-answer', id: frame.id, answer });
        },
        (error: Error) => {
          if (answered) return;
          answered = true;
          failed(`refused: ${error?.message ?? 'the facts could not be read'}`);
        },
      )
      .finally(() => {
        clearTimeout(timer);
        factsReading -= 1;
      });
  };

  // ── control connection ───────────────────────────────────────────────────────────────────────────────────────────

  /** `turnedAway`: the main host was there and did not take this node; `lost`: it had taken it. */
  const scheduleReconnect = (turnedAway: boolean, lost: boolean) => {
    if (finishing || reconnectTimer) return;
    if (lostAt !== undefined && performance.now() - lostAt >= timing.reconnectSoonMs) {
      // Those minutes are over: the back-off starts at its first step, whatever was refused in them.
      lostAt = undefined;
      attempt = 0;
    }
    const soon = !turnedAway && lostAt !== undefined;
    const delay = reconnectDelay(soon ? 0 : attempt, {
      initialMs: soon ? timing.reconnectSoonStepMs : timing.reconnectInitialMs,
      maxMs: timing.reconnectMaxMs,
      random: options.random,
    });
    attempt = soon ? 0 : attempt + 1;
    // One line for all the looks of these minutes.
    if (lost || !soon) log(`control: disconnected${lastError ? ` (${lastError})` : ''}; reconnecting in ${delay} ms`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };

  /**
   * Control lost: a turn whose CLI has not started is closed now and starts none; the turns whose CLI runs end after
   * the grace G, whatever happens to the connection meanwhile.
   */
  const onControlLost = () => {
    const doomed: FrameChannel[] = [];
    for (const turn of turns.values()) {
      // One that waits for an earlier turn starts nothing before its connection is back, and goes on with it.
      if (turn.channel.isClosed || turn.waits?.()) continue;
      if (turn.pid === undefined) {
        turn.noSpawn = true;
        turn.channel.close('control connection lost before the CLI started');
      } else if (!turn.resumable) {
        doomed.push(turn.channel);
      }
    }
    // RN-10b — the resumable turns' links detach with their control connection; their CLIs run on for the window.
    resumer.controlLost();
    if (doomed.length === 0) return;
    log(`control connection lost: ${doomed.length} running turn(s) end in ${timing.controlLossGraceMs} ms`);
    const timer = setTimeout(() => {
      graceTimers.delete(timer);
      for (const channel of doomed) channel.close('control connection lost');
    }, timing.controlLossGraceMs);
    graceTimers.add(timer);
  };

  // ── self-update (RN-10a) ─────────────────────────────────────────────────────────────────────────────────────────

  /** Send on the control connection the main side accepted now, if any (an answer to an offer, or a report). */
  const sendAccepted = (frame: ControlFrame) => {
    const socket = accepted;
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(encodeControlFrame(frame));
  };

  /** An `update` offer: taken only with no turn live (here, or recorded on disk); one at a time. */
  const offered = (frame: UpdateFrame, send: (frame: ControlFrame) => void) => {
    if (finishing) return;
    if (update) {
      log(`update: an update to ${update.version} is under way; the offer of ${frame.version} is not taken`);
      return;
    }
    const selfUpdate = options.selfUpdate;
    if (!selfUpdate) {
      send({ type: 'update-failed', version: frame.version, reason: 'not-installed' });
      return;
    }
    // RN-10b — a turn link not yet done (a turn waiting to be re-attached, or its last frames on their way) is live too.
    if (turns.size > 0 || ledger.list().length > 0 || resumer.busy()) {
      log(`update: a turn is live; the update to ${frame.version} waits`);
      send({ type: 'update-deferred', version: frame.version });
      return;
    }
    const current = { version: frame.version, controller: new AbortController(), committed: false };
    update = current;
    log(`update: fetching and checking agent ${frame.version}`);
    void (async () => {
      let outcome: UpdateOutcome;
      try {
        outcome = await selfUpdate.apply(frame, current.controller.signal);
      } catch (error) {
        log(`update: ${(error as Error).message}`);
        outcome = { ok: false, reason: 'write-failed' };
      }
      if (outcome.ok) {
        current.committed = true;
        log(`update: agent ${frame.version} is in place; restarting into it`);
        sendAccepted({ type: 'updating', version: frame.version });
        void finish(EXIT_UPDATE_RESTART, { updating: true });
        return;
      }
      update = undefined;
      if (outcome.reason === 'cancelled') {
        sendAccepted({ type: 'update-deferred', version: frame.version });
        return;
      }
      log(`update: agent ${frame.version} not taken (${outcome.reason}); this one keeps running`);
      sendAccepted({ type: 'update-failed', version: frame.version, reason: outcome.reason });
    })();
  };

  /** Accepted by the main host: a trial of this bundle passes; a rollback not yet reported is reported, once. */
  const updateOnAccepted = () => {
    const selfUpdate = options.selfUpdate;
    if (!selfUpdate) return;
    if (!everAccepted) {
      everAccepted = true;
      if (trialTimer) clearTimeout(trialTimer);
      try {
        selfUpdate.accepted();
      } catch (error) {
        log(`update: ${(error as Error).message}`);
      }
    }
    let report: ReturnType<AgentSelfUpdate['takeReport']>;
    try {
      report = selfUpdate.takeReport();
    } catch (error) {
      log(`update: ${(error as Error).message}`);
    }
    if (report) {
      log(`update: reporting that agent ${report.version} did not come up (${report.reason})`);
      sendAccepted({ type: 'update-failed', version: report.version, reason: report.reason });
    }
  };

  /** A bundle on trial not accepted by its deadline: the previous one goes back, and the agent restarts into it. */
  const armTrial = () => {
    const deadlineAt = options.selfUpdate?.trialDeadlineAt;
    if (deadlineAt === undefined) return;
    trialTimer = setTimeout(
      () => {
        trialTimer = undefined;
        if (everAccepted || finishing) return;
        let rolledBack = false;
        try {
          rolledBack = options.selfUpdate?.rollback() === true;
        } catch (error) {
          log(`update: ${(error as Error).message}`);
        }
        if (!rolledBack) return;
        log('update: this bundle did not reach the main host in time; the previous one is back — restarting into it');
        void finish(EXIT_UPDATE_RESTART, { updating: true });
      },
      Math.max(0, deadlineAt - Date.now()),
    );
    trialTimer.unref?.();
  };

  const connect = () => {
    if (finishing) return;
    // While it looks for the main host it has lost, twice a second, it stays offline: not two writes for each look.
    if (state !== 'offline' || lostAt === undefined) setState('connecting');
    const socket = new WebSocket(`${wsOrigin}/agent/connect`, {
      maxPayload: MAX_CONTROL_FRAME_BYTES * 2,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    control = socket;
    let helloSent = false;
    let isAccepted = false;
    let turnedAway = false;
    let lastHeard = Date.now();
    const send = (frame: ControlFrame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(encodeControlFrame(frame));
    };
    // RN-7 (#1538) — the main side's reads of a card folder on this connection: each answered at once, never dropped.
    const reads = createNodeReadServer({ workRoot: credentials.workRoot, checkCheckout, send, log });
    const abandon = (why: string, silent = false) => {
      // One that has turned this node away has said why, though its connection does not close.
      if (silent && turnedAway) return socket.terminate();
      lastError = why;
      // Silence is no answer: the main host may be starting.
      turnedAway = !isAccepted && !silent;
      log(`control: ${why}`);
      send({ type: 'bye', reason: why.slice(0, 200) });
      socket.terminate();
    };
    const accept = () => {
      if (isAccepted) return;
      isAccepted = true;
      accepted = socket;
      attempt = 0;
      lostAt = undefined;
      lastError = undefined;
      log(`online as ${credentials.nodeId} at ${credentials.url}`);
      setState('online');
      // RN-10b — the turns whose connection went are asked back first; their reports wait for them.
      resumer.accepted();
      flushTurnEnded();
      updateOnAccepted();
    };

    const heartbeat = setInterval(() => {
      if (Date.now() - lastHeard > timing.deadAfterMs) {
        abandon(`no answer from the main host for ${timing.deadAfterMs} ms`, true);
        return;
      }
      if (helloSent) send({ type: 'ping' });
    }, timing.pingIntervalMs);
    heartbeat.unref?.();
    let acceptTimer: ReturnType<typeof setTimeout> | undefined;

    socket.on('open', () => {
      lastHeard = Date.now();
      acceptTimer = setTimeout(() => {
        if (!isAccepted) abandon(`the main host did not take this node within ${timing.acceptWithinMs} ms`, true);
      }, timing.acceptWithinMs);
      acceptTimer.unref?.();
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
        case 'read':
        case 'read-next':
          // The main side may read as soon as it has the hello — before its pong to the node's ping arrives.
          if (!helloSent) return abandon(`protocol: ${frame.type} before the challenge`);
          accept();
          reads.take(frame);
          return;
        case 'path-facts':
          // RN-9 (#1540) — the main side may ask as soon as it has the hello — before its pong to the node's ping.
          if (!helloSent) return abandon('protocol: path-facts before the challenge');
          accept();
          answerControlFacts(frame, send);
          return;
        case 'update':
          // RN-10a (#1675) — the main side may offer as soon as it has the hello — before its pong to the node's ping.
          if (!helloSent) return abandon('protocol: update before the challenge');
          accept();
          offered(frame, send);
          return;
        case 'turn-ended-ack':
          if (!isAccepted) return abandon('protocol: turn-ended-ack before the node was accepted');
          acknowledged(frame);
          return;
        case 'time-probe':
          // RN-10b (J3) — the main side's clock probe: this node's time now (its side-effecting calls' deadlines).
          if (!helloSent) return abandon('protocol: time-probe before the challenge');
          accept();
          send({ type: 'time', id: frame.id, ts: Date.now() });
          return;
        case 'resume-channel':
        case 'resume-refused':
          // RN-10b — the answer to a `resume-turn`, which goes only on an accepted connection.
          if (!isAccepted) return abandon(`protocol: ${frame.type} before the node was accepted`);
          resumer.answer(frame);
          return;
        case 'revoked':
          log('the main host revoked this node: ending every CLI and deleting the credentials');
          void finish(EXIT_REVOKED, { revoked: true });
          return;
        case 'bye':
          lastError = frame.reason;
          turnedAway = !isAccepted;
          log(`the main host closed the connection: ${frame.reason}`);
          socket.close(1000);
          return;
      }
    });
    socket.on('error', (error) => {
      lastError = error.message;
      if (refusedByMainHost(error.message)) turnedAway = true;
    });
    socket.on('close', (code) => {
      if (code === 1013) turnedAway = true; // `busy`: too many handshakes, told after the upgrade.
      clearInterval(heartbeat);
      clearTimeout(acceptTimer);
      reads.close();
      if (control === socket) control = undefined;
      if (accepted === socket) accepted = undefined;
      if (finishing) return;
      if (isAccepted) onControlLost();
      if (isAccepted) lostAt = performance.now();
      setState('offline');
      scheduleReconnect(turnedAway, isAccepted);
    });
  };

  // ── stop ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  const finish = (code: number, how: { revoked?: boolean; updating?: boolean } = {}): Promise<number> => {
    if (finishing$) return finishing$;
    finishing = true;
    finishing$ = (async () => {
      try {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (retryTimer) clearTimeout(retryTimer);
        if (trialTimer) clearTimeout(trialTimer);
        update?.controller.abort('agent-stopping');
        for (const timer of graceTimers) clearTimeout(timer);
        graceTimers.clear();
        const reason = how.revoked ? 'node revoked' : how.updating ? 'agent updating' : 'agent stopping';
        // RN-10b — nothing is re-attached or lingered on: the resumable turns' links end now.
        resumer.abandonAll(reason);
        for (const channel of [...channels]) channel.close(reason);
        if (how.revoked) {
          // C7: no grace — every recorded CLI session is ended now, and the agent does not wait for the executors'
          // confirmations (the node is gone from the main host; nothing it would report is wanted).
          await sweep(0, 'revoked', true).catch((error) => log(`revoked: ${(error as Error).message}`));
        } else {
          // The executors end their trees (SIGTERM, then SIGKILL after the grace); their exits clear the records.
          const deadline = Date.now() + timing.killGraceMs + STOP_BACKSTOP_MS;
          const executorsRunning = () =>
            [...turns.values()].some((t) => t.pid !== undefined && t.cleared === undefined);
          // Until every executor has decided its turn (a record it could not clear is the sweep's below, not a wait's).
          while (Date.now() < deadline && executorsRunning()) {
            await new Promise((r) => setTimeout(r, 25));
          }
          if (ledger.list().length > 0) {
            log(`stop: ${ledger.list().length} CLI(s) still recorded after the grace; ending them by pid`);
            await sweep(0, 'stop', true).catch((error) => log(`stop: ${(error as Error).message}`));
          }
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
        if (turnProxy) await turnProxy.then((p) => p.close()).catch(() => undefined);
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
      // Nothing is written in a home that is not the agent's own (someone else's folder, a damaged marker).
      requireAgentHome(paths);
      makeDir(paths.run, 0o700);
      lock = acquireAgentLock(paths.run);
      // Again, now that no one else can act here: `uninstall` removes the agent's files under this same lock, so a home
      // it emptied between the look above and the lock is not run in.
      requireAgentHome(paths);
      if (!fs.existsSync(paths.credentials)) {
        throw new AgentHomeError(`${paths.credentials} is gone (uninstalled meanwhile?): not running`);
      }
      // The results an earlier agent kept and the main side never acknowledged: sent after the next accepted auth.
      for (const report of reports.list()) {
        pendingEnds.set(turnKey(report), {
          ref: { sessionKey: report.sessionKey, turnId: report.turnId },
          cleared: report.cleared,
        });
      }
    } catch (error) {
      log((error as Error).message);
      finishing = true;
      lock?.release();
      lock = undefined;
      resolveDone(error instanceof AgentLockError ? EXIT_ALREADY_RUNNING : EXIT_FAILURE);
      return;
    }
    setState('starting');
    makeDir(paths.cliCache, 0o700);
    writeFileAtomic(gatePath, GATE_SCRIPT, 0o700);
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
    armTrial();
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
