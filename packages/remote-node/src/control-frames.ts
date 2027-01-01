/**
 * The control connection between a node agent and the main host (#1528, ADR 0004 §2, .prd/42 §3): one lasting
 * WebSocket the agent dials out to `wss://<main>/agent/connect`. It carries no CLI bytes. A turn's CLI runs on a data
 * channel of its own (`wss://<main>/agent/channel/<channelId>`, the frames of `frames.ts`), which the agent opens when
 * the main side asks with `open-channel`.
 *
 *   main → node   challenge {nonce}             the first frame of every connection; a fresh nonce each time
 *   node → main   auth {nodeId, nonce, ts, sig} Ed25519 over `nodeId|nonce|ts` (`node-auth.ts`)
 *   node → main   hello {agentVersion, os, arch, cores, memBytes, workRoot, cliVersions, liveTurns}
 *                                               `liveTurns`: the turns whose CLI session the node has not yet
 *                                               confirmed gone (running, or ended without confirmation) — what the
 *                                               main side compares with the turns it holds after a reconnect
 *   either        ping / pong                   liveness: either end may ping, the other answers pong. The main side
 *                                               sends nothing but challenge and bye to a node it has not accepted, so
 *                                               the first other frame after hello tells the node it is in
 *   main → node   open-channel {channelId, token, sdkVersion, cliVersion, sessionKey, turnId}
 *                                               dial `/agent/channel/<channelId>` at once with `Authorization: Bearer
 *                                               <token>` (one use, short-lived), then get the CLI that SDK version
 *                                               pins and run it there for that session's turn
 *   node → main   turn-ended {sessionKey, turnId, cleared}
 *                                               every turn's final result (whatever its data connection did), and a
 *                                               later confirmation that its CLI session is gone: `cleared` = nothing of
 *                                               it runs any more. Idempotent; kept by the node (on disk) until the main
 *                                               side acknowledges it, and sent again after every accepted auth until
 *                                               then. The main side may see one turn's end more than once (this, the
 *                                               data connection's `exit`) — it ignores repeats
 *   main → node   turn-ended-ack {sessionKey, turnId, cleared}
 *                                               the main side has that report: the node stops sending it
 *   main → node   read {id, query}              RN-7 (#1538): read something of a node card's folder (`node-reads.ts` —
 *                                               its checkouts, its work branches, a file), turn or no turn. The node
 *                                               answers with the first `read-piece` (or `read-failed`) and holds the
 *                                               answer while the main side reads it
 *   main → node   read-next {id, offset}        the next piece of that answer, from `offset`
 *   node → main   read-piece {id, size, offset, data}
 *                                               one piece (base64, at most 64 KiB) of an answer of `size` bytes
 *   node → main   read-failed {id, reason}      the read is refused (out of the card folder, a link, too large, …) or
 *                                               its answer is no longer held
 *   main → node   path-facts {id, query}        RN-9 (#1540): facts about paths on the node with no turn running (an
 *                                               owner allowing a root, a card's owner choosing its checkout) — RN-5's
 *                                               `path-facts` query as JSON text (`path-facts.ts`), at most
 *                                               {@link MAX_CONTROL_PATH_FACTS_PATHS} paths. Sent only to an agent from
 *                                               {@link NODE_CHECKOUT_AGENT_VERSION} on (`agentAtLeast`)
 *   node → main   path-facts-answer {id, answer} that query's answer (RN-5's `path-facts` answer as JSON text) — once
 *   node → main   path-facts-failed {id, reason} the query is refused (malformed, too many at once) — once
 *   main → node   update {version, sha256, size} RN-10a (#1675): the main host serves a newer agent bundle — fetch it
 *                                               (`GET /agent/bundle/<sha256>.mjs`), check its size and sha256 against
 *                                               these before it goes anywhere near its place, swap it in and restart into
 *                                               it; never while a turn is live. Sent only to an agent from
 *                                               {@link NODE_UPDATE_AGENT_VERSION} on (`agentAtLeast`)
 *   node → main   update-deferred {version}     a turn is live (or one came while it fetched): offer again later
 *   node → main   updating {version}            checked and in place: the agent restarts into it now
 *   node → main   update-failed {version, reason}
 *                                               not updated, for one of {@link UPDATE_FAILURE_REASONS} — the answer to an
 *                                               offer, or (once, after the agent is accepted) the report of a new bundle
 *                                               that did not come up and was rolled back (`boot-failed`)
 *   node → main   resume-turn {sessionKey, turnId, resume}
 *                                               RN-10b (#1676): the data connection of that turn was lost while its CLI
 *                                               runs — re-attach it, proving the turn with the secret its `open-channel`
 *                                               carried (`resume`); sent on the control connection the main side accepted
 *                                               last. Only for a turn whose `open-channel` carried `resume`
 *   main → node   resume-channel {sessionKey, turnId, channelId, token}
 *                                               dial `/agent/channel/<channelId>` with this one-time token (bound to this
 *                                               control connection, as every channel token) and carry the turn's link on
 *                                               it (`turn-link.ts`: resume exchange, then what the other end missed)
 *   main → node   resume-refused {sessionKey, turnId, reason}
 *                                               that turn cannot be re-attached ({@link RESUME_REFUSALS}): end it
 *   main → node   channel-unwanted {channelId}  nobody waits for the channel of that `open-channel` any more (its turn was
 *                                               stopped): do not dial it. Only to an agent that lets a turn wait first
 *                                               ({@link NODE_WAITS_AGENT_VERSION})
 *   main → node   time-probe {id}               RN-10b review R3 (J3): what time is it on the node? Asked on the main
 *                                               side's keep-alive rounds, only of an agent from 0.6.0 — the clock offset a
 *                                               side-effecting call's deadline is converted with stays fresh
 *   node → main   time {id, ts}                 the node's clock (epoch ms) when it answered that probe
 *   main → node   revoked {}                    the node is gone from the main host (deleted, or unknown): end every
 *                                               CLI at once, delete the credentials, exit — and do not come back
 *   either        bye {reason}                  closing on purpose (a refused auth, a shutdown)
 *
 * Decoding is strict like `frames.ts`: an unknown type, a missing or extra field, a value off its format, a frame the
 * sending side may not send — throws, and the connection closes rather than guess. Identifiers and versions are
 * checked to a narrow alphabet because they become URL path segments and file names on the node.
 */
