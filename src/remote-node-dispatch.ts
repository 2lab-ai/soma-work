/**
 * The dispatch gate (#1534, RN-5, .prd/42 §7, R2 · V5.4): whether a card's turn goes to its real node. The one place
 * production hands the options builder the node-turn port (`node-placement.no-dispatch.test.ts` holds it to here).
 *
 * - no placement → `local`: the card runs here as it always did (golden — nothing of the remote code is loaded);
 * - a placement, with `remoteNodes.dispatch` off (or registration off) → `refused`: the card does not start, never on
 *   the main host instead, and the remote code is not loaded to say so;
 * - a placement an admin made (`placedBy`, `agent place`), with dispatch on → `node`, with the services' port (loaded
 *   lazily); (#1535, RN-3) one the card's owner made (`node run`, 내 맥에서 실행, the default run location — with the user
 *   surfaces on, `userNodeDirectory()`) likewise; a placement anyone else made, or one naming no maker, is `refused`;
 * - the node offline (the user surfaces on, so its state is known) → `refused`: a node card is not run on the main host
 *   instead — a pinned card waits for its node (R17); one before its first node turn (nothing sent to the node:
 *   `notStarted`) goes back to main once the line took its request back as a main request (V3.4, the claude handler's
 *   fallback, which also words the turn's error by that outcome — `nodeOfflineFallbackText`).
 *
 * What the port then checks itself at the spawn: the placed node's owner is the session's (V5.5), and a turn someone
 * other than the owner speaks in gets the default sandbox, a notice to the owner and a record (V5.6) — an admin's
 * instruction is not blocked further (D4, V3.5).
 */
import { isAdminUser } from './admin-utils';
import { getClaudeChildProcessRegistry } from './agent-runtime/claude-child-process-registry';
import type { NodeTurnsPort } from './agent-runtime/node-placement';
import {
  type CheckoutCard,
  checkoutHolder,
  checkoutTakenText,
  hasRunOnNode,
  userNodeDirectory,
} from './remote-node-placement';
import { isNodeDispatchOn } from './remote-nodes-config';

/** #1534 (V5.6) — what the owner of a node hears before a turn someone else started reaches it. */
export interface NodeOwnerNotice {
  readonly owner: string;
  readonly speaker: string;
  readonly nodeId: string;
  readonly nodeName?: string;
  readonly sessionKey: string;
  readonly thread?: { readonly channel: string; readonly threadTs?: string };
}

let ownerNotifier: ((notice: NodeOwnerNotice) => Promise<void>) | undefined;

/** Install how the daemon tells a node's owner (a Slack DM; boot, once — only with dispatch on). */
export function setNodeOwnerNotifier(notify: ((notice: NodeOwnerNotice) => Promise<void>) | undefined): void {
  ownerNotifier = notify;
}

/** Tell the node's owner; rejects when no way to tell them is installed (the turn then does not reach the node). */
export function notifyNodeOwner(notice: NodeOwnerNotice): Promise<void> {
  if (!ownerNotifier) return Promise.reject(new Error('no way to tell a node’s owner is installed on this host'));
  return ownerNotifier(notice);
}

/**
 * RN-10b (#1676) — a node turn's connection, as a person sees it: `reconnecting` (it dropped; the resume window runs),
 * `resumed` (it came back; the turn goes on), `ended` (its link is over — the turn's own end says how).
 */
export type NodeTurnLinkEvent = 'reconnecting' | 'resumed' | 'ended';

let turnLinkListener: ((sessionKey: string, event: NodeTurnLinkEvent, windowMs: number) => void) | undefined;
/** The sessions whose node turn is reconnecting now (what the listener was last told). */
const reconnecting = new Set<string>();

/** Install who shows it (the dashboard card and the thread; boot, once — only with dispatch on). */
export function setNodeTurnLinkListener(
  listener: ((sessionKey: string, event: NodeTurnLinkEvent, windowMs: number) => void) | undefined,
): void {
  turnLinkListener = listener;
  reconnecting.clear();
}

