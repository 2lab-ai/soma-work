/**
 * The frames a remote Claude Code process speaks over its channel (#1526, ADR 0004).
 *
 * One channel carries one CLI process. The main side sends `spawn` first, then `stdin`, `stdin-end`, `kill` and
 * `flow`; the node sends `stdout`, `stderr`, `error` and, last, exactly one `exit`. Byte streams travel base64-encoded
 * in pieces of at most {@link MAX_FRAME_DATA_BYTES}; the channel keeps frames in order, so the bytes arrive in order.
 *
 * A `spawn` names no command: the node runs its own copy of the CLI for `cliVersion`, never a path the main side sent.
 * Decoding is strict — an unknown type, a missing or extra field, a signal off the list — and throws; a channel closes
 * on a frame it cannot decode rather than guess.
 *
 * The same connection carries the turn's other channels (#1531, .prd/42 §3, C11): a frame with a `ch` field belongs
 * to one of them — `api` (the node's loopback LLM proxy: one HTTP exchange per `id`), `rpc` (a call and its one
 * answer: `git-credential` from the node, `file-read` from the main side — the file bridge, #1532) and `mcp` (#1532:
 * one JSON-RPC message of a relayed MCP server and the main side's answer). A frame without `ch` is the CLI's stdio.
 * No channel ever gets a connection of its own.
 */

/** The signals a `kill` frame may carry: the ones the SDK and the registry send. */
export const REMOTE_SIGNALS = ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP'] as const;
export type RemoteSignal = (typeof REMOTE_SIGNALS)[number];

/** The most bytes one `stdin`/`stdout`/`stderr` frame carries (before base64). */
export const MAX_FRAME_DATA_BYTES = 64 * 1024;

/**
 * #1533 (RN-4c) — one Slack upload of a node turn: the folder gets it before the CLI starts (the node fetches it with
 * `profile-read`), at `path` relative to the turn's folder.
 */
export interface SpawnUpload {
  /** The main side's id for it in this turn ({@link PROFILE_ID}). */
  readonly id: string;
  /** Where in the turn's folder ({@link isNodeRelativePath}). */
  readonly path: string;
  /** Its size in bytes, at most {@link MAX_PROFILE_FILE_BYTES}. */
  readonly size: number;
}

/**
 * #1533 (RN-4c) — the node profile a turn asks for, with no path of either side in it: the node makes it out of its own
 * paths before the CLI starts — its copy of each plugin bundle (by content hash: its cache, or fetched and checked), a
 * project config root of its own, and the uploads in the turn's folder. A node that cannot make one refuses the spawn.
 */
export interface SpawnProfile {
  /** The plugin bundles, by the SHA-256 (hex) of their canonical bytes (`plugin-bundle.ts`). */
  readonly plugins: readonly string[];
  readonly uploads: readonly SpawnUpload[];
  /**
   * Review R1 of #1553 — those of {@link plugins} whose MCP servers stay off (the main side could not wrap their stdio
   * servers to start from `/`): the node loads them with `--plugin-dir-no-mcp`. Absent: none.
   */
  readonly noMcp?: readonly string[];
}

export interface SpawnFrame {
  readonly type: 'spawn';
  /**
   * The working folder on the node: relative to the node's work root (#1533 — no node path on the wire, so a main side
   * whose HOME is spelled like the node's sends nothing its main-path guard refuses). The node joins it to its root and
   * takes only a folder whose real path lies below the root, making a missing one there. An absolute one is accepted
   * under the same rule, and — on a node without a work root (RN-1's loopback) — only when it already exists. RN-9
   * (#1540): with {@link checkout}, the chosen checkout — an absolute node path inside its allowed root, outside the work
   * root — the card's own folder then being `checkout.cardFolder`.
   */
  readonly cwd: string;
  /** The CLI's arguments (the SDK's flags), without the executable. */
  readonly args: readonly string[];
  /** The session settings that may cross (the main side's allowlist); the node drops forbidden keys again. */
  readonly env: Readonly<Record<string, string>>;
  /** The Claude Code version the main side's SDK pins; the node picks its own executable for it. */
  readonly cliVersion: string;
  /** The main side's id for this turn's process (logs, correlation). */
  readonly turnId: string;
  /**
   * The turn token (#1531, R7): the key the CLI presents to the node's loopback LLM proxy and its git credential
   * helper, and the main side checks on every `api` request and `rpc` call of this turn — bound to (node, session,
   * turn), dead when the turn ends. Not an env value: the node puts it where its own proxy expects it.
   */
  readonly turnToken?: string;
  /** #1533 — the node profile this turn runs with (absent: a main side before RN-4c — none is made). */
  readonly profile?: SpawnProfile;
  /**
   * RN-8 (#1539) — mirror this turn's conversation to the main side ({@link SpawnMirror}). Sent only to an agent of
   * `NODE_MIRROR_AGENT_VERSION` or later (`agentAtLeast`, control-frames); absent, the node sends no `mirror` frame.
   */
  readonly mirror?: SpawnMirror;
  /**
   * RN-9 (#1540, D6) — the card works in an existing checkout its owner chose: `cwd` is then that checkout, an absolute
   * node path (it lies outside the work root, so it cannot go relative to it) inside `checkout.root`, and the card's own
   * folder (where its uploads land) is `checkout.cardFolder`. The node checks the checkout again on its own disk before
   * the CLI starts. Absent: `cwd` is the card's folder (RN-4c). Sent only to an agent of
   * `NODE_CHECKOUT_AGENT_VERSION` or later (`agentAtLeast`, control-frames) — an older one refuses the unknown field.
   */
  readonly checkout?: SpawnCheckout;
}

