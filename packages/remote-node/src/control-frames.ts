/**
 * The control connection between a node agent and the main host (#1528, ADR 0004 §2, .prd/42 §3): one lasting
 * WebSocket the agent dials out to `wss://<main>/agent/connect`. It carries no CLI bytes. A turn's CLI runs on a data
 * channel of its own (`wss://<main>/agent/channel/<channelId>`, the frames of `frames.ts`), which the agent opens when
 * the main side asks with `open-channel`.
 *
 *   main → node   challenge {nonce}             the first frame of every connection; a fresh nonce each time
 *   node → main   auth {nodeId, nonce, ts, sig} Ed25519 over `nodeId|nonce|ts` (`node-auth.ts`)
 *   node → main   hello {agentVersion, os, arch, cores, memBytes, workRoot, cliVersions}
 *   either        ping / pong                   liveness: either end may ping, the other answers pong. The main side
 *                                               sends nothing but challenge and bye to a node it has not accepted, so
 *                                               the first other frame after hello tells the node it is in
 *   main → node   open-channel {channelId, token, sdkVersion, cliVersion}
 *                                               dial `/agent/channel/<channelId>` with `Authorization: Bearer <token>`
 *                                               (one use) and run the CLI that SDK version pins
 *   main → node   revoked {}                    the node is gone from the main host (deleted, or unknown): end every
 *                                               CLI, delete the credentials, exit — and do not come back
 *   either        bye {reason}                  closing on purpose (a refused auth, a shutdown)
 *
 * Decoding is strict like `frames.ts`: an unknown type, a missing or extra field, a value off its format, a frame the
 * sending side may not send — throws, and the connection closes rather than guess. Identifiers and versions are
 * checked to a narrow alphabet because they become URL path segments and file names on the node.
 */
import { FrameProtocolError } from './frames';

export interface ChallengeFrame {
  readonly type: 'challenge';
  readonly nonce: string;
}
export interface AuthFrame {
  readonly type: 'auth';
  readonly nodeId: string;
  readonly nonce: string;
  /** The node's clock, in ms since the epoch; the main side allows `AUTH_MAX_CLOCK_SKEW_MS` either way. */
  readonly ts: number;
  /** Base64 Ed25519 signature of `nodeId|nonce|ts`. */
  readonly sig: string;
}
export interface HelloFrame {
  readonly type: 'hello';
  readonly agentVersion: string;
  readonly os: string;
  readonly arch: string;
  readonly cores: number;
  readonly memBytes: number;
  readonly workRoot: string;
  /** The Claude Code versions the node has in its cache. */
  readonly cliVersions: readonly string[];
}
export interface PingFrame {
  readonly type: 'ping';
}
export interface PongFrame {
  readonly type: 'pong';
}
export interface OpenChannelFrame {
  readonly type: 'open-channel';
  readonly channelId: string;
  /** One-time token for the data channel; sent as `Authorization: Bearer <token>`. */
  readonly token: string;
  /** The Agent SDK version the main side runs: the node's cache key and the npm platform package version. */
  readonly sdkVersion: string;
  /** The Claude Code version that SDK pins; the node's binary must report exactly this. */
  readonly cliVersion: string;
}
export interface RevokedFrame {
  readonly type: 'revoked';
}
export interface ByeFrame {
  readonly type: 'bye';
  readonly reason: string;
}

export type ControlFrame =
  | ChallengeFrame
  | AuthFrame
  | HelloFrame
  | PingFrame
  | PongFrame
  | OpenChannelFrame
  | RevokedFrame
  | ByeFrame;

export type ControlSide = 'main' | 'node';

/** Who may send each frame. */
export const CONTROL_FRAME_SENDER: Readonly<Record<ControlFrame['type'], ControlSide | 'either'>> = {
  challenge: 'main',
  auth: 'node',
  hello: 'node',
  ping: 'either',
  pong: 'either',
  'open-channel': 'main',
  revoked: 'main',
  bye: 'either',
};

/** The longest control frame either end accepts (JSON text). */
export const MAX_CONTROL_FRAME_BYTES = 16 * 1024;

/** Node ids and channel ids: URL path segments and file names. */
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Base64url, at least 128 bits. */
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
/** A header value: printable ASCII, no space. */
const TOKEN = /^[\x21-\x7e]{16,512}$/;
const BASE64 = /^[A-Za-z0-9+/]{1,1024}={0,2}$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;
const PLATFORM_WORD = /^[a-z0-9_]{1,32}$/;
const MAX_CLI_VERSIONS = 64;
const MAX_REASON = 512;
const MAX_PATH = 4096;

/**
 * Whether `text` is a release version (`2.1.321`, `0.3.321`, `1.0.0-beta.1`): digits and dots, an optional
 * prerelease and build part. Never a path — it names a folder in the node's CLI cache.
 */