/**
 * The hub's report of a node turn's link (`HubOptions.onTurnLink`): passed on only when it changes what a person sees —
 * once into `reconnecting`, once out of it (`resumed` or `ended`). A flapping link does not post again and again; a
 * turn that never dropped says nothing. `windowMs`: how long the hub waits for it. Never throws (the hub calls it).
 */
export function noteNodeTurnLink(sessionKey: string, event: NodeTurnLinkEvent, windowMs = 120_000): void {
  const was = reconnecting.has(sessionKey);
  if (event === 'reconnecting') {
    if (was) return;
    reconnecting.add(sessionKey);
  } else {
    if (!was) return;
    reconnecting.delete(sessionKey);
  }
  try {
    turnLinkListener?.(sessionKey, event, windowMs);
  } catch {
    // What a person sees must not change what the hub does.
  }
}

/** The thread's words for a node turn that dropped (`reconnecting`) or came back (`resumed`), Slack mrkdwn. */
export function nodeTurnLinkText(event: 'reconnecting' | 'resumed', windowMs: number): string {
  if (event === 'resumed') return '노드에 다시 연결됐습니다 — 턴이 끊긴 자리에서 그대로 이어집니다';
  const minutes = Math.max(1, Math.round(windowMs / 60_000));
  return `노드와의 연결이 끊겼습니다 — 다시 잇는 중… (${minutes}분 안에 돌아오면 턴이 그대로 이어지고, 아니면 턴은 실패로 끝납니다)`;
}

let cardOf: ((sessionKey: string) => { readonly nodePlacement?: unknown } | undefined) | undefined;

/** Install the host's cards, for {@link holdCardOfNode} (boot, once — only with dispatch on, before a node can connect). */
export function setNodeCardLookup(lookup: typeof cardOf): void {
  cardOf = lookup;
}

/**
 * The hub's report of a turn that an earlier process gave `nodeId` and that is still alive there
 * (`HubOptions.onTurnLeftBehind`): its card is held as by an unconfirmed exit of our own. Only a card on that node — a
 * node holds no other card by naming its key. Whether it is held.
 */
export function holdCardOfNode(nodeId: string, sessionKey: string, turnId: string): boolean {
  const placement = cardOf?.(sessionKey)?.nodePlacement as { nodeId?: unknown } | null | undefined;
  if (placement?.nodeId !== nodeId) return false;
  getClaudeChildProcessRegistry().holdRemoteTurn(sessionKey, turnId);
  return true;
}

/** The words the owner reads (Slack mrkdwn). */
export function nodeOwnerNoticeText(notice: NodeOwnerNotice): string {
  const where = notice.thread
    ? `<#${notice.thread.channel}>${notice.thread.threadTs ? ` 스레드 \`${notice.thread.threadTs}\`` : ''}`
    : `세션 \`${notice.sessionKey}\``;
  // A turn nobody known said (a host turn, a send with no signed-in actor) names no speaker.
  const who = notice.speaker ? `<@${notice.speaker}>님이` : '발화자가 알려지지 않은 턴(호스트 턴)이';
  return (
    `🔔 ${who} 당신의 노드 *${notice.nodeName ?? notice.nodeId}*에서 카드 턴을 시작합니다 (${where}). ` +
    '이 턴은 노드의 기본 샌드박스로 돌고, 당신의 샌드박스 끄기는 적용되지 않습니다.'
  );
}

export type NodeDispatch =
  | { readonly kind: 'local' }
  | { readonly kind: 'node'; readonly port: NodeTurnsPort }
  | {
      readonly kind: 'refused';
      readonly reason: string;
      /**
       * Review round 1 of #1571 (V3.4) — certain that nothing ran on the node: its card never ran there (not pinned, no
       * node CLI session) and nothing was sent to it. The card may fall back to main (`fallBackToMain`); what the person
       * reads then says what became of the request (review round 3), not `reason`.
       */
      readonly notStarted?: true;
    };

async function servicesPort(): Promise<NodeTurnsPort> {
  const { getRemoteNodeServices } = await import('./remote-node/services');
  return getRemoteNodeServices().nodeTurns;
}