/**
 * RN-9 (#1540, D6) — what a spawn in a chosen checkout carries besides its `cwd` (the checkout): `root`, the allowed root
 * of the node it was chosen under (a canonical absolute path, not `/` — {@link isNodeCheckout} holds `cwd` inside it),
 * and `cardFolder`, the card's own folder relative to the work root (made there as RN-4c makes it; the uploads go
 * there). The node takes the checkout only when, on its disk at the spawn, the root is its own real path, the checkout
 * is a folder whose real path is itself (no link on its way from the root) and the top of a git checkout.
 */
export interface SpawnCheckout {
  readonly root: string;
  readonly cardFolder: string;
}

/** The longest absolute node path a spawn frame names (`PATH_MAX` is 1024 on macOS, 4096 on Linux). */
const MAX_NODE_ABSOLUTE_PATH = 4096;

/**
 * RN-9 — `text` is a canonical absolute node path: starts with `/`, no empty, `.` or `..` step, no trailing `/` (but
 * `/` itself), no backslash or control character, at most {@link MAX_NODE_ABSOLUTE_PATH} characters.
 */
export function isCanonicalNodePath(text: string): boolean {
  if (typeof text !== 'string' || !text.startsWith('/') || text.length > MAX_NODE_ABSOLUTE_PATH) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
  if (/[\\\x00-\x1f\x7f]/.test(text)) return false;
  if (text === '/') return true;
  return text
    .slice(1)
    .split('/')
    .every((step) => step !== '' && step !== '.' && step !== '..');
}

/**
 * RN-9 — the one rule both sides read for a checkout: two canonical absolute paths, the root not `/`, the path the root
 * itself or below it.
 */
export function isNodeCheckout(checkout: { readonly root: unknown; readonly path: unknown }): boolean {
  const { root, path } = checkout;
  if (typeof root !== 'string' || typeof path !== 'string') return false;
  if (!isCanonicalNodePath(root) || !isCanonicalNodePath(path) || root === '/') return false;
  return path === root || path.startsWith(`${root}/`);
}
export interface StdinFrame {
  readonly type: 'stdin';
  readonly data: string;
}
export interface StdinEndFrame {
  readonly type: 'stdin-end';
}
export interface StdoutFrame {
  readonly type: 'stdout';
  readonly data: string;
}
export interface StderrFrame {
  readonly type: 'stderr';
  readonly data: string;
}
export interface KillFrame {
  readonly type: 'kill';
  readonly signal: RemoteSignal;
}
export interface ExitFrame {
  readonly type: 'exit';
  /** Both null: the CLI never ran (the spawn was refused); an `error` frame came first. */
  readonly code: number | null;
  readonly signal: string | null;
  /**
   * The node confirmed the CLI's whole session is gone (nothing it started is left running). Absent or false: not
   * confirmed — the main side keeps the session held.
   */
  readonly cleared?: boolean;
}
export interface ErrorFrame {
  readonly type: 'error';
  readonly message: string;
}
/** Flow control for stdout: the main side's buffer is full (`pause`) or has room again (`resume`). */
export interface FlowFrame {
  readonly type: 'flow';
  readonly state: 'pause' | 'resume';
}

/** The CLI's stdio and lifecycle (a frame without `ch`). */
export type StdioFrame =
  | SpawnFrame
  | StdinFrame
  | StdinEndFrame
  | StdoutFrame
  | StderrFrame
  | KillFrame
  | ExitFrame
  | ErrorFrame
  | FlowFrame;

// ── the turn's other channels (`ch`, #1531) ───────────────────────────────────────────────────────────────────────

