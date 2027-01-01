/**
 * A card placed on a remote execution node (#1531, .prd/42 §1 · §2, R17) — what the session keeps, and the port the
 * options builder runs such a card's turn through. Types and checks only: nothing here loads remote code.
 *
 * - `ConversationSession.nodePlacement` names the node, its folder for the card, and the session's repository (what the
 *   node's git token is held to). Kept from the moment it is set and restored as it was (session-registry); any present
 *   value makes the card a node card — a damaged one does not start rather than run on the main host.
 * - RN-5 (#1534) opens dispatch: `agent place` (an admin's own card on the admin's own node, while
 *   `remoteNodes.dispatch` is on) writes a placement that names its maker (`placedBy`), and the Claude handler hands the
 *   options builder the {@link NodeTurnsPort} only for an admin's placement with the switch on
 *   (`src/remote-node-dispatch.ts`; `node-placement.no-dispatch.test.ts` holds both to those places). A placed card on a
 *   host without the port does not start ({@link NodeTurnUnavailableError}) — never on the main host.
 * - RN-3 (#1535) opens the user's own placements (`src/remote-node-placement.ts` — a person's own card on their own
 *   node, with both switches on), and the pin (`pinnedAt`): once the card's first node turn opened the CLI there, the
 *   card stays on that node.
 */
import * as path from 'node:path';
import type { NodePlacement } from '../types';
import type { RemoteClaudeProcessFactory } from './claude-child-process-registry';
import type { PathFactsHost } from './policy/path-facts';
import type { NodeTurnStage, ToolPolicyResult } from './policy/tool-policy';

export type { NodePlacement };

/** What the options builder asks the port for one turn of a placed card. */
export interface NodeTurnRequest {
  readonly sessionKey: string;
  readonly placement: NodePlacement;
  /** The turn's env as the main side built it (its tenant credential included): the port decides what crosses. */
  readonly mainEnv: Readonly<Record<string, string | undefined>>;
  /** The turn's model: on the LLM proxy's list for this turn. */
  readonly model?: string;
  /** The turn's own abort: a stop ends a turn that still waits for its node before anything is sent. */
  readonly abort?: AbortSignal;
  /**
   * #1532 — the MCP servers the ordinary assembly gave the turn. The port relays the main side's (soma's own, and
   * every server the main side fills an env or a header of) and gates the in-process ones; only what carries nothing
   * of the main side reaches the node as it is. Without {@link policy} no server reaches the node.
   */
  readonly mcpServers?: Readonly<Record<string, unknown>>;
  /** #1532 — the permission prompt tool of the turn (`mcp__permission-prompt__permission_prompt`), if any. */
  readonly permissionPromptToolName?: string;
  /**
   * #1532 — the turn's policy at a node stage: `evaluateToolPolicy` with the turn's own context (the speaker, the
   * mode, the grants) and `nodeTurn.stage` set. The node endpoints decide nothing themselves; they ask this.
   */
  readonly policy?: NodeTurnPolicy;
  /**
   * #1533 — who speaks in this turn (the Slack user): the node owner's sandbox switch applies to the owner's own turns
   * only — anyone else's (an admin's instruction, D4) runs with the default profile (R16). Absent when nobody known said
   * the turn (a host turn, a send with no signed-in actor — review R1 of #1553): then it is nobody's own turn.
   */
  readonly speaker?: string;
  /**
   * Main parity — the speaker asked for the sandbox off on the main host (`sandbox off`, the stored user setting). On
   * the node owner's own turn it turns the node's sandbox off as the node's own switch does: one setting, every place
   * the owner's turns run. Ignored on anyone else's turn (R16), like the node's switch.
   */
  readonly speakerSandboxOff?: boolean;
  /** The speaker's network switch, as the turn's sandbox was made with it: on the node owner's own turn only, likewise. */
  readonly speakerNetworkOff?: boolean;
  /**
   * #1768 — the speaker's settings as they stand now. A turn may wait ten minutes for its node with its spawn already made:
   * asked right before that goes out, so that it does not start with what its person closed meanwhile.
   */
  readonly settingsNow?: () => NodeTurnSettings;
  /** #1768 — asked then, too: false when its card was closed, or the goal it is for has gone, while it waited. */
  readonly stillWanted?: () => boolean;
  /**
   * #1533 — the plugin folders the ordinary assembly runs with, on this host (environment plugins left out): the port
   * bundles them by content hash, and the node runs its own copies — no path of these reaches the node.
   */
  readonly pluginDirs?: readonly string[];
  /**
   * Review R1 of #1553 — those of {@link pluginDirs} whose MCP servers stay off (their stdio servers could not be wrapped
   * to start from `/`): the node loads them with `--plugin-dir-no-mcp`.
   */
  readonly mcpOffPluginDirs?: readonly string[];
  /** #1533 (V4c.2) — the Slack uploads this turn brings: the node puts them in the card's folder before the CLI starts. */
  readonly uploads?: readonly NodeUpload[];
  /**
   * #1534 (V5.5) — the session's owner: the placed node's owner must be the same person, at every spawn, or the turn does
   * not start. Absent: does not start.
   */
  readonly sessionOwner?: string;
  /** The turn asks its node again (#1768): the node's owner was told of it at its first try. */
  readonly ownerTold?: boolean;
  /** #1534 (V5.6) — the turn's Slack thread, named in the owner's notice of a turn someone else started. */
  readonly thread?: { readonly channel: string; readonly threadTs?: string };
}

