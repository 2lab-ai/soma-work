/**
 * RN-6 (#1537, .prd/42 §3 `rpc`) — the shape of `rpc` `processes` and `process-control` (main → node, on the turn's
 * data connection). One module for both sides (rules/packaging.md): the node agent answers with it, the main side reads
 * with it.
 *
 *   processes        params `{}` → the turn's CLI tree now ({@link TurnProcessSnapshot}: the node's capacity, the time,
 *                    the session's tree or `null`), as JSON cut in pieces: `n` = how many, `p0` … `p<n-1>` = the text.
 *   process-control  params `{pid, start, action}` (the start time the tab showed, `pause` | `resume`) →
 *                    `{ok: '1', pid, state}` (signalled) or `{ok: '0', reason}` (refused — nothing was signalled).
 *
 * Strict both ways. The node is not trusted (R3, R20): an answer that leaves a piece out, adds an entry nobody asked
 * for, names another session, or carries a field of the wrong shape is a {@link ProcessRpcError} — the main side shows
 * no sample and no done pause for it. A tree too large for one answer keeps its first processes in tree order and still
 * counts them all (`processCount`).
 */
import type {
  NodeCapacity,
  ProcessControlAction,
  ProcessControlResult,
  ProcessSample,
  ProcessState,
  SessionProcessDetail,
} from './types';

/**
 * The most entries one `rpc` answer carries (`MAX_RPC_ENTRIES` of the wire's frames, `packages/remote-node/src/frames.ts`
 * — a test pins them equal). Named, not imported: nothing of the main side but the remote code loads the wire.
 */
export const PROCESS_RPC_MAX_ENTRIES = 32;
/** The longest value of one entry (`MAX_RPC_VALUE` of the wire's frames). */
export const PROCESS_RPC_MAX_VALUE = 16 * 1024;
/**
 * The most UTF-8 bytes the answer's entries may take, as they are written into the frame (JSON, each piece escaped
 * again): under the 1 MiB the main side's data socket receives in one message (`DATA_MAX_PAYLOAD` of
 * `src/remote-node/routes.ts`), with room left for the frame around them.
 */
export const PROCESS_RPC_MAX_ANSWER_BYTES = 1024 * 1024 - 16 * 1024;
/** Pieces of a snapshot: every entry but `n`. */
const MAX_PIECES = PROCESS_RPC_MAX_ENTRIES - 1;
/** The most processes one snapshot lists — far past any tree a turn makes, and the decoder's bound. */
const MAX_PROCESSES = 8192;
/** A start token is `ps lstart` (`Mon Dec  1 10:00:00 2026`): the dashboard's routes take at most this. */
const MAX_START_TOKEN = 64;
const MAX_TEXT = 4096;
const MAX_SESSION_KEY = 512;

/** The turn's CLI tree as the node answers `processes`. */
export interface TurnProcessSnapshot {
  readonly node: NodeCapacity;
  /** Epoch ms of the sample. */
  readonly sampledAt: number;
  /** The session's tree, or `null` when the turn has none (its CLI is not running). */
  readonly session: SessionProcessDetail | null;
}

/** What `process-control` asks: one process of the turn's tree, by pid and the start time the tab showed. */
export interface ProcessControlCall {
  readonly pid: number;
  readonly startToken: string;
  readonly action: ProcessControlAction;
  /**
   * RN-10b (review round 2 of #1679, H2) — when the caller gives up, in the node's own clock (epoch ms; the main side
   * converts its deadline with the clock offset it saw at the node's login): a call that arrives later — delayed on a
   * connection that dropped and came back — is refused `expired` and signals nothing. Sent only to an agent from 0.6.0
   * (an older one refuses the unknown field).
   */
  readonly deadline?: number;
}

/** A call or an answer that is not the shape both sides agreed on. */
export class ProcessRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProcessRpcError';
  }
}

const STATES: readonly ProcessState[] = ['running', 'sleeping', 'stopped', 'zombie', 'other'];
const ROLES: readonly ProcessSample['role'][] = ['root', 'child', 'orphan'];
const REFUSALS = ['not-found', 'stale', 'denied', 'unsupported', 'expired'] as const;
const ACTIONS: readonly ProcessControlAction[] = ['pause', 'resume'];