/** The HTTP methods an `api` request may name. */
export const API_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type ApiMethod = (typeof API_METHODS)[number];
/** The most headers one `api` request or response carries, and the longest name, value and path. */
export const MAX_API_HEADERS = 100;
export const MAX_API_HEADER_NAME = 256;
export const MAX_API_HEADER_VALUE = 16 * 1024;
export const MAX_API_PATH = 8 * 1024;
/**
 * The calls an `rpc` frame may name: `git-credential` (node → main, RN-4a: the git credential helper's),
 * `file-read` (main → node, #1532: the file bridge — one piece of a file in the turn's folder), `profile-read`
 * (node → main, #1533: one piece of a plugin bundle, its index or an upload the turn's profile names — `{kind, id,
 * offset, length}` → `{size, data, eof}`) and `path-facts` (main → node, #1534: facts about paths on the node — lstat, stat,
 * a link's target, realpath, a folder's git repository, the home — for the main side's write boundary and secret
 * paths; `path-facts.ts` holds its shape), and (RN-6, #1537) `processes` and `process-control` (main → node: the
 * turn's CLI tree now, and a pause or resume of one process of it by pid and start time — the shape is the process
 * sampler's, `@soma/common/process-sampler/rpc`).
 */
export const RPC_METHODS = [
  'git-credential',
  'file-read',
  'profile-read',
  'path-facts',
  'processes',
  'process-control',
] as const;
export type RpcMethod = (typeof RPC_METHODS)[number];
/** The most entries an `rpc` call's params or answer carries, and the longest value. */
export const MAX_RPC_ENTRIES = 32;
export const MAX_RPC_VALUE = 16 * 1024;
/**
 * An answer's `data` entry (a `file-read` piece, #1532): base64 of at most {@link MAX_FRAME_DATA_BYTES} — the one value
 * that may be longer than {@link MAX_RPC_VALUE}.
 */
const MAX_RPC_DATA_TEXT = Math.ceil(MAX_FRAME_DATA_BYTES / 3) * 4;
/** The longest JSON-RPC message one `mcp` frame carries (#1532). */
export const MAX_MCP_MESSAGE = 4 * 1024 * 1024;
/** #1533 — the most plugin bundles and uploads one profile names, and the largest upload. */
export const MAX_PROFILE_PLUGINS = 32;
export const MAX_PROFILE_UPLOADS = 32;
export const MAX_PROFILE_FILE_BYTES = 64 * 1024 * 1024;
/** #1533 — a plugin bundle's name: the SHA-256 of its canonical bytes, in hex. */
export const PLUGIN_BUNDLE_HASH = /^[0-9a-f]{64}$/;
/** #1533 — an upload's id in a profile. */
export const PROFILE_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** The longest path relative to a node's work root or a turn's folder. */
const MAX_NODE_RELATIVE_PATH = 1024;

/**
 * #1533 — `text` is a path that stays below the folder it is relative to: not empty, not absolute, no `.`, `..` or
 * empty step, no backslash, no control character.
 */
export function isNodeRelativePath(text: string): boolean {
  if (text.length === 0 || text.length > MAX_NODE_RELATIVE_PATH || text.startsWith('/')) return false;
  if (/[\\\x00-\x1f\x7f]/.test(text)) return false;
  return text.split('/').every((step) => step !== '' && step !== '.' && step !== '..');
}