/** The settings a person may make stricter while their turn waits. */
export interface NodeTurnSettings {
  readonly sandboxOff: boolean;
  readonly networkOff: boolean;
  /** Their permission mode asks more than the one the turn was made with. */
  readonly stricterMode: boolean;
}

/**
 * #1534 (D7) — the node's path facts for one turn: `judge` runs a judgment (the policy of one call) on facts the node
 * answers over the turn's connection, asking for what it lacks round by round; a fact the node does not give in time,
 * or gives incompletely, refuses (`src/remote-node/workspace-host.ts`).
 */
export interface NodeTurnWorkspace {
  judge<T>(judge: (facts: PathFactsHost) => T): Promise<T>;
}

/** #1533 — one upload of a node turn: the bot's copy here, its place in the card's folder on the node, its size. */
export interface NodeUpload {
  readonly source: string;
  /** Relative to the card's folder (`uploads/<name>`). */
  readonly target: string;
  readonly size: number;
}

/** #1532 — `evaluateToolPolicy` for one call of a node turn, at a node stage. */
export type NodeTurnPolicy = (
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  stage: NodeTurnStage,
) => ToolPolicyResult;

/**
 * #1532 (R4) — the turn's clearance records, as its PreToolUse hook writes them (`src/remote-node/call-clearance.ts`):
 * a call the policy allowed (or the guardian did) is cleared — `mcp__` calls only, nothing else reaches a main-side
 * endpoint — and a call the person is asked about is pending (the permission prompt asks about nothing else).
 */
export interface NodeTurnClearances {
  clear(toolName: string, toolInput: Record<string, unknown> | undefined): void;
  pend(toolName: string, toolInput: Record<string, unknown> | undefined): void;
}