import { FrameProtocolError } from './frames';
import { MAX_NODE_READ_ANSWER_BYTES, MAX_NODE_READ_PIECE_BYTES, MAX_NODE_READ_QUERY_BYTES } from './node-read-limits';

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
  /** The turns whose CLI session the node has not yet confirmed gone. */
  readonly liveTurns: readonly TurnRef[];
}
/** A turn, as both ends name it: the main side's session key and its turn id. */
export interface TurnRef {
  readonly sessionKey: string;
  readonly turnId: string;
}
export interface PingFrame {
  readonly type: 'ping';
}
export interface PongFrame {
  readonly type: 'pong';
}
export interface OpenChannelFrame {
  readonly type: 'open-channel';
  /**
   * RN-10b (#1676) — the turn's resume secret: the turn's data channel is a resumable turn link (`turn-link.ts`), and a
   * later `resume-turn` proves the turn with this. Sent only to an agent of {@link NODE_RESUME_AGENT_VERSION} or later
   * (an older one refuses the field); kept by the node in memory only, by the main side only as a hash.
   */
  readonly resume?: string;
  readonly channelId: string;
  /** One-time token for the data channel; sent as `Authorization: Bearer <token>`. */
  readonly token: string;
  /** The Agent SDK version the main side runs: the node's cache key and the npm platform package version. */
  readonly sdkVersion: string;
  /** The Claude Code version that SDK pins; the node's binary must report exactly this. */
  readonly cliVersion: string;
  /** The session and turn this data connection is for (`turn-ended` and `hello.liveTurns` name them back). */
  readonly sessionKey: string;
  readonly turnId: string;
  /**
   * #1768 — how long (ms) the node may let the turn wait for an earlier one of its session before it dials: its token
   * lives a little longer. Sent only to an agent of {@link NODE_WAITS_AGENT_VERSION} or later (an older one refuses the
   * field), and only for a card that ran there before. Absent, the token is one for a dial at once: if there is an earlier
   * one all the same (a main side from before this field), the turn waits behind its connection.
   */
  readonly waitMs?: number;
}
export interface TurnEndedFrame {
  readonly type: 'turn-ended';
  readonly sessionKey: string;
  readonly turnId: string;
  /** The node confirmed the turn's whole CLI session is gone. False: not confirmed (the main side keeps its hold). */
  readonly cleared: boolean;
}
/** The main side has the node's `turn-ended` for this turn (with this `cleared`): the node stops sending it. */
export interface TurnEndedAckFrame {
  readonly type: 'turn-ended-ack';
  readonly sessionKey: string;
  readonly turnId: string;
  readonly cleared: boolean;
}
/** RN-7 (#1538) — main → node: read something of a node card's folder (`node-reads.ts`). */
export interface ReadFrame {
  readonly type: 'read';
  /** The main side's number for this read, unique on the connection. */
  readonly id: number;
  /** The query (`encodeNodeReadQuery`): JSON text. */
  readonly query: string;
}
/** main → node: the next piece of a read's answer, from `offset`. */
export interface ReadNextFrame {
  readonly type: 'read-next';
  readonly id: number;
  readonly offset: number;
}
/** node → main: one piece of a read's answer — `size` is the whole answer's. */
export interface ReadPieceFrame {
  readonly type: 'read-piece';
  readonly id: number;
  readonly size: number;
  readonly offset: number;
  /** Base64 of at most {@link MAX_NODE_READ_PIECE_BYTES} bytes ('' for an empty answer). */
  readonly data: string;
}
/** node → main: the read is refused, or its answer is no longer held. */
export interface ReadFailedFrame {
  readonly type: 'read-failed';
  readonly id: number;
  readonly reason: string;
}
/** RN-9 (#1540) — main → node: path facts with no turn running (RN-5's query, as JSON text). */
export interface PathFactsFrame {
  readonly type: 'path-facts';
  /** The main side's number for this question, unique on the connection. */
  readonly id: number;
  readonly query: string;
}
/** RN-9 — node → main: the answer to `path-facts` `id` (RN-5's answer, as JSON text). */
export interface PathFactsAnswerFrame {
  readonly type: 'path-facts-answer';
  readonly id: number;
  readonly answer: string;
}
/** RN-9 — node → main: `path-facts` `id` is refused. */
export interface PathFactsFailedFrame {
  readonly type: 'path-facts-failed';
  readonly id: number;
  readonly reason: string;
}
/**
 * RN-10a (#1675) — why a node did not update, as a fixed code (the dashboard and the audit ledger show it; never free
 * text from the node):
 *   not-installed   the agent does not run from its installed bundle (`<agent home>/bin/soma-agent.mjs`, a file)
 *   unsafe-folder   the agent home's `bin/` is not a folder of its own (a link, another owner, writable by others, not
 *                   in the home): nothing is fetched or written through it (review round 1 of #1678, F3)
 *   too-large       the offered size is past {@link MAX_AGENT_BUNDLE_BYTES}
 *   download-failed the bundle could not be fetched from the main host
 *   size-mismatch   the bytes fetched are not the offered size
 *   hash-mismatch   the bytes fetched do not hash to the offered sha256
 *   write-failed    the bundle could not be put in place (nothing replaced)
 *   check-failed    the new bundle does not run on this node, or names another version (nothing replaced)
 *   restart-failed  the agent could not restart into it (the previous bundle put back)
 *   boot-failed     the new bundle did not reach the main host after its restarts: the previous one put back
 */