/** A relay's id, as the main side names it in the node CLI's MCP config (`soma-agent mcp-relay <relayId>`). */
export const RELAY_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** node → main: an HTTP request the node's loopback proxy took (its body follows as `body` frames, then `end`). */
export interface ApiRequestFrame {
  readonly ch: 'api';
  readonly type: 'request';
  /** The node's number for this exchange, unique on the connection. */
  readonly id: number;
  readonly method: ApiMethod;
  /** The path and query, as the CLI sent it (`/v1/messages?beta=true`). Never a scheme or a host. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
}
/** main → node: the answer's status and headers (its body follows as `body` frames, then `end`). */
export interface ApiResponseFrame {
  readonly ch: 'api';
  readonly type: 'response';
  readonly id: number;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}
/** Either way: a piece of the request's or the answer's body (base64, at most {@link MAX_FRAME_DATA_BYTES}). */
export interface ApiBodyFrame {
  readonly ch: 'api';
  readonly type: 'body';
  readonly id: number;
  readonly data: string;
}
/** Either way: the body is complete. */
export interface ApiEndFrame {
  readonly ch: 'api';
  readonly type: 'end';
  readonly id: number;
}
/** Either way: the exchange is over without completing (the client went away, the upstream failed). */
export interface ApiAbortFrame {
  readonly ch: 'api';
  readonly type: 'abort';
  readonly id: number;
  readonly message: string;
}
export type ApiFrame = ApiRequestFrame | ApiResponseFrame | ApiBodyFrame | ApiEndFrame | ApiAbortFrame;

/** node → main: one call, answered by exactly one `result` or `fail` with the same `id`. */
export interface RpcCallFrame {
  readonly ch: 'rpc';
  readonly type: 'call';
  readonly id: number;
  readonly method: RpcMethod;
  /** The turn token the caller presented (the main side checks it against the connection's turn). */
  readonly token: string;
  readonly params: Readonly<Record<string, string>>;
}
export interface RpcResultFrame {
  readonly ch: 'rpc';
  readonly type: 'result';
  readonly id: number;
  readonly result: Readonly<Record<string, string>>;
}
export interface RpcFailFrame {
  readonly ch: 'rpc';
  readonly type: 'fail';
  readonly id: number;
  readonly message: string;
}
export type RpcFrame = RpcCallFrame | RpcResultFrame | RpcFailFrame;

/**
 * node → main (#1532): one JSON-RPC message the node CLI sent a relayed MCP server (`soma-agent mcp-relay`), with the
 * turn token its relay presented. Answered by exactly one `response` with the same `id`.
 */
export interface McpRequestFrame {
  readonly ch: 'mcp';
  readonly type: 'request';
  readonly id: number;
  /** Which of the turn's relays (one per relayed server). */
  readonly relayId: string;
  readonly token: string;
  /** The JSON-RPC message, as text (at most {@link MAX_MCP_MESSAGE}). */
  readonly message: string;
}
/** main → node: the answer to a `request` — a JSON-RPC message, or none (the request was a notification). */
export interface McpResponseFrame {
  readonly ch: 'mcp';
  readonly type: 'response';
  readonly id: number;
  readonly message?: string;
}
export type McpFrame = McpRequestFrame | McpResponseFrame;

// ── RN-8 (#1539): the conversation mirror (`ch: 'mirror'`, node → main) ─────────────────────────────────────────

/** The most session files one turn mirrors (its transcript and its subagents' transcripts and metadata). */
export const MAX_MIRROR_FILES = 256;
/** The largest session file the mirror carries; a larger one is not mirrored (the turn's mirror is then lost). */
export const MAX_MIRROR_FILE_BYTES = 1024 * 1024 * 1024;
/** The longest reason a `lost` gives. */
const MAX_MIRROR_REASON = 1024;

/**
 * A session file, relative to the CLI's project folder of the card (`<config>/projects/<project>/`): the session's
 * transcript `<sessionId>.jsonl`, or a subagent's transcript or metadata `<sessionId>/subagents/<name>.jsonl` ·
 * `<name>.meta.json`. Nothing else of the node's disk is ever named.
 */
const MIRROR_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.jsonl|\/subagents\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.(?:jsonl|meta\.json))$/i;
/** The session id a mirror file belongs to: its first 36 characters. */
export const MIRROR_SESSION_ID_LENGTH = 36;

/** Whether `name` is a session file the mirror may carry ({@link MIRROR_FILE}). */
export function isMirrorFile(name: string): boolean {
  return MIRROR_FILE.test(name);
}

/** One session file as one side holds it: its size and the SHA-256 (hex) of its bytes. */
export interface MirrorFileFacts {
  readonly file: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * main → node (in the spawn frame): what the main side holds of the card's session files. The node streams each file
 * from the size held when its own file still begins with exactly those bytes, and from 0 — after a `reset` — when it
 * does not.
 */
export interface SpawnMirror {
  readonly held: readonly MirrorFileFacts[];
}

/** node → main: bytes of a session file at `offset` (base64, at most {@link MAX_FRAME_DATA_BYTES}). */
export interface MirrorPieceFrame {
  readonly ch: 'mirror';
  readonly type: 'piece';
  readonly file: string;
  readonly offset: number;
  readonly data: string;
}
/** node → main: the node's file no longer begins with what the main side holds — drop it; pieces start again at 0. */
export interface MirrorResetFrame {
  readonly ch: 'mirror';
  readonly type: 'reset';
  readonly file: string;
}
/**
 * node → main, after the CLI exited and before the `exit`: every session file of the sessions the turn mirrored, as it
 * is now on the node. The main side calls its copy complete only when it holds exactly these, byte for byte.
 */
export interface MirrorSealFrame {
  readonly ch: 'mirror';
  readonly type: 'seal';
  readonly files: readonly MirrorFileFacts[];
}
/** node → main: this turn's mirror cannot be completed (a cap, an unreadable file) — it proves nothing. */
export interface MirrorLostFrame {
  readonly ch: 'mirror';
  readonly type: 'lost';
  readonly reason: string;
}
export type MirrorFrame = MirrorPieceFrame | MirrorResetFrame | MirrorSealFrame | MirrorLostFrame;

/** A frame of the turn's `api`, `rpc`, `mcp` or (RN-8) `mirror` channel. */
export type TurnChannelFrame = ApiFrame | RpcFrame | McpFrame | MirrorFrame;

export type Frame = StdioFrame | TurnChannelFrame;

/** Whether `frame` belongs to one of the turn's other channels (it has `ch`), not to the CLI's stdio. */
export function isTurnChannelFrame(frame: Frame): frame is TurnChannelFrame {
  return 'ch' in frame;
}

export class FrameProtocolError extends Error {
  constructor(detail: string) {
    super(`invalid frame: ${detail}`);
    this.name = 'FrameProtocolError';
  }
}

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame);
}

