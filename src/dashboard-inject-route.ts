/**
 * The route context of a message the host puts in a Slack thread for the dashboard (`injectDashboardMessage`,
 * `src/index.ts`).
 *
 * - `verbatim` → `verbatimPrompt` (the host's own words, dispatched as written), with `hostTurn` (#854) when given;
 * - `adminMode` → {@link ADMIN_MODE_ROUTE} (an admin in 관리자 모드: the #767 gate runs it without the owner);
 * - `projectOrder` → {@link projectOrderRoute} (an order of a project's chat);
 * - on a node card, no signed-in actor (a viewer token, the host's own injection — `sendAsOwner`) → `actorUnknown`
 *   (#1533, review R1 of #1553): the message runs as the card's owner, but nobody known said it, so the card's turn does
 *   not take the owner's sandbox-off switch for it (D3 · R16). The mark only narrows: a turn carrying it is sandboxed.
 *   Any other card gets no mark (review R3): its route context — and so its compaction replay queue's merge and its
 *   replays — is exactly what it was before #1533.
 *
 * Undefined when there is nothing to say (a signed-in sender's plain message).
 */
import { ADMIN_MODE_ROUTE } from './instruction-approval';
import { type ProjectOrderSend, projectOrderRoute } from './projects/chat/order-route';

export function injectedRouteContext(
  extra: {
    readonly verbatim?: true;
    readonly hostTurn?: true;
    readonly adminMode?: true;
    readonly projectOrder?: ProjectOrderSend;
  },
  actorUserId: string | undefined,
  card: { readonly nodePlacement?: unknown },
): Record<string, true | string> | undefined {
  const nodeCard = card.nodePlacement !== undefined && card.nodePlacement !== null;
  const route: Record<string, true | string> = {
    ...(extra.verbatim ? { verbatimPrompt: true as const } : {}),
    ...(extra.verbatim && extra.hostTurn ? { hostTurn: true as const } : {}),
    ...(extra.adminMode ? ADMIN_MODE_ROUTE : {}),
    ...(extra.projectOrder ? projectOrderRoute(extra.projectOrder) : {}),
    ...(nodeCard && !actorUserId ? { actorUnknown: true as const } : {}),
  };
  return Object.keys(route).length > 0 ? route : undefined;
}