/**
 * Where this session's next turn runs. `load` stands in for the services in tests. `cards` — the host's live cards
 * (RN-9 #1540): a card working in a chosen checkout is refused while another live card works in the same checkout of the
 * same node (D6-b, naming it).
 */
export async function resolveNodeDispatch(
  session: { readonly nodePlacement?: unknown; readonly ownerId?: string; readonly sessionId?: string } | undefined,
  options: {
    readonly load?: () => Promise<NodeTurnsPort>;
    readonly cards?: () => Iterable<readonly [string, CheckoutCard]>;
  } = {},
): Promise<NodeDispatch> {
  if (session?.nodePlacement === undefined || session.nodePlacement === null) return { kind: 'local' };
  if (!isNodeDispatchOn()) {
    return {
      kind: 'refused',
      reason: '이 호스트는 노드로 턴을 보내지 않습니다 (config.json remoteNodes.dispatch 꺼짐)',
    };
  }
  const placement = session.nodePlacement as { placedBy?: unknown; nodeId?: unknown };
  const placedBy = placement.placedBy;
  const adminPlaced = typeof placedBy === 'string' && isAdminUser(placedBy);
  // #1535 (RN-3) — the card's owner placed it (`node run`, 내 맥에서 실행, the default run location), with the user
  // surfaces on. The port still checks the node's owner against the session's at every spawn (V5.5).
  const directory = userNodeDirectory();
  const ownerPlaced = !!directory && typeof placedBy === 'string' && placedBy === session.ownerId;
  if (!adminPlaced && !ownerPlaced) {
    return { kind: 'refused', reason: '카드 주인이나 어드민이 배치한 카드만 노드에서 실행합니다' };
  }
  // R17 · .prd/42 §8 — a node card needs its node: offline, the turn does not start (never on the main host instead).
  // A card before its first node turn goes back to main at its next message (the ingress plan, V3.4); a pinned one stays.
  if (directory && typeof placement.nodeId === 'string' && !directory.isOnline(placement.nodeId)) {
    if (hasRunOnNode(session)) {
      return {
        kind: 'refused',
        reason:
          '노드가 오프라인입니다 — 이 카드는 노드에 고정되어 있어 메인에서 다시 띄우지 않습니다. 노드가 켜진 뒤 다시 보내 주세요',
      };
    }
    // Review round 1 of #1571 (V3.4) — before the card's first node turn nothing went to the node: the card may go back
    // to main — if the line takes its request back (the claude handler); the words are then the outcome's (round 3).
    return {
      kind: 'refused',
      reason: '노드가 오프라인입니다 — 이 카드는 아직 노드에서 돈 적이 없습니다',
      notStarted: true,
    };
  }
  // RN-10a (#1675, A52) — no turn on a node whose agent is below the protocol floor (it may not understand the spawn).
  // A card that never ran there is known not started (it may go back to main); a pinned one waits for the reinstall.
  // A node merely waiting for its agent update is not blocked: it runs turns as before (the update waits for it).
  if (
    directory?.takesTurns &&
    typeof placement.nodeId === 'string' &&
    directory.isOnline(placement.nodeId) &&
    !directory.takesTurns(placement.nodeId)
  ) {
    const reason =
      '노드의 에이전트가 이 호스트가 턴을 보내는 버전보다 오래되었습니다 — 그 기계에서 설치 줄을 한 번 다시 돌려 주세요';
    return hasRunOnNode(session) ? { kind: 'refused', reason } : { kind: 'refused', reason, notStarted: true };
  }
  // RN-9 (#1540, D6-b) — one live card per checkout of a node at a time, whatever brought two together.
  const checkout = (placement as { checkout?: { path?: unknown } }).checkout;
  if (options.cards && typeof placement.nodeId === 'string' && typeof checkout?.path === 'string') {
    const holder = checkoutHolder(options.cards(), placement.nodeId, checkout.path, session);
    if (holder) return { kind: 'refused', reason: checkoutTakenText(checkout.path, holder) };
  }
  return { kind: 'node', port: await (options.load ?? servicesPort)() };
}