export function toWireData(chunk: Uint8Array): string {
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('base64');
}

export function fromWireData(data: string): Buffer {
  return Buffer.from(data, 'base64');
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type Fields = Record<string, unknown>;

function only(value: Fields, keys: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new FrameProtocolError(`unexpected field "${key}" in ${String(value.type)}`);
  }
}

function str(value: Fields, key: string): string {
  const v = value[key];
  if (typeof v !== 'string') throw new FrameProtocolError(`${String(value.type)}.${key} must be a string`);
  return v;
}

function data(value: Fields): string {
  const v = str(value, 'data');
  if (v.length % 4 !== 0 || !BASE64.test(v)) throw new FrameProtocolError(`${String(value.type)}.data must be base64`);
  // The decoded size, from the text alone: refuse an oversized piece before allocating it.
  const padding = v.endsWith('==') ? 2 : v.endsWith('=') ? 1 : 0;
  if ((v.length / 4) * 3 - padding > MAX_FRAME_DATA_BYTES) {
    throw new FrameProtocolError(`${String(value.type)}.data is larger than ${MAX_FRAME_DATA_BYTES} bytes`);
  }
  return v;
}

function nullableInt(value: Fields, key: string): number | null {
  const v = value[key];
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v))
    throw new FrameProtocolError(`${String(value.type)}.${key} must be an integer or null`);
  return v;
}

function nullableStr(value: Fields, key: string): string | null {
  const v = value[key];
  if (v === null) return null;
  if (typeof v !== 'string') throw new FrameProtocolError(`${String(value.type)}.${key} must be a string or null`);
  return v;
}

/** A turn token's shape: printable ASCII without spaces, 16–512 characters (it travels in an HTTP header). */
const TURN_TOKEN = /^[\x21-\x7e]{16,512}$/;

function exchangeId(value: Fields): number {
  const v = value.id;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 0x7fffffff)
    throw new FrameProtocolError(`${String(value.ch)}.${String(value.type)}.id must be a positive integer`);
  return v;
}

function stringMap(
  value: Fields,
  key: string,
  limits: { entries: number; name: number; value: number; data?: number },
) {
  const v = value[key];
  const where = `${String(value.ch)}.${String(value.type)}.${key}`;
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new FrameProtocolError(`${where} must be an object`);
  const entries = Object.entries(v);
  if (entries.length > limits.entries) throw new FrameProtocolError(`${where} has more than ${limits.entries} entries`);
  const out: Record<string, string> = {};
  for (const [name, item] of entries) {
    if (typeof item !== 'string') throw new FrameProtocolError(`${where}.${name} must be a string`);
    // A `data` entry, where allowed, is base64 of one frame's worth of bytes; every other value is short.
    const longest = name === 'data' && limits.data !== undefined ? limits.data : limits.value;
    if (name.length === 0 || name.length > limits.name || item.length > longest)
      throw new FrameProtocolError(`${where}.${name} is too long`);
    if (name === 'data' && limits.data !== undefined && (item.length % 4 !== 0 || !BASE64.test(item)))
      throw new FrameProtocolError(`${where}.data must be base64`);
    out[name] = item;
  }
  return out;
}