// ── processes ──

/**
 * The snapshot as `rpc` answer entries. A tree that does not fit — in {@link MAX_PIECES} values, and in
 * {@link PROCESS_RPC_MAX_ANSWER_BYTES} UTF-8 bytes as written into the frame — lists its first processes in tree order
 * (each right after its parent), as many as fit; `processCount` still counts them all.
 */
export function encodeTurnProcessSnapshot(value: TurnProcessSnapshot): Record<string, string> {
  const whole = entriesThatFit(value);
  if (whole) return whole;
  const session = value.session;
  const keeping = (keep: number) =>
    entriesThatFit({ ...value, session: session && { ...session, processes: session.processes.slice(0, keep) } });
  // The most processes that fit (more processes never take fewer bytes): `lo` fits, `hi` does not.
  let lo = 0;
  let hi = session?.processes.length ?? 0;
  if (!session || !keeping(0)) throw new ProcessRpcError('the snapshot does not fit in one answer');
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (keeping(mid)) lo = mid;
    else hi = mid;
  }
  return keeping(lo) as Record<string, string>;
}

/** The entries for `value`, or undefined when they would not fit in one answer (pieces, or bytes on the wire). */
function entriesThatFit(value: TurnProcessSnapshot): Record<string, string> | undefined {
  const text = JSON.stringify(value);
  const pieces: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + PROCESS_RPC_MAX_VALUE);
    // Never between the two halves of a character pair: each piece is a whole string of its own on the wire.
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
    pieces.push(text.slice(at, end));
    at = end;
    if (pieces.length > MAX_PIECES) return undefined;
  }
  if (pieces.length === 0) pieces.push('');
  const out: Record<string, string> = { n: String(pieces.length) };
  pieces.forEach((piece, i) => {
    out[`p${i}`] = piece;
  });
  // As the frame carries them: JSON again (quotes and backslashes escaped), in UTF-8.
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > PROCESS_RPC_MAX_ANSWER_BYTES) return undefined;
  return out;
}

/** The node's answer read back, strictly; `expect.sessionKey` is the session the call was made for. */
export function decodeTurnProcessSnapshot(
  result: Readonly<Record<string, string>>,
  expect: { readonly sessionKey: string },
): TurnProcessSnapshot {
  const n = result.n;
  if (typeof n !== 'string' || !/^[1-9]\d?$/.test(n) || Number(n) > MAX_PIECES) {
    throw new ProcessRpcError('processes: the piece count is not a count');
  }
  const count = Number(n);
  const keys = Object.keys(result);
  if (keys.length !== count + 1) throw new ProcessRpcError('processes: the answer has missing or extra entries');
  let text = '';
  for (let i = 0; i < count; i++) {
    const piece = result[`p${i}`];
    if (typeof piece !== 'string') throw new ProcessRpcError(`processes: piece ${i} is missing`);
    text += piece;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProcessRpcError('processes: the answer is not JSON');
  }
  const value = object(raw, 'processes', ['node', 'sampledAt', 'session']);
  const node = nodeCapacity(value.node);
  const sampledAt = finite(value.sampledAt, 'processes.sampledAt', 0);
  if (value.session === null) return { node, sampledAt, session: null };
  const session = sessionDetail(value.session);
  if (session.sessionKey !== expect.sessionKey) {
    throw new ProcessRpcError('processes: the answer is about another session');
  }
  return { node, sampledAt, session };
}

// ── process-control ──

export function encodeProcessControlCall(call: ProcessControlCall): Record<string, string> {
  return {
    pid: String(call.pid),
    start: call.startToken,
    action: call.action,
    ...(call.deadline !== undefined ? { deadline: String(Math.floor(call.deadline)) } : {}),
  };
}