export interface PreparedNodeTurn {
  /** The env the SDK gets for the node's CLI: no main credential, no main path. */
  readonly env: Record<string, string>;
  /** The spawn hook's remote factory: one channel to the node, one turn token, per spawn. */
  readonly factory: RemoteClaudeProcessFactory;
  /**
   * #1532 — the node CLI's MCP servers: relays (`soma-agent mcp-relay <relayId>`) for the main side's, the in-process
   * servers gated, external servers that carry nothing of the main side as they are.
   */
  readonly mcpServers: Record<string, unknown>;
  /** #1532 — where the turn's policy hook records its clearances. */
  readonly clearances: NodeTurnClearances;
  /**
   * #1533 — the card's folder relative to the node's work root (carried from #1545 a): the spawn's `cwd`. No node path
   * crosses, so a main side whose HOME is spelled like the node's has nothing its main-path guard would refuse. RN-9
   * (#1540) — a card in its chosen checkout: that checkout, an absolute node path (the guard takes it for the node's).
   */
  readonly cwd: string;
  /**
   * Review round 3 of #1564 (D3) — the node's registered work root (its path there): what an owner's sandbox-off turn
   * writes besides its card's folder and the temp folder. Absent: the card's folder and the temp folder only.
   */
  readonly workRoot?: string;
  /**
   * #1533 (D3) — the node's SDK sandbox for this turn: `on` (writes held to the card's folder) unless the node's owner
   * switched it off and this is the owner's own turn.
   */
  readonly sandbox: 'on' | 'off';
  /**
   * The turn is the node owner's own (its known speaker is the owner — review R1 of #1553): only then do the speaker's
   * own sandbox settings (the network switch) apply on the node. #1534 — anyone else's turn (an admin's instruction,
   * D4) gets the default sandbox, a notice to the owner before the node runs anything, a record — and no explicit MCP
   * allow (`NODE_CARD_MCP_ALLOW` is the owner's turns only).
   */
  readonly ownerTurn: boolean;
  /** #1534 (D7) — where the turn's hook gets the node's path facts for the write boundary and the secret paths. */
  readonly workspace: NodeTurnWorkspace;
}

/** The main side's node-turn services, as the options builder sees them (`src/remote-node/node-turns.ts`). */
export interface NodeTurnsPort {
  prepare(request: NodeTurnRequest): PreparedNodeTurn;
}

/**
 * RN-10b (#1676, review round 1 of #1679) — how long a node turn's CLI waits for the main side's answer to its policy
 * hook (seconds). A hook call caught in a connection drop is answered only after the re-attach — up to the 120 s resume
 * window (`RESUME_WINDOW_MS`), plus the hook's own path-fact rounds. Past the window the node ends the CLI; so the CLI
 * must not time the hook out (and go ahead without a verdict) before that: three windows.
 */
export const NODE_TURN_HOOK_TIMEOUT_S = 360;

/**
 * A placed card cannot run here: no node-turn port on this host, or the placement is damaged. `whole` — the reason is
 * the whole message (#1535, review round 3 of #1571: a card that falls back to main does run on main, so the words do
 * not open with "it does not run on main").
 */
export class NodeTurnUnavailableError extends Error {
  constructor(reason: string, options: { readonly whole?: boolean } = {}) {
    super(options.whole ? reason : `이 카드는 원격 노드에 배치되어 있어 메인에서 실행하지 않습니다 — ${reason}`);
    this.name = 'NodeTurnUnavailableError';
  }
}

/** RN-7 (#1538) — what a node card's reads say when its node is not online (never "no changes"). */
export const NODE_OFFLINE_TEXT = '노드 오프라인';

/** RN-7 — a node card's node is not online: its code changes, PR links, files and artifacts cannot be read now. */
export class NodeOfflineError extends Error {
  constructor() {
    super(NODE_OFFLINE_TEXT);
    this.name = 'NodeOfflineError';
  }
}

/**
 * RN-7 — a read of a node card's folder is refused: by the main side before the node is asked (not the owner's card, a
 * path out of its folder, a node gone) or by the node (a link on the way, not a regular file, too large) — its reason.
 */
export class NodeReadRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'NodeReadRefusedError';
  }
}

/**
 * RN-7 (review R1 of #1611) — the card's node runs an agent from before the reads: its 변경점, PR links and files are
 * not read (a `read` would end its control connection and its turns) — answered as not supported yet, as before RN-7.
 */
export class NodeReadsUnsupportedError extends Error {
  constructor() {
    super(NODE_CARD_UNSUPPORTED['code-changes'].text);
    this.name = 'NodeReadsUnsupportedError';
  }
}

const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SLACK_ID = /^[A-Za-z0-9_:-]{1,64}$/;