export const UPDATE_FAILURE_REASONS = [
  'not-installed',
  'unsafe-folder',
  'too-large',
  'download-failed',
  'size-mismatch',
  'hash-mismatch',
  'write-failed',
  'check-failed',
  'restart-failed',
  'boot-failed',
] as const;
export type UpdateFailureReason = (typeof UPDATE_FAILURE_REASONS)[number];

/** RN-10a — main → node: the agent bundle the main host serves (newer than the node's). */
export interface UpdateFrame {
  readonly type: 'update';
  readonly version: string;
  /** Hex sha256 of the bundle: its name under `/agent/bundle/`, and what its bytes must hash to. */
  readonly sha256: string;
  /** Its size in bytes, at most {@link MAX_AGENT_BUNDLE_BYTES}. */
  readonly size: number;
}
/** RN-10a — node → main: a turn is live; the update waits. */
export interface UpdateDeferredFrame {
  readonly type: 'update-deferred';
  readonly version: string;
}
/** RN-10a — node → main: the bundle is checked and in place; the agent restarts into it now. */
export interface UpdatingFrame {
  readonly type: 'updating';
  readonly version: string;
}
/** RN-10a — node → main: not updated to `version`, for `reason`. */
export interface UpdateFailedFrame {
  readonly type: 'update-failed';
  readonly version: string;
  readonly reason: UpdateFailureReason;
}
/**
 * RN-10b (#1676) — why a `resume-turn` was refused, as a fixed code (never free text):
 *   unknown-turn  no turn of this node with that session and turn id can be re-attached (it ended, its window passed,
 *                 it was never this node's, or the main host restarted)
 *   bad-secret    the secret is not that turn's
 *   busy          the main host cannot take a re-attach right now — not the turn's end: the node asks again after a
 *                 pause, inside the window (review round 1 of #1679, G2; re-attach tokens no longer count against the
 *                 node's unused-token cap, so the main host does not send it today)
 */
export const RESUME_REFUSALS = ['unknown-turn', 'bad-secret', 'busy'] as const;
export type ResumeRefusal = (typeof RESUME_REFUSALS)[number];