/** The main side's call read back on the node, strictly. */
export function decodeProcessControlCall(params: Readonly<Record<string, string>>): ProcessControlCall {
  only(params, ['pid', 'start', 'action', 'deadline'], 'process-control');
  const { pid, start, action, deadline } = params;
  if (typeof pid !== 'string' || !/^[1-9]\d{0,9}$/.test(pid) || !Number.isSafeInteger(Number(pid))) {
    throw new ProcessRpcError('process-control: pid must be a process id');
  }
  if (typeof start !== 'string' || start.length === 0 || start.length > MAX_START_TOKEN) {
    throw new ProcessRpcError('process-control: start must be the start time the tab showed');
  }
  if (!(ACTIONS as readonly string[]).includes(action)) {
    throw new ProcessRpcError('process-control: action must be pause or resume');
  }
  if (deadline !== undefined && (!/^\d{1,16}$/.test(deadline) || !Number.isSafeInteger(Number(deadline)))) {
    throw new ProcessRpcError('process-control: deadline must be a time in ms');
  }
  return {
    pid: Number(pid),
    startToken: start,
    action: action as ProcessControlAction,
    ...(deadline !== undefined ? { deadline: Number(deadline) } : {}),
  };
}

export function encodeProcessControlAnswer(result: ProcessControlResult): Record<string, string> {
  return result.ok ? { ok: '1', pid: String(result.pid), state: result.state } : { ok: '0', reason: result.reason };
}

/**
 * The node's answer to a pause or resume, strictly: exactly a done signal for the pid asked about, or exactly one of
 * the known refusals. Anything else is a failure — never shown as done.
 */
export function decodeProcessControlAnswer(
  result: Readonly<Record<string, string>>,
  expect: { readonly pid: number },
): ProcessControlResult {
  if (result.ok === '1') {
    only(result, ['ok', 'pid', 'state'], 'process-control');
    if (result.pid !== String(expect.pid)) throw new ProcessRpcError('process-control: the answer names another pid');
    if (!(STATES as readonly string[]).includes(result.state)) {
      throw new ProcessRpcError('process-control: the answer’s state is not a state');
    }
    return { ok: true, pid: expect.pid, state: result.state as ProcessState };
  }
  if (result.ok === '0') {
    only(result, ['ok', 'reason'], 'process-control');
    if (!(REFUSALS as readonly string[]).includes(result.reason)) {
      throw new ProcessRpcError('process-control: the refusal is not a known one');
    }
    return { ok: false, reason: result.reason as (typeof REFUSALS)[number] };
  }
  throw new ProcessRpcError('process-control: the answer is neither done nor refused');
}

// ── strict readers ──

type Fields = Record<string, unknown>;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function only(value: Readonly<Record<string, unknown>>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ProcessRpcError(`${where}: unexpected ${JSON.stringify(key)}`);
  }
}

function object(raw: unknown, where: string, allowed: readonly string[]): Fields {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ProcessRpcError(`${where} must be an object`);
  }
  only(raw as Fields, allowed, where);
  for (const key of allowed) {
    // Every field but the optional ones is required: the caller lists optional ones itself.
    if (!(key in (raw as Fields)) && !OPTIONAL.has(`${where}.${key}`)) {
      throw new ProcessRpcError(`${where}.${key} is missing`);
    }
  }
  return raw as Fields;
}

const OPTIONAL = new Set([
  'processes.session.cpuCapPercent',
  'processes.session.throttling',
  'processes.process.throttled',
]);

function finite(raw: unknown, where: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new ProcessRpcError(`${where} must be a number from ${min} to ${max}`);
  }
  return raw;
}

function int(raw: unknown, where: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const n = finite(raw, where, min, max);
  if (!Number.isSafeInteger(n)) throw new ProcessRpcError(`${where} must be a whole number`);
  return n;
}

function text(raw: unknown, where: string, max: number, min = 0): string {
  if (typeof raw !== 'string' || raw.length < min || raw.length > max) {
    throw new ProcessRpcError(`${where} must be text of ${min} to ${max} characters`);
  }
  return raw;
}

function bool(raw: unknown, where: string): boolean {
  if (typeof raw !== 'boolean') throw new ProcessRpcError(`${where} must be true or false`);
  return raw;
}