export function isCliVersion(text: string): boolean {
  return VERSION.test(text);
}

export function encodeControlFrame(frame: ControlFrame): string {
  return JSON.stringify(frame);
}

type Fields = Record<string, unknown>;

function fail(detail: string): never {
  throw new FrameProtocolError(detail);
}

function only(value: Fields, keys: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(`unexpected field "${key}" in ${String(value.type)}`);
  }
  for (const key of keys) {
    if (!(key in value)) fail(`${String(value.type)}.${key} is missing`);
  }
}

function matching(value: Fields, key: string, pattern: RegExp, what: string): string {
  const v = value[key];
  if (typeof v !== 'string' || !pattern.test(v)) fail(`${String(value.type)}.${key} must be ${what}`);
  return v;
}

function bounded(value: Fields, key: string, max: number): string {
  const v = value[key];
  if (typeof v !== 'string' || v.length === 0 || v.length > max)
    fail(`${String(value.type)}.${key} must be a string of 1 to ${max} characters`);
  return v;
}

function count(value: Fields, key: string, max: number): number {
  const v = value[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > max)
    fail(`${String(value.type)}.${key} must be an integer from 0 to ${max}`);
  return v;
}

function version(value: Fields, key: string): string {
  const v = value[key];
  if (typeof v !== 'string' || !isCliVersion(v)) fail(`${String(value.type)}.${key} must be a version`);
  return v;
}

/** Parse one control frame, or throw {@link FrameProtocolError}. With `sender`, a frame that side may not send throws. */
export function decodeControlFrame(text: string, sender?: ControlSide): ControlFrame {
  if (text.length > MAX_CONTROL_FRAME_BYTES) fail(`control frame longer than ${MAX_CONTROL_FRAME_BYTES} bytes`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail('not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail('not an object');
  const value = parsed as Fields;
  const type = value.type;
  if (typeof type !== 'string' || !Object.keys(CONTROL_FRAME_SENDER).includes(type))
    fail(`unknown control frame type ${JSON.stringify(type)}`);
  const allowed = CONTROL_FRAME_SENDER[type as ControlFrame['type']];
  if (sender && allowed !== 'either' && allowed !== sender) fail(`the ${sender} side does not send ${type}`);

  switch (type as ControlFrame['type']) {
    case 'challenge':
      only(value, ['type', 'nonce']);
      return { type: 'challenge', nonce: matching(value, 'nonce', NONCE, 'a base64url nonce') };
    case 'auth':
      only(value, ['type', 'nodeId', 'nonce', 'ts', 'sig']);
      return {
        type: 'auth',
        nodeId: matching(value, 'nodeId', ID, 'an id'),
        nonce: matching(value, 'nonce', NONCE, 'a base64url nonce'),
        ts: count(value, 'ts', Number.MAX_SAFE_INTEGER),
        sig: matching(value, 'sig', BASE64, 'base64'),
      };
    case 'hello': {
      only(value, ['type', 'agentVersion', 'os', 'arch', 'cores', 'memBytes', 'workRoot', 'cliVersions']);
      const list = value.cliVersions;
      if (!Array.isArray(list) || list.length > MAX_CLI_VERSIONS) fail('hello.cliVersions must be a short list');
      const cliVersions = list.map((entry) => {
        if (typeof entry !== 'string' || !isCliVersion(entry)) fail('hello.cliVersions must hold versions');
        return entry;
      });
      return {
        type: 'hello',
        agentVersion: version(value, 'agentVersion'),
        os: matching(value, 'os', PLATFORM_WORD, 'a platform name'),
        arch: matching(value, 'arch', PLATFORM_WORD, 'an architecture name'),
        cores: count(value, 'cores', 65_536),
        memBytes: count(value, 'memBytes', Number.MAX_SAFE_INTEGER),
        workRoot: bounded(value, 'workRoot', MAX_PATH),
        cliVersions,
      };
    }
    case 'ping':
    case 'pong':
    case 'revoked':
      only(value, ['type']);
      return { type: type as 'ping' | 'pong' | 'revoked' };
    case 'open-channel':
      only(value, ['type', 'channelId', 'token', 'sdkVersion', 'cliVersion']);
      return {
        type: 'open-channel',
        channelId: matching(value, 'channelId', ID, 'an id'),
        token: matching(value, 'token', TOKEN, 'a token'),
        sdkVersion: version(value, 'sdkVersion'),
        cliVersion: version(value, 'cliVersion'),
      };
    case 'bye':
      only(value, ['type', 'reason']);
      return { type: 'bye', reason: bounded(value, 'reason', MAX_REASON) };
  }
}