/** RN-10b — node → main: re-attach this turn's data channel (its connection was lost). */
export interface ResumeTurnFrame {
  readonly type: 'resume-turn';
  readonly sessionKey: string;
  readonly turnId: string;
  /** The secret the turn's `open-channel` carried. */
  readonly resume: string;
}
/** RN-10b — main → node: the turn's new data connection (a one-time channel token, as `open-channel`'s). */
export interface ResumeChannelFrame {
  readonly type: 'resume-channel';
  readonly sessionKey: string;
  readonly turnId: string;
  readonly channelId: string;
  readonly token: string;
}
/** RN-10b (J3) — main → node: answer with your clock. */
export interface TimeProbeFrame {
  readonly type: 'time-probe';
  readonly id: number;
}
/** RN-10b (J3) — node → main: the node's clock (epoch ms) as it answered probe `id`. */
export interface TimeFrame {
  readonly type: 'time';
  readonly id: number;
  readonly ts: number;
}
/** RN-10b — main → node: that turn cannot be re-attached; the node ends it. */
export interface ResumeRefusedFrame {
  readonly type: 'resume-refused';
  readonly sessionKey: string;
  readonly turnId: string;
  readonly reason: ResumeRefusal;
}
/** #1768 — main → node: nobody waits for that channel any more; a turn that waits for an earlier one is not opened. */
export interface ChannelUnwantedFrame {
  readonly type: 'channel-unwanted';
  readonly channelId: string;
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
  | ByeFrame
  | TurnEndedFrame
  | TurnEndedAckFrame
  | ReadFrame
  | ReadNextFrame
  | ReadPieceFrame
  | ReadFailedFrame
  | PathFactsFrame
  | PathFactsAnswerFrame
  | PathFactsFailedFrame
  | UpdateFrame
  | UpdateDeferredFrame
  | UpdatingFrame
  | UpdateFailedFrame
  | ResumeTurnFrame
  | ResumeChannelFrame
  | ResumeRefusedFrame
  | ChannelUnwantedFrame
  | TimeProbeFrame
  | TimeFrame;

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
  'turn-ended': 'node',
  'turn-ended-ack': 'main',
  read: 'main',
  'read-next': 'main',
  'read-piece': 'node',
  'read-failed': 'node',
  'path-facts': 'main',
  'path-facts-answer': 'node',
  'path-facts-failed': 'node',
  update: 'main',
  'update-deferred': 'node',
  updating: 'node',
  'update-failed': 'node',
  'resume-turn': 'node',
  'resume-channel': 'main',
  'resume-refused': 'main',
  'channel-unwanted': 'main',
  'time-probe': 'main',
  time: 'node',
};

/** Each frame's fields besides `type`, in order — what the decoder accepts, and the table `.prd/42` §3 shows. */
export const CONTROL_FRAME_FIELDS: Readonly<Record<ControlFrame['type'], readonly string[]>> = {
  challenge: ['nonce'],
  auth: ['nodeId', 'nonce', 'ts', 'sig'],
  hello: ['agentVersion', 'os', 'arch', 'cores', 'memBytes', 'workRoot', 'cliVersions', 'liveTurns'],
  ping: [],
  pong: [],
  'open-channel': ['channelId', 'token', 'sdkVersion', 'cliVersion', 'sessionKey', 'turnId'],
  revoked: [],
  bye: ['reason'],
  'turn-ended': ['sessionKey', 'turnId', 'cleared'],
  'turn-ended-ack': ['sessionKey', 'turnId', 'cleared'],
  read: ['id', 'query'],
  'read-next': ['id', 'offset'],
  'read-piece': ['id', 'size', 'offset', 'data'],
  'read-failed': ['id', 'reason'],
  'path-facts': ['id', 'query'],
  'path-facts-answer': ['id', 'answer'],
  'path-facts-failed': ['id', 'reason'],
  update: ['version', 'sha256', 'size'],
  'update-deferred': ['version'],
  updating: ['version'],
  'update-failed': ['version', 'reason'],
  'resume-turn': ['sessionKey', 'turnId', 'resume'],
  'resume-channel': ['sessionKey', 'turnId', 'channelId', 'token'],
  'resume-refused': ['sessionKey', 'turnId', 'reason'],
  'channel-unwanted': ['channelId'],
  'time-probe': ['id'],
  time: ['id', 'ts'],
};

/**
 * RN-10b (#1676) — fields a frame may carry or leave out (after its {@link CONTROL_FRAME_FIELDS}); the table marks them
 * `(선택)`. Each is sent only to an agent that knows it (`agentAtLeast`).
 */
export const CONTROL_FRAME_OPTIONAL_FIELDS: Readonly<Partial<Record<ControlFrame['type'], readonly string[]>>> = {
  'open-channel': ['resume', 'waitMs'],
};