const HEADER_LIMITS = { entries: MAX_API_HEADERS, name: MAX_API_HEADER_NAME, value: MAX_API_HEADER_VALUE };
const RPC_LIMITS = { entries: MAX_RPC_ENTRIES, name: 64, value: MAX_RPC_VALUE };
const RPC_RESULT_LIMITS = { ...RPC_LIMITS, data: MAX_RPC_DATA_TEXT };
/** A header name as HTTP allows it (a token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function headers(value: Fields): Record<string, string> {
  const out = stringMap(value, 'headers', HEADER_LIMITS);
  for (const [name, item] of Object.entries(out)) {
    if (!HEADER_NAME.test(name)) throw new FrameProtocolError(`api header name ${JSON.stringify(name)} is not a token`);
    // No line breaks or NUL: a value is put into an HTTP message as it is.
    if (/[\r\n\0]/.test(item)) throw new FrameProtocolError(`api header ${name} carries a control character`);
  }
  return out;
}

function decodeApiFrame(value: Fields): ApiFrame {
  switch (value.type) {
    case 'request': {
      only(value, ['ch', 'type', 'id', 'method', 'path', 'headers']);
      const method = str(value, 'method');
      if (!(API_METHODS as readonly string[]).includes(method))
        throw new FrameProtocolError(`api.request.method ${method} is not allowed`);
      const path = str(value, 'path');
      // A path and query only: never a scheme, a host or a protocol-relative reference.
      if (!path.startsWith('/') || path.startsWith('//') || path.length > MAX_API_PATH || /[\s\0]/.test(path))
        throw new FrameProtocolError('api.request.path must be an absolute path');
      return {
        ch: 'api',
        type: 'request',
        id: exchangeId(value),
        method: method as ApiMethod,
        path,
        headers: headers(value),
      };
    }
    case 'response': {
      only(value, ['ch', 'type', 'id', 'status', 'headers']);
      const status = value.status;
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)
        throw new FrameProtocolError('api.response.status must be an HTTP status');
      return { ch: 'api', type: 'response', id: exchangeId(value), status, headers: headers(value) };
    }
    case 'body':
      only(value, ['ch', 'type', 'id', 'data']);
      return { ch: 'api', type: 'body', id: exchangeId(value), data: data(value) };
    case 'end':
      only(value, ['ch', 'type', 'id']);
      return { ch: 'api', type: 'end', id: exchangeId(value) };
    case 'abort':
      only(value, ['ch', 'type', 'id', 'message']);
      return { ch: 'api', type: 'abort', id: exchangeId(value), message: str(value, 'message') };
    default:
      throw new FrameProtocolError(`unknown api type ${JSON.stringify(value.type)}`);
  }
}

/** #1533 — a spawn frame's profile, strictly: bundle hashes once each, uploads with an id, a place and a size. */
/** RN-9 — a spawn frame's checkout: exactly `{root, cardFolder}`, its `cwd` the checkout inside the root. */
function spawnCheckout(raw: unknown, cwd: string): SpawnCheckout {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new FrameProtocolError('spawn.checkout must be an object');
  const value = raw as Fields;
  only({ ...value, type: 'spawn.checkout' }, ['type', 'root', 'cardFolder']);
  if (!isNodeCheckout({ root: value.root, path: cwd })) {
    throw new FrameProtocolError(
      'spawn.cwd must be the checkout, a canonical absolute path inside spawn.checkout.root',
    );
  }
  if (typeof value.cardFolder !== 'string' || !isNodeRelativePath(value.cardFolder)) {
    throw new FrameProtocolError('spawn.checkout.cardFolder must be a folder relative to the work root');
  }
  return { root: value.root as string, cardFolder: value.cardFolder };
}

function spawnProfile(raw: unknown): SpawnProfile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new FrameProtocolError('spawn.profile must be an object');
  const value = raw as Fields;
  only({ ...value, type: 'spawn.profile' }, ['type', 'plugins', 'uploads', 'noMcp']);
  const { plugins, uploads, noMcp } = value;
  if (!Array.isArray(plugins) || plugins.length > MAX_PROFILE_PLUGINS)
    throw new FrameProtocolError(`spawn.profile.plugins must be a list of at most ${MAX_PROFILE_PLUGINS}`);
  if (!plugins.every((hash) => typeof hash === 'string' && PLUGIN_BUNDLE_HASH.test(hash)))
    throw new FrameProtocolError('spawn.profile.plugins must be bundle hashes');
  if (new Set(plugins).size !== plugins.length) throw new FrameProtocolError('spawn.profile.plugins repeats a bundle');
  if (
    noMcp !== undefined &&
    (!Array.isArray(noMcp) ||
      !noMcp.every((hash) => typeof hash === 'string' && plugins.includes(hash)) ||
      new Set(noMcp).size !== noMcp.length)
  ) {
    throw new FrameProtocolError('spawn.profile.noMcp must name bundles of the profile, once each');
  }
  if (!Array.isArray(uploads) || uploads.length > MAX_PROFILE_UPLOADS)
    throw new FrameProtocolError(`spawn.profile.uploads must be a list of at most ${MAX_PROFILE_UPLOADS}`);
  const places = new Set<string>();
  const ids = new Set<string>();
  const out: SpawnUpload[] = uploads.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new FrameProtocolError('spawn.profile.uploads holds a non-object');
    const upload = item as Fields;
    only({ ...upload, type: 'spawn.profile.upload' }, ['type', 'id', 'path', 'size']);
    const { id, path, size } = upload;
    if (typeof id !== 'string' || !PROFILE_ID.test(id) || ids.has(id))
      throw new FrameProtocolError('spawn.profile.upload.id is not a new upload id');
    if (typeof path !== 'string' || !isNodeRelativePath(path) || places.has(path))
      throw new FrameProtocolError('spawn.profile.upload.path must be a new place inside the folder');
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > MAX_PROFILE_FILE_BYTES)
      throw new FrameProtocolError(`spawn.profile.upload.size must be 0 to ${MAX_PROFILE_FILE_BYTES}`);
    ids.add(id);
    places.add(path);
    return { id, path, size };
  });
  return {
    plugins: [...plugins] as string[],
    uploads: out,
    ...(noMcp === undefined ? {} : { noMcp: [...(noMcp as string[])] }),
  };
}

