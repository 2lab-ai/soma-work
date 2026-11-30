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

export type { NodePlacement };

/** What the options builder asks the port for one turn of a placed card. */
export interface NodeTurnRequest {
  readonly sessionKey: string;
  readonly placement: NodePlacement;
  /** The turn's env as the main side built it (its lease or tenant credential included): the port decides what crosses. */
  readonly mainEnv: Readonly<Record<string, string | undefined>>;
  /** The turn's model: on the LLM proxy's list for this turn. */
  readonly model?: string;
}

export interface PreparedNodeTurn {
  /** The env the SDK gets for the node's CLI: no main credential, no main path. */
  readonly env: Record<string, string>;
  /** The spawn hook's remote factory: one channel to the node, one turn token, per spawn. */
  readonly factory: RemoteClaudeProcessFactory;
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