const SENDER_LABEL: Readonly<Record<ControlSide | 'either', string>> = {
  main: '메인 → 노드',
  node: '노드 → 메인',
  either: '양쪽',
};

/**
 * The control frames as the markdown table in `.prd/42` §3 — generated from {@link CONTROL_FRAME_SENDER} and
 * {@link CONTROL_FRAME_FIELDS}, and a test holds the document to it character for character.
 */
export function controlFrameTable(): string {
  const rows = (Object.keys(CONTROL_FRAME_FIELDS) as Array<ControlFrame['type']>).map((type) => {
    const fields = [
      ...CONTROL_FRAME_FIELDS[type].map((f) => `\`${f}\``),
      ...(CONTROL_FRAME_OPTIONAL_FIELDS[type] ?? []).map((f) => `\`${f}\`(선택)`),
    ];
    return `| \`${type}\` | ${SENDER_LABEL[CONTROL_FRAME_SENDER[type]]} | ${fields.length === 0 ? '—' : fields.join(' · ')} |`;
  });
  return ['| 프레임 | 보내는 쪽 | 필드 (`type` 말고) |', '|---|---|---|', ...rows].join('\n');
}

/** The longest control frame either end accepts (JSON text). */
export const MAX_CONTROL_FRAME_BYTES = 256 * 1024;
/** RN-10a (#1675) — the largest agent bundle an `update` offers (bytes); the bundle is a few MiB. */
export const MAX_AGENT_BUNDLE_BYTES = 64 * 1024 * 1024;
/** The most turns one `hello` lists. */
export const MAX_LIVE_TURNS = 256;
/** The longest `open-channel.waitMs` (ms). */
export const MAX_OPEN_WAIT_MS = 60 * 60_000;

/** Node ids and channel ids: URL path segments and file names. */
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Base64url, at least 128 bits. */
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
/** A header value: printable ASCII, no space. */
const TOKEN = /^[\x21-\x7e]{16,512}$/;
/** RN-10b — a turn's resume secret: base64url, at least 256 bits. */
const RESUME_SECRET = /^[A-Za-z0-9_-]{43,128}$/;
const BASE64 = /^[A-Za-z0-9+/]{1,1024}={0,2}$/;
/** Session keys and turn ids: the main side's own names, printable ASCII without a space. */
const SESSION_KEY = /^[\x21-\x7e]{1,256}$/;
const TURN_ID = /^[\x21-\x7e]{1,128}$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;
const PLATFORM_WORD = /^[a-z0-9_]{1,32}$/;
/** RN-10a — a hex sha256, lower case (the bundle route's own spelling). */
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_CLI_VERSIONS = 64;
const MAX_REASON = 512;
const MAX_PATH = 4096;
/** A read's id: a positive whole number below 2³¹. */
const MAX_READ_ID = 0x7fffffff;
/** A read piece's data: base64 (possibly empty) of at most one piece. */
const PIECE_DATA = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_PIECE_TEXT = Math.ceil(MAX_NODE_READ_PIECE_BYTES / 3) * 4;

/** RN-9 — a `path-facts` question's id: a positive whole number below 2³¹. */
const MAX_PATH_FACTS_ID = 0x7fffffff;
/** RN-9 — a `path-facts` query's text: its paths (each at most 4096) and three flags, with room for the JSON. */
const MAX_PATH_FACTS_QUERY = 48 * 1024;
/** RN-9 — a `path-facts` answer's text: within one control frame, with room for the frame itself. */
const MAX_PATH_FACTS_ANSWER = MAX_CONTROL_FRAME_BYTES - 1024;

/**
 * RN-9 (#1540) — the most paths one control `path-facts` call asks about: its answer (each path's facts are at most a few
 * of its spellings) fits one control frame. A turn's own `path-facts` (on its data connection) asks up to 29.
 */
export const MAX_CONTROL_PATH_FACTS_PATHS = 8;

/**
 * Whether `text` is a release version (`2.1.321`, `0.3.321`, `1.0.0-beta.1`): digits and dots, an optional
 * prerelease and build part. Never a path — it names a folder in the node's CLI cache.
 */
export function isCliVersion(text: string): boolean {
  return VERSION.test(text);
}

/**
 * RN-6 (#1537) — the first agent version that answers a turn's `processes` and `process-control` calls. An older agent
 * does not know them and ends the turn's channel on the call, so the main side never asks it.
 */
export const NODE_PROCESSES_AGENT_VERSION = '0.1.1';

/**
 * RN-7 (#1538) — the first agent version that answers the control connection's `read` (review R1 of #1611, F1): an
 * agent before it decodes `read` as a protocol error and ends its control connection — and with it every turn of the
 * node. The main side sends a `read` only to a node whose `hello.agentVersion` is at least this (`agentAtLeast`).
 */
