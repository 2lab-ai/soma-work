/**
 * The route context of a message the host puts in a Slack thread for the dashboard (`injectDashboardMessage`,
 * `src/index.ts`).
 *
 * - `verbatim` → `verbatimPrompt` (the host's own words, dispatched as written), with `hostTurn` (#854) when given;
 * - `adminMode` → {@link ADMIN_MODE_ROUTE} (an admin in 관리자 모드: the #767 gate runs it without the owner);
 * - no signed-in actor (a viewer token, the host's own injection — `sendAsOwner`) → `actorUnknown` (#1533, review R1
 *   of #1553): the message runs as the card's owner, but nobody known said it, so a node card's turn does not take
 *   the owner's sandbox-off switch for it (D3 · R16). The mark only narrows: a turn carrying it is sandboxed.
 *
 * Undefined when there is nothing to say (a signed-in sender's plain message).
 */
import { ADMIN_MODE_ROUTE } from './instruction-approval';

export function injectedRouteContext(
  extra: { readonly verbatim?: true; readonly hostTurn?: true; readonly adminMode?: true },
  actorUserId: string | undefined,
): Record<string, true> | undefined {
  const route: Record<string, true> = {
    ...(extra.verbatim ? { verbatimPrompt: true as const } : {}),
    ...(extra.verbatim && extra.hostTurn ? { hostTurn: true as const } : {}),
    ...(extra.adminMode ? ADMIN_MODE_ROUTE : {}),
    ...(actorUserId ? {} : { actorUnknown: true as const }),
  };
  return Object.keys(route).length > 0 ? route : undefined;
}