/** The placement, checked; throws {@link NodeTurnUnavailableError} for a damaged one. */
export function assertNodePlacement(candidate: unknown): NodePlacement {
  const p = candidate as Record<string, unknown> | null;
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new NodeTurnUnavailableError('배치 기록이 손상됨');
  if (typeof p.nodeId !== 'string' || !NODE_ID.test(p.nodeId)) {
    throw new NodeTurnUnavailableError('배치 기록의 노드 id가 손상됨');
  }
  if (typeof p.workDir !== 'string' || !path.posix.isAbsolute(p.workDir) || /[\0\n\r]/.test(p.workDir)) {
    throw new NodeTurnUnavailableError('배치 기록의 작업 폴더가 손상됨');
  }
  if (p.repo !== undefined && (typeof p.repo !== 'string' || !REPO.test(p.repo))) {
    throw new NodeTurnUnavailableError('배치 기록의 저장소가 손상됨');
  }
  if (p.repoPending !== undefined && p.repoPending !== true) {
    throw new NodeTurnUnavailableError('배치 기록의 저장소 대기 표시가 손상됨');
  }
  if (p.placedBy !== undefined && (typeof p.placedBy !== 'string' || !SLACK_ID.test(p.placedBy))) {
    throw new NodeTurnUnavailableError('배치 기록의 배치한 사람이 손상됨');
  }
  if (p.pinnedAt !== undefined && (typeof p.pinnedAt !== 'number' || !Number.isFinite(p.pinnedAt))) {
    throw new NodeTurnUnavailableError('배치 기록의 고정 시각이 손상됨');
  }
  if (p.pinnedBy !== undefined && typeof p.pinnedBy !== 'string') {
    throw new NodeTurnUnavailableError('배치 기록의 고정한 요청이 손상됨');
  }
  // RN-9 (#1540) — a chosen checkout: exactly `{root, path}`, each an absolute path as written (normalised, no trailing
  // `/`, no control character), the path the root or below it. The wire's own rule (`isNodeCheckout`) is applied again
  // by the node-turn port before anything is sent — this module loads no remote code.
  let checkout: { root: string; path: string } | undefined;
  if (p.checkout !== undefined) {
    const c = p.checkout as Record<string, unknown> | null;
    const canonical = (v: unknown): v is string =>
      typeof v === 'string' &&
      path.posix.isAbsolute(v) &&
      v !== '/' &&
      path.posix.normalize(v) === v &&
      !v.endsWith('/') &&
      !/[\\\0-\x1f\x7f]/.test(v);
    if (
      !c ||
      typeof c !== 'object' ||
      Array.isArray(c) ||
      Object.keys(c).some((key) => key !== 'root' && key !== 'path') ||
      !canonical(c.root) ||
      !canonical(c.path) ||
      !(c.path === c.root || c.path.startsWith(`${c.root}/`))
    ) {
      throw new NodeTurnUnavailableError('배치 기록의 체크아웃이 손상됨');
    }
    checkout = { root: c.root, path: c.path };
  }
  return {
    nodeId: p.nodeId,
    workDir: p.workDir,
    ...(p.repo !== undefined ? { repo: p.repo as string } : {}),
    // Review round 3 of #1648 (Y3) — kept for the turn: a binding still pending (its save failed) is refused as "not
    // bound yet — the next turn binds it", not as a card with no repository (`git-credentials.ts`).
    ...(p.repoPending === true ? { repoPending: true as const } : {}),
    ...(p.placedBy !== undefined ? { placedBy: p.placedBy as string } : {}),
    ...(p.pinnedAt !== undefined ? { pinnedAt: p.pinnedAt as number } : {}),
    ...(p.pinnedBy !== undefined ? { pinnedBy: p.pinnedBy as string } : {}),
    ...(checkout ? { checkout } : {}),
  };
}

/**
 * RN-9 (#1540, D6-c) — the card's folder on the node, as the main side's judgment of the turn uses it (the write
 * boundary's root, where a relative path lands, the file bridge's folder): the chosen checkout when there is one, else
 * the card's folder under the work root.
 */
export function nodeCardFolder(placement: Pick<NodePlacement, 'workDir' | 'checkout'>): string {
  return placement.checkout?.path ?? placement.workDir;
}