export const NODE_READS_AGENT_VERSION = '0.2.0';

/**
 * RN-8 (#1539) — the first agent version that mirrors a turn's conversation (`spawn.mirror`, the `mirror` frames): an
 * agent before it decodes a spawn frame that carries `mirror` as a protocol error and ends the turn's channel. The main
 * side asks only a node whose `hello.agentVersion` is at least this (`agentAtLeast`).
 */
export const NODE_MIRROR_AGENT_VERSION = '0.3.0';

/**
 * RN-9 (#1540) — the first agent version that works in a chosen checkout: it decodes a spawn frame's `checkout` and
 * answers the control `path-facts`. RN-7 (#1538) took 0.2.0, RN-8a (#1627) 0.3.0. An older agent would refuse the frame
 * (an unknown field — a failed turn) or end its control connection (an unknown control frame — every turn with it): the
 * main side sends neither to it (`agentAtLeast`), and offers its owner no checkout (update the agent — run the install
 * line again).
 */
export const NODE_CHECKOUT_AGENT_VERSION = '0.4.0';

/**
 * RN-10a (#1675, A52 "버전이 맞지 않는 노드에는 새 배치를 하지 않는다") — the oldest agent the main side starts a turn on.
 * 0.1.0 named agents from before the turn protocol the main side speaks (RN-4's spawn fields — turn token, profile, MCP
 * relay) as well as after it, so a spawn to it may not be understood; from 0.1.1 on every later difference has a gate
 * of its own (processes, reads, mirror, checkout — `agentAtLeast`). A node below it is refused a turn before anything is
 * sent (the install line once more). A node whose agent is merely older than the served bundle is not: it runs turns
 * as before while its update waits for it to be idle.
 */
export const NODE_TURN_AGENT_FLOOR = '0.1.1';

/**
 * RN-10a (#1675) — the first agent version that updates itself: it answers the control connection's `update` (and sends
 * `update-deferred` · `updating` · `update-failed`). RN-9 took 0.4.0. An older agent would end its control connection on
 * the frame — every turn with it — so the main side never offers it one (`agentAtLeast`): 0.4.0 → 0.5.0 is the owner's
 * last manual install (the install line once more).
 */
export const NODE_UPDATE_AGENT_VERSION = '0.5.0';

/**
 * RN-10b (#1676, A52) — the first agent version whose turns survive a short connection drop: it takes `open-channel`'s
 * `resume` (the turn's data channel is then a resumable turn link, `turn-link.ts`), sends `resume-turn` and answers
 * `resume-channel` · `resume-refused`. An older one refuses the unknown field — so it is never sent one, and its turns
 * keep the plain channel (a drop ends the turn, as before).
 */
export const NODE_RESUME_AGENT_VERSION = '0.6.0';
/**
 * The first agent version that lets a turn wait for the CLI of an earlier turn of its session before it dials the data
 * connection (#1768): its channel token lives as long as it waits, and it is told when nobody wants the channel any more
 * (`channel-unwanted`). A turn it cannot keep on its disk it answers with
 * `turn-ended`, so nobody waits for that one. An older agent dials at once, or not at all.
 */
export const NODE_WAITS_AGENT_VERSION = '0.7.1';

/** `[major, minor, patch, prerelease?]` of a release version, or null when `text` is not one. */
function releaseOf(text: string): [number, number, number, boolean] | null {
  if (!VERSION.test(text)) return null;
  const core = text.split('+')[0];
  const [nums, pre] = [core.split('-')[0], core.includes('-')];
  const [major, minor, patch] = nums.split('.').map((n) => Number(n));
  return [major, minor, patch, pre];
}

/** Whether the agent's `hello.agentVersion` is `min` or later (a prerelease of a version is below it). */
export function agentAtLeast(agentVersion: string, min: string): boolean {
  const have = releaseOf(agentVersion);
  const need = releaseOf(min);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return (have[i] as number) > (need[i] as number);
  }
  return !have[3] || need[3];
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

function count(value: Fields, key: string, max: number, min = 0): number {
  const v = value[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max)
    fail(`${String(value.type)}.${key} must be an integer from ${min} to ${max}`);
  return v;
}

