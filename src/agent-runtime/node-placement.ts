/**
 * A card placed on a remote execution node (#1531, .prd/42 §1 · §2, R17) — what the session keeps, and the port the
 * options builder runs such a card's turn through. Types and checks only: nothing here loads remote code.
 *
 * - `ConversationSession.nodePlacement` names the node, its folder for the card, and the session's repository (what the
 *   node's git token is held to). Kept from the moment it is set and restored as it was (session-registry); any present
 *   value makes the card a node card — a damaged one does not start rather than run on the main host.
 * - Until RN-5 opens dispatch, only the test harness sets a placement and only the test harness hands the options
 *   builder a {@link NodeTurnsPort} (`node-placement.no-dispatch.test.ts`). A placed card on a host without the port
 *   does not start ({@link NodeTurnUnavailableError}) — never on the main host.
 */
import * as path from 'node:path';
import type { NodePlacement } from '../types';
import type { RemoteClaudeProcessFactory } from './claude-child-process-registry';
import type { NodeTurnStage, ToolPolicyResult } from './policy/tool-policy';

export type { NodePlacement };

/** What the options builder asks the port for one turn of a placed card. */
export interface NodeTurnRequest {
  readonly sessionKey: string;
  readonly placement: NodePlacement;
  /** The turn's env as the main side built it (its lease or tenant credential included): the port decides what crosses. */
  readonly mainEnv: Readonly<Record<string, string | undefined>>;
  /** The turn's model: on the LLM proxy's list for this turn. */
  readonly model?: string;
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
}

/** The main side's node-turn services, as the options builder sees them (`src/remote-node/node-turns.ts`). */
export interface NodeTurnsPort {
  prepare(request: NodeTurnRequest): PreparedNodeTurn;
}

/** A placed card cannot run here: no node-turn port on this host, or the placement is damaged. */
export class NodeTurnUnavailableError extends Error {
  constructor(reason: string) {
    super(`이 카드는 원격 노드에 배치되어 있어 메인에서 실행하지 않습니다 — ${reason}`);
    this.name = 'NodeTurnUnavailableError';
  }
}

const NODE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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
  return { nodeId: p.nodeId, workDir: p.workDir, ...(p.repo !== undefined ? { repo: p.repo as string } : {}) };
}

/**
 * A node card's query env names exactly its owner's llmux (URL, key) pair and no other LLM credential (#1531, review
 * round 2 of #1549): the LLM proxy fixes the turn's upstream from it, so an env built on another path — the auth mode
 * flipped to CCP while the owner's key was fetched, and the builder took the lease's slot — would meter the turn to
 * the shared slot. Throws {@link NodeTurnUnavailableError} (before any spawn) otherwise.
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
    throw new NodeTurnUnavailableError('인증 모드가 바뀌어 카드 주인의 llmux 테넌트로 노드 턴을 계량할 수 없습니다');
  }
}