function nodeCapacity(raw: unknown): NodeCapacity {
  const v = object(raw, 'processes.node', [
    'nodeId',
    'platform',
    'cpuCount',
    'cpuBusyPercent',
    'loadAvg1',
    'totalMemBytes',
    'availableMemBytes',
  ]);
  return {
    nodeId: text(v.nodeId, 'processes.node.nodeId', 256),
    platform: text(v.platform, 'processes.node.platform', 32),
    cpuCount: int(v.cpuCount, 'processes.node.cpuCount', 0, 65_536),
    cpuBusyPercent:
      v.cpuBusyPercent === null ? null : finite(v.cpuBusyPercent, 'processes.node.cpuBusyPercent', 0, 100),
    loadAvg1: finite(v.loadAvg1, 'processes.node.loadAvg1', 0, 1_000_000),
    totalMemBytes: int(v.totalMemBytes, 'processes.node.totalMemBytes', 0),
    availableMemBytes: int(v.availableMemBytes, 'processes.node.availableMemBytes', 0),
  };
}

function sessionDetail(raw: unknown): SessionProcessDetail {
  const where = 'processes.session';
  const v = object(raw, where, [
    'sessionKey',
    'nodeId',
    'rootAlive',
    'processCount',
    'stoppedCount',
    'cpuPercent',
    'rssBytes',
    'sampledAt',
    'processes',
    'cpuCapPercent',
    'throttling',
  ]);
  if (!Array.isArray(v.processes) || v.processes.length > MAX_PROCESSES) {
    throw new ProcessRpcError(`${where}.processes must be a list of at most ${MAX_PROCESSES}`);
  }
  const processes = v.processes.map(processSample);
  const processCount = int(v.processCount, `${where}.processCount`, 0);
  const stoppedCount = int(v.stoppedCount, `${where}.stoppedCount`, 0);
  if (processes.length > processCount || stoppedCount > processCount) {
    throw new ProcessRpcError(`${where}: more processes listed or stopped than counted`);
  }
  return {
    sessionKey: text(v.sessionKey, `${where}.sessionKey`, MAX_SESSION_KEY, 1),
    nodeId: text(v.nodeId, `${where}.nodeId`, 256),
    rootAlive: bool(v.rootAlive, `${where}.rootAlive`),
    processCount,
    stoppedCount,
    cpuPercent: finite(v.cpuPercent, `${where}.cpuPercent`, 0),
    rssBytes: int(v.rssBytes, `${where}.rssBytes`, 0),
    sampledAt: finite(v.sampledAt, `${where}.sampledAt`, 0),
    processes,
    ...(v.cpuCapPercent !== undefined ? { cpuCapPercent: finite(v.cpuCapPercent, `${where}.cpuCapPercent`, 0) } : {}),
    ...(v.throttling !== undefined ? { throttling: bool(v.throttling, `${where}.throttling`) } : {}),
  };
}

function processSample(raw: unknown): ProcessSample {
  const where = 'processes.process';
  const v = object(raw, where, [
    'pid',
    'ppid',
    'startToken',
    'depth',
    'role',
    'state',
    'cpuPercent',
    'rssBytes',
    'name',
    'command',
    'cwd',
    'throttled',
  ]);
  if (!(ROLES as readonly unknown[]).includes(v.role)) throw new ProcessRpcError(`${where}.role is not a role`);
  if (!(STATES as readonly unknown[]).includes(v.state)) throw new ProcessRpcError(`${where}.state is not a state`);
  return {
    pid: int(v.pid, `${where}.pid`, 1, 2 ** 31 - 1),
    ppid: int(v.ppid, `${where}.ppid`, 0, 2 ** 31 - 1),
    startToken: text(v.startToken, `${where}.startToken`, MAX_START_TOKEN, 1),
    depth: int(v.depth, `${where}.depth`, 0, MAX_PROCESSES),
    role: v.role as ProcessSample['role'],
    state: v.state as ProcessState,
    cpuPercent: finite(v.cpuPercent, `${where}.cpuPercent`, 0),
    rssBytes: int(v.rssBytes, `${where}.rssBytes`, 0),
    name: text(v.name, `${where}.name`, MAX_TEXT),
    command: text(v.command, `${where}.command`, MAX_TEXT),
    cwd: text(v.cwd, `${where}.cwd`, MAX_TEXT),
    ...(v.throttled !== undefined ? { throttled: bool(v.throttled, `${where}.throttled`) } : {}),
  };
}