/**
 * RN-9 (#1540, review K8 · K8') — what of a card's chosen checkout its file tools never write: its git folder, `.git`
 * itself and all in it. Git writes its own content there (a turn's `git commit` runs in the sandbox, which keeps it off
 * the configuration — the node's profile); a file tool has no business in it, and what is configuration there (hooks,
 * config, a `commondir` to another git folder …) git runs outside any sandbox when the owner uses the checkout himself.
 * None without a checkout.
 */
export function checkoutGitGuards(placement: Pick<NodePlacement, 'checkout'>): string[] {
  const checkout = placement.checkout?.path;
  return checkout ? [`${checkout}/.git`] : [];
}

/**
 * A node card's query env names exactly its owner's llmux (URL, key) pair and no other LLM credential (#1531, review
 * round 2 of #1549): the LLM proxy fixes the turn's upstream from it, so an env built any other way would meter the
 * turn to the shared key. Throws {@link NodeTurnUnavailableError} (before any spawn) otherwise.
 */
export function assertNodeTurnTenantEnv(
  env: Readonly<Record<string, string | undefined>>,
  tenant: { readonly baseUrl: string; readonly secret: string } | null,
): void {
  const exact =
    tenant !== null &&
    env.ANTHROPIC_BASE_URL === tenant.baseUrl &&
    env.ANTHROPIC_API_KEY === tenant.secret &&
    env.ANTHROPIC_AUTH_TOKEN === undefined &&
    env.CLAUDE_CODE_OAUTH_TOKEN === undefined;
  if (!exact) {
    throw new NodeTurnUnavailableError('카드 주인의 llmux 키로 노드 턴을 계량할 수 없습니다');
  }
}

/**
 * #1533 (R21) — what a node card cannot do yet, and the step that brings it: said where it is asked for (the dashboard's
 * routes and tabs, the Slack commands, the turn-end collect), never silently broken. Each entry reads this host's own
 * processes, transcript or disk, which a node card's are not — and each has a surface here that would otherwise answer
 * wrongly. (Re-summarizing a turn reads the main host's own record, which a node card's turns are in too: it works. The
 * existing-checkout picker has no surface yet — RN-9 brings it with its own answer. The processes — view, pause, resume —
 * are read from the card's node since RN-6, #1537, and the code changes, PR links and file view since RN-7, #1538, on a
 * host with both remote-node switches on: only a host with no node process source (no node reads) still answers
 * `processes` (`code-changes`) with its sentence, as before. The context rollback reads the node's proven conversation
 * mirror since RN-8b, #1626, on such a host: only a host with no mirror still answers `rollback` with its sentence.)
 * Each answer is one whole sentence, so the English catalog (`en-text.json`) has it as it is.
 */
export const NODE_CARD_UNSUPPORTED = {
  processes: { text: '노드 카드에서는 아직 지원 안 함 — 프로세스 보기 · 일시정지 (RN-6)', by: 'RN-6' },
  'code-changes': { text: '노드 카드에서는 아직 지원 안 함 — 코드 변경 · PR 연결 · 파일 보기 (RN-7)', by: 'RN-7' },
  rollback: { text: '노드 카드에서는 아직 지원 안 함 — 문맥 되감기 (RN-8)', by: 'RN-8' },
} as const;
export type NodeCardFeature = keyof typeof NODE_CARD_UNSUPPORTED;

/** The one sentence a node card's unsupported feature is answered with. */
export const NODE_CARD_UNSUPPORTED_TEXT = '노드 카드에서는 아직 지원 안 함';

/** For a card placed on a node, what to answer for `feature` (`노드 카드에서는 아직 지원 안 함 — …`); else undefined. */
export function nodeCardUnsupported(
  session: { readonly nodePlacement?: unknown } | null | undefined,
  feature: NodeCardFeature,
): string | undefined {
  if (session?.nodePlacement === undefined || session.nodePlacement === null) return undefined;
  return NODE_CARD_UNSUPPORTED[feature].text;
}