function decodeRpcFrame(value: Fields): RpcFrame {
  switch (value.type) {
    case 'call': {
      only(value, ['ch', 'type', 'id', 'method', 'token', 'params']);
      const method = str(value, 'method');
      if (!(RPC_METHODS as readonly string[]).includes(method))
        throw new FrameProtocolError(`rpc.call.method ${method} is not known`);
      return {
        ch: 'rpc',
        type: 'call',
        id: exchangeId(value),
        method: method as RpcMethod,
        token: str(value, 'token'),
        params: stringMap(value, 'params', RPC_LIMITS),
      };
    }
    case 'result':
      only(value, ['ch', 'type', 'id', 'result']);
      return {
        ch: 'rpc',
        type: 'result',
        id: exchangeId(value),
        result: stringMap(value, 'result', RPC_RESULT_LIMITS),
      };
    case 'fail':
      only(value, ['ch', 'type', 'id', 'message']);
      return { ch: 'rpc', type: 'fail', id: exchangeId(value), message: str(value, 'message') };
    default:
      throw new FrameProtocolError(`unknown rpc type ${JSON.stringify(value.type)}`);
  }
}

function mcpMessage(value: Fields): string {
  const message = str(value, 'message');
  if (message.length === 0 || message.length > MAX_MCP_MESSAGE)
    throw new FrameProtocolError(`mcp.${String(value.type)}.message must hold 1 to ${MAX_MCP_MESSAGE} characters`);
  return message;
}

function decodeMcpFrame(value: Fields): McpFrame {
  switch (value.type) {
    case 'request': {
      only(value, ['ch', 'type', 'id', 'relayId', 'token', 'message']);
      const relayId = str(value, 'relayId');
      if (!RELAY_ID.test(relayId)) throw new FrameProtocolError('mcp.request.relayId is not a relay id');
      return {
        ch: 'mcp',
        type: 'request',
        id: exchangeId(value),
        relayId,
        token: str(value, 'token'),
        message: mcpMessage(value),
      };
    }
    case 'response':
      only(value, ['ch', 'type', 'id', 'message']);
      return value.message === undefined
        ? { ch: 'mcp', type: 'response', id: exchangeId(value) }
        : { ch: 'mcp', type: 'response', id: exchangeId(value), message: mcpMessage(value) };
    default:
      throw new FrameProtocolError(`unknown mcp type ${JSON.stringify(value.type)}`);
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function mirrorFileName(value: unknown, where: string): string {
  if (typeof value !== 'string' || !isMirrorFile(value)) throw new FrameProtocolError(`${where} is not a session file`);
  return value;
}

function mirrorOffset(value: unknown, where: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new FrameProtocolError(`${where} must be a whole number from 0 to ${max}`);
  return value;
}

/** RN-8 — a list of session files with their facts, strictly: each a session file, once, at most the cap. */
function mirrorFacts(raw: unknown, where: string): MirrorFileFacts[] {
  if (!Array.isArray(raw) || raw.length > MAX_MIRROR_FILES)
    throw new FrameProtocolError(`${where} must be a list of at most ${MAX_MIRROR_FILES}`);
  const seen = new Set<string>();
  return raw.map((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new FrameProtocolError(`${where} holds a non-object`);
    const entry = item as Fields;
    only({ ...entry, type: where }, ['type', 'file', 'size', 'sha256']);
    const file = mirrorFileName(entry.file, `${where}.file`);
    if (seen.has(file)) throw new FrameProtocolError(`${where} names a file twice`);
    seen.add(file);
    const size = mirrorOffset(entry.size, `${where}.size`, MAX_MIRROR_FILE_BYTES);
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256))
      throw new FrameProtocolError(`${where}.sha256 must be a SHA-256 in hex`);
    return { file, size, sha256: entry.sha256 };
  });
}

function spawnMirror(raw: unknown): SpawnMirror {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new FrameProtocolError('spawn.mirror must be an object');
  const value = raw as Fields;
  only({ ...value, type: 'spawn.mirror' }, ['type', 'held']);
  return { held: mirrorFacts(value.held, 'spawn.mirror.held') };
}

function decodeMirrorFrame(value: Fields): MirrorFrame {
  switch (value.type) {
    case 'piece': {
      only(value, ['ch', 'type', 'file', 'offset', 'data']);
      const file = mirrorFileName(value.file, 'mirror.piece.file');
      const bytes = data(value);
      const padding = bytes.endsWith('==') ? 2 : bytes.endsWith('=') ? 1 : 0;
      const length = (bytes.length / 4) * 3 - padding;
      const offset = mirrorOffset(value.offset, 'mirror.piece.offset', MAX_MIRROR_FILE_BYTES - length);
      return { ch: 'mirror', type: 'piece', file, offset, data: bytes };
    }
    case 'reset':
      only(value, ['ch', 'type', 'file']);
      return { ch: 'mirror', type: 'reset', file: mirrorFileName(value.file, 'mirror.reset.file') };
    case 'seal':
      only(value, ['ch', 'type', 'files']);
      return { ch: 'mirror', type: 'seal', files: mirrorFacts(value.files, 'mirror.seal.files') };
    case 'lost': {
      only(value, ['ch', 'type', 'reason']);
      const reason = str(value, 'reason');
      if (reason.length === 0 || reason.length > MAX_MIRROR_REASON)
        throw new FrameProtocolError(`mirror.lost.reason must hold 1 to ${MAX_MIRROR_REASON} characters`);
      return { ch: 'mirror', type: 'lost', reason };
    }
    default:
      throw new FrameProtocolError(`unknown mirror type ${JSON.stringify(value.type)}`);
  }
}