function turnRef(value: unknown, where: string): TurnRef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${where} must be an object`);
  const entry = value as Fields;
  for (const key of Object.keys(entry)) {
    if (key !== 'sessionKey' && key !== 'turnId') fail(`unexpected field "${key}" in ${where}`);
  }
  const { sessionKey, turnId } = entry;
  if (typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey))
    fail(`${where}.sessionKey must be a session key`);
  if (typeof turnId !== 'string' || !TURN_ID.test(turnId)) fail(`${where}.turnId must be a turn id`);
  return { sessionKey, turnId };
}

function readId(value: Fields): number {
  const id = count(value, 'id', MAX_READ_ID);
  if (id === 0) fail(`${String(value.type)}.id must be a positive whole number`);
  return id;
}

/** RN-9 — a `path-facts` question's id. */
function pathFactsId(value: Fields): number {
  const id = count(value, 'id', MAX_PATH_FACTS_ID);
  if (id === 0) fail(`${String(value.type)}.id must be a positive whole number`);
  return id;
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
      only(value, ['type', ...CONTROL_FRAME_FIELDS.challenge]);
      return { type: 'challenge', nonce: matching(value, 'nonce', NONCE, 'a base64url nonce') };
    case 'auth':
      only(value, ['type', ...CONTROL_FRAME_FIELDS.auth]);
      return {
        type: 'auth',
        nodeId: matching(value, 'nodeId', ID, 'an id'),
        nonce: matching(value, 'nonce', NONCE, 'a base64url nonce'),
        ts: count(value, 'ts', Number.MAX_SAFE_INTEGER),
        sig: matching(value, 'sig', BASE64, 'base64'),
      };
    case 'hello': {
      only(value, ['type', ...CONTROL_FRAME_FIELDS.hello]);
      const list = value.cliVersions;
      if (!Array.isArray(list) || list.length > MAX_CLI_VERSIONS) fail('hello.cliVersions must be a short list');
      const cliVersions = list.map((entry) => {
        if (typeof entry !== 'string' || !isCliVersion(entry)) fail('hello.cliVersions must hold versions');
        return entry;
      });
      const live = value.liveTurns;
      if (!Array.isArray(live) || live.length > MAX_LIVE_TURNS) {
        fail(`hello.liveTurns must be a list of at most ${MAX_LIVE_TURNS} turns`);
      }
      const liveTurns = live.map((entry, i) => turnRef(entry, `hello.liveTurns[${i}]`));
      return {
        type: 'hello',
        agentVersion: version(value, 'agentVersion'),
        os: matching(value, 'os', PLATFORM_WORD, 'a platform name'),
        arch: matching(value, 'arch', PLATFORM_WORD, 'an architecture name'),
        cores: count(value, 'cores', 65_536),
        memBytes: count(value, 'memBytes', Number.MAX_SAFE_INTEGER),
        workRoot: bounded(value, 'workRoot', MAX_PATH),
        cliVersions,
        liveTurns,
      };
    }
    case 'ping':
    case 'pong':
    case 'revoked':
      only(value, ['type', ...CONTROL_FRAME_FIELDS[type as 'ping' | 'pong' | 'revoked']]);
      return { type: type as 'ping' | 'pong' | 'revoked' };
    case 'open-channel': {
      const given = (CONTROL_FRAME_OPTIONAL_FIELDS['open-channel'] ?? []).filter((field) => value[field] !== undefined);
      only(value, ['type', ...CONTROL_FRAME_FIELDS['open-channel'], ...given]);
      return {
        type: 'open-channel',
        channelId: matching(value, 'channelId', ID, 'an id'),
        token: matching(value, 'token', TOKEN, 'a token'),
        sdkVersion: version(value, 'sdkVersion'),
        cliVersion: version(value, 'cliVersion'),
        sessionKey: matching(value, 'sessionKey', SESSION_KEY, 'a session key'),
        turnId: matching(value, 'turnId', TURN_ID, 'a turn id'),
        ...(given.includes('resume') && { resume: matching(value, 'resume', RESUME_SECRET, 'a resume secret') }),
        ...(given.includes('waitMs') && { waitMs: count(value, 'waitMs', MAX_OPEN_WAIT_MS, 1) }),
      };
    }
    case 'resume-turn':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['resume-turn']]);
      return {
        type: 'resume-turn',
        sessionKey: matching(value, 'sessionKey', SESSION_KEY, 'a session key'),
        turnId: matching(value, 'turnId', TURN_ID, 'a turn id'),
        resume: matching(value, 'resume', RESUME_SECRET, 'a resume secret'),
      };
    case 'resume-channel':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['resume-channel']]);
      return {
        type: 'resume-channel',
        sessionKey: matching(value, 'sessionKey', SESSION_KEY, 'a session key'),
        turnId: matching(value, 'turnId', TURN_ID, 'a turn id'),
        channelId: matching(value, 'channelId', ID, 'an id'),
        token: matching(value, 'token', TOKEN, 'a token'),
      };
    case 'time-probe':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['time-probe']]);
      return { type: 'time-probe', id: pathFactsId(value) };
    case 'time': {
      only(value, ['type', ...CONTROL_FRAME_FIELDS.time]);
      const ts = value.ts;
      if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0) fail('time.ts must be a time in ms');
      return { type: 'time', id: pathFactsId(value), ts };
    }
    case 'channel-unwanted':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['channel-unwanted']]);
      return { type: 'channel-unwanted', channelId: matching(value, 'channelId', ID, 'an id') };
    case 'resume-refused': {
      only(value, ['type', ...CONTROL_FRAME_FIELDS['resume-refused']]);
      const reason = value.reason;
      if (typeof reason !== 'string' || !(RESUME_REFUSALS as readonly string[]).includes(reason)) {
        fail(`resume-refused.reason must be one of ${RESUME_REFUSALS.join(', ')}`);
      }
      return {
        type: 'resume-refused',
        sessionKey: matching(value, 'sessionKey', SESSION_KEY, 'a session key'),
        turnId: matching(value, 'turnId', TURN_ID, 'a turn id'),
        reason: reason as ResumeRefusal,
      };
    }
    case 'turn-ended':
    case 'turn-ended-ack': {
      const kind = type as 'turn-ended' | 'turn-ended-ack';
      only(value, ['type', ...CONTROL_FRAME_FIELDS[kind]]);
      if (typeof value.cleared !== 'boolean') fail(`${kind}.cleared must be a boolean`);
      return {
        type: kind,
        sessionKey: matching(value, 'sessionKey', SESSION_KEY, 'a session key'),
        turnId: matching(value, 'turnId', TURN_ID, 'a turn id'),
        cleared: value.cleared,
      };
    }
    case 'bye':
      only(value, ['type', ...CONTROL_FRAME_FIELDS.bye]);
      return { type: 'bye', reason: bounded(value, 'reason', MAX_REASON) };
    case 'read':
      only(value, ['type', ...CONTROL_FRAME_FIELDS.read]);
      return { type: 'read', id: readId(value), query: bounded(value, 'query', MAX_NODE_READ_QUERY_BYTES) };
    case 'read-next':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['read-next']]);
      return { type: 'read-next', id: readId(value), offset: count(value, 'offset', MAX_NODE_READ_ANSWER_BYTES) };
    case 'read-piece': {
      only(value, ['type', ...CONTROL_FRAME_FIELDS['read-piece']]);
      const data = value.data;
      if (typeof data !== 'string' || data.length > MAX_PIECE_TEXT || !PIECE_DATA.test(data)) {
        fail(`read-piece.data must be base64 of at most ${MAX_NODE_READ_PIECE_BYTES} bytes`);
      }
      return {
        type: 'read-piece',
        id: readId(value),
        size: count(value, 'size', MAX_NODE_READ_ANSWER_BYTES),
        offset: count(value, 'offset', MAX_NODE_READ_ANSWER_BYTES),
        data,
      };
    }
    case 'read-failed':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['read-failed']]);
      return { type: 'read-failed', id: readId(value), reason: bounded(value, 'reason', MAX_REASON) };
    case 'path-facts':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['path-facts']]);
      return { type: 'path-facts', id: pathFactsId(value), query: bounded(value, 'query', MAX_PATH_FACTS_QUERY) };
    case 'path-facts-answer':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['path-facts-answer']]);
      return {
        type: 'path-facts-answer',
        id: pathFactsId(value),
        answer: bounded(value, 'answer', MAX_PATH_FACTS_ANSWER),
      };
    case 'path-facts-failed':
      only(value, ['type', ...CONTROL_FRAME_FIELDS['path-facts-failed']]);
      return { type: 'path-facts-failed', id: pathFactsId(value), reason: bounded(value, 'reason', MAX_REASON) };
    case 'update': {
      only(value, ['type', ...CONTROL_FRAME_FIELDS.update]);
      const size = count(value, 'size', MAX_AGENT_BUNDLE_BYTES);
      if (size === 0) fail('update.size must be a positive whole number');
      return {
        type: 'update',
        version: version(value, 'version'),
        sha256: matching(value, 'sha256', SHA256, 'a lower-case hex sha256'),
        size,
      };
    }
    case 'update-deferred':
    case 'updating': {
      const kind = type as 'update-deferred' | 'updating';
      only(value, ['type', ...CONTROL_FRAME_FIELDS[kind]]);
      return { type: kind, version: version(value, 'version') };
    }
    case 'update-failed': {
      only(value, ['type', ...CONTROL_FRAME_FIELDS['update-failed']]);
      const reason = value.reason;
      if (typeof reason !== 'string' || !(UPDATE_FAILURE_REASONS as readonly string[]).includes(reason)) {
        fail(`update-failed.reason must be one of ${UPDATE_FAILURE_REASONS.join(', ')}`);
      }
      return { type: 'update-failed', version: version(value, 'version'), reason: reason as UpdateFailureReason };
    }
  }
}