/** Parse one frame, or throw {@link FrameProtocolError}. */
export function decodeFrame(text: string): Frame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FrameProtocolError('not JSON');
  }
  return decodeFrameValue(parsed);
}

/**
 * RN-10b (#1676) — {@link decodeFrame} of a value already parsed (the resumable turn link parses each message once and
 * takes its own `seq` off before the frame is checked).
 */
export function decodeFrameValue(parsed: unknown): Frame {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new FrameProtocolError('not an object');
  const value = parsed as Fields;
  if (value.ch !== undefined) {
    if (value.ch === 'api') return decodeApiFrame(value);
    if (value.ch === 'rpc') return decodeRpcFrame(value);
    if (value.ch === 'mcp') return decodeMcpFrame(value);
    if (value.ch === 'mirror') return decodeMirrorFrame(value);
    throw new FrameProtocolError(`unknown channel ${JSON.stringify(value.ch)}`);
  }
  switch (value.type) {
    case 'spawn': {
      only(value, ['type', 'cwd', 'args', 'env', 'cliVersion', 'turnId', 'turnToken', 'profile', 'checkout', 'mirror']);
      const args = value.args;
      if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
        throw new FrameProtocolError('spawn.args must be a list of strings');
      }
      const env = value.env;
      if (typeof env !== 'object' || env === null || Array.isArray(env))
        throw new FrameProtocolError('spawn.env must be an object');
      for (const [key, v] of Object.entries(env)) {
        if (typeof v !== 'string') throw new FrameProtocolError(`spawn.env.${key} must be a string`);
      }
      const frame: SpawnFrame = {
        type: 'spawn',
        cwd: str(value, 'cwd'),
        args: [...args] as string[],
        env: { ...(env as Record<string, string>) },
        cliVersion: str(value, 'cliVersion'),
        turnId: str(value, 'turnId'),
      };
      // Review R3 R1 (#1540) — a checkout turn's rules travel in its profile (the git writes denied, the program folders
      // kept off): a checkout without one is no frame. A card folder's spawn may still come without (before RN-4c).
      if (value.checkout !== undefined && value.profile === undefined) {
        throw new FrameProtocolError(
          'spawn.checkout needs spawn.profile: a checkout turn always runs with its profile',
        );
      }
      const profiled = value.profile === undefined ? frame : { ...frame, profile: spawnProfile(value.profile) };
      const checkedOut =
        value.checkout === undefined ? profiled : { ...profiled, checkout: spawnCheckout(value.checkout, frame.cwd) };
      const withProfile =
        value.mirror === undefined ? checkedOut : { ...checkedOut, mirror: spawnMirror(value.mirror) };
      if (value.turnToken === undefined) return withProfile;
      const turnToken = str(value, 'turnToken');
      if (!TURN_TOKEN.test(turnToken)) throw new FrameProtocolError('spawn.turnToken is not a token');
      return { ...withProfile, turnToken };
    }
    case 'stdin':
    case 'stdout':
    case 'stderr':
      only(value, ['type', 'data']);
      return { type: value.type, data: data(value) };
    case 'stdin-end':
      only(value, ['type']);
      return { type: 'stdin-end' };
    case 'kill': {
      only(value, ['type', 'signal']);
      const signal = str(value, 'signal');
      if (!(REMOTE_SIGNALS as readonly string[]).includes(signal))
        throw new FrameProtocolError(`kill.signal ${signal} is not allowed`);
      return { type: 'kill', signal: signal as RemoteSignal };
    }
    case 'exit': {
      only(value, ['type', 'code', 'signal', 'cleared']);
      const frame: ExitFrame = { type: 'exit', code: nullableInt(value, 'code'), signal: nullableStr(value, 'signal') };
      if (value.cleared === undefined) return frame;
      if (typeof value.cleared !== 'boolean') throw new FrameProtocolError('exit.cleared must be a boolean');
      return { ...frame, cleared: value.cleared };
    }
    case 'error':
      only(value, ['type', 'message']);
      return { type: 'error', message: str(value, 'message') };
    case 'flow': {
      only(value, ['type', 'state']);
      const state = value.state;
      if (state !== 'pause' && state !== 'resume') throw new FrameProtocolError('flow.state must be pause or resume');
      return { type: 'flow', state };
    }
    default:
      throw new FrameProtocolError(`unknown type ${JSON.stringify(value.type)}`);
  }
}
