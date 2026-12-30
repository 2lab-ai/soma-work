/**
 * The user's own placements (#1535, RN-3, .prd/42 §7 · §8, R17 · D4 · D5): where a person's card runs — the main host,
 * or the person's own personal node. Only on a host with both switches on (`remoteNodes.registration` and
 * `remoteNodes.dispatch`) and the node directory installed at boot (`setUserNodeDirectory`): otherwise
 * {@link userNodeDirectory} is undefined and nothing here exists — no `node` command, no button, no plan (golden).
 *
 * - Own card, own node: a person places only their own card, only on their own live node — an admin neither places
 *   someone else's card nor any card on someone else's personal node (D4's cost, R16). RN-5's `agent place` (an admin's
 *   own card on the admin's own node) stays as it is.
 * - Where a new card's first turn runs is decided once, at the ingress gate ({@link NodeRunPlanner.plan}): the node a
 *   person chose for a waiting card (내 맥에서 실행 — `runWaitingCardOnNode`, the replay carries it) or their default
 *   run location (`node default`, the settings page) — not for a new card a cron fire opens, unless its job opted into
 *   the node (#1665, `runOn: 'node'`). The plan rides the event as `routeContext.nodeRun` (host-only —
 *   a Slack event's is dropped at the door) and the session initializer places the new session before its first turn
 *   ({@link NodeRunPlanner.placeNewCard}).
 * - D5: a node card's turn is outside the person's task-queue limit and holds no slot (`offLimit`); no CPU cap on it
 *   (`taskCpuCap`). Policy limits only — the resource caps (frames, connections) are the hub's, unchanged.
 * - V3.4 / R17: the node offline before the card's first node turn → the card is a main card (placement dropped, the
 *   thread told, the main limit applies) — at the ingress plan, or at the dispatch gate when nothing was sent to the
 *   node yet ({@link fallBackToMain}: only once the line took its request back as a main request). A node card has
 *   no main session folder (ADR 0004 §8); it gets one when it falls back (`mainFallback`). Once the first node turn
 *   opened the CLI there the card is pinned ({@link pinNodePlacement}): offline, its turn is refused
 *   (`resolveNodeDispatch`) — never rerun on the main host.
 * - Review round 3 of #1571: a turn that may be its card's first on the node holds its request in the line
 *   (`firstNodeTurn`), whose one persisted state for it (`nodeRequest`: taken → started | handedToMain | let go) the plan
 *   reads — a request carried to a card that already ran on its node is not run again (`alreadyStarted`), and a request
 *   handed back to main wins over a placement a restart left behind (`handedToMain`).
 *
 * Pure but for what is injected: nothing here loads the remote code (the directory is the services' view, installed by
 * the daemon behind the switch).
 */
import * as path from 'node:path';
import { goesOnInProject } from './projects/vault';
import { isNodeDispatchOn } from './remote-nodes-config';
import type { NodePlacement } from './types';
import type { UserTaskQueue } from './user-task-queue/user-task-queue';

/** A registered node as the user surfaces see it (the registry's row, `src/remote-node/registry.ts`). */
export interface UserNode {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly workRoot: string;
  readonly revokedAt?: string;
  readonly sandboxOff?: true;
  /** RN-9 (#1540, D6-a) — where its owner allows a card's existing checkout (real node paths). Absent: none. */
  readonly allowedRoots?: readonly string[];
}

/** RN-9 (#1540, D6) — a card's chosen checkout: the folder on the node and the allowed root it was chosen under. */
export interface NodeCheckout {
  readonly root: string;
  readonly path: string;
}

export type CheckoutRefusal = { readonly ok: false; readonly reason: string };

/**
 * RN-9 (#1540, D6) — a node's allowed roots and its cards' checkouts, as the user surfaces reach them (both switches on;
 * the services' port — `src/remote-node/services.ts`, judged on the node's facts by `node-checkouts.ts`, loaded lazily).
 */
export interface NodeCheckouts {
  /** The node is online with an agent that works in checkouts (from 0.4.0 — older ones get no checkout option). */
  works(nodeId: string): boolean;
  /** The owner allows `root` on their own node, judged on the node's facts now; stored as its real path. */
  addRoot(
    nodeId: string,
    userId: string,
    root: string,
  ): Promise<{ readonly ok: true; readonly node: UserNode; readonly root: string } | CheckoutRefusal>;
  /** The owner takes `root` back. */
  removeRoot(
    nodeId: string,
    userId: string,
    root: string,
  ): { readonly ok: true; readonly node: UserNode } | CheckoutRefusal;
  /** `path` may be a card's checkout on `nodeId`: inside one of its allowed roots, judged on the node's facts now. */
  check(
    nodeId: string,
    path: string,
  ): Promise<{ readonly ok: true; readonly checkout: NodeCheckout } | CheckoutRefusal>;
  /**
   * Put on the ledger that `actor` chose (or, `path` undefined, reset) a card's checkout. `false`: it could not be — the
   * choice is not made (review P3-3: nothing untraceable).
   */
  record?(entry: {
    readonly actor: string;
    readonly nodeId: string;
    readonly session: string;
    readonly path?: string;
  }): boolean | void;
}

/** What the user surfaces read and change of the node services — synchronously (the ingress gate cannot await). */
export interface UserNodeDirectory {
  /** The node's row (a deleted one too), or undefined. May throw when the registry cannot be read. */
  get(id: string): UserNode | undefined;
  /** The person's live nodes, oldest first. May throw when the registry cannot be read. */
  ownedBy(userId: string): UserNode[];
  /** The node's control connection is up now. */
  isOnline(id: string): boolean;
  /**
   * RN-10a (#1675, A52) — the node is online with an agent the main side starts a turn on (`NODE_TURN_AGENT_FLOOR` on).
   * Absent: every online node does.
   */
  takesTurns?(id: string): boolean;
  /** The node's agent began to restart into an update less than `within` ms ago: it takes no turn until it is back. */
  updating?(id: string, within: number): boolean;
  /** The card's turns that an earlier process of this host left on the node ({@link turnsLeftBehind}). */
  leftBehind?(sessionKey: string, id: string, release?: boolean): string[];
  /** The owner turns the node's sandbox off (`true`) or back on; throws for anyone else or a deleted node. */
  setSandbox(id: string, userId: string, off: boolean): UserNode;
  /** RN-9 (#1540) — allowed roots and checkouts (absent: this host has none to offer). */
  readonly checkouts?: NodeCheckouts;
}

/** Where a person's default run location is kept: a node id, or nothing (the main host) — the user settings store. */
export interface RunLocationDefaults {
  get(userId: string): string | undefined;
  /**
   * `false`: nothing was saved — the person has no settings record, and the location never makes one (a new record
   * would be an approval, review round 1 of #1571).
   */
  set(userId: string, nodeId: string | undefined): boolean | void;
}

let installed: UserNodeDirectory | undefined;

/** Install the daemon's node directory (boot, once — only with both switches on). */
export function setUserNodeDirectory(next: UserNodeDirectory | undefined): void {
  installed = next;
}

/** The node directory while the user surfaces are on (both switches, and installed); undefined otherwise. */
export function userNodeDirectory(): UserNodeDirectory | undefined {
  return isNodeDispatchOn() ? installed : undefined;
}

/** RN-9 — a card as the checkout rules read it (a session). */
export interface CheckoutCard {
  readonly nodePlacement?: unknown;
  readonly terminated?: boolean;
  readonly title?: string;
  readonly channelId?: string;
  readonly threadTs?: string;
}

/** RN-9 — two checkouts overlap: the same folder, or one inside the other (review P3-5 — a nested repository). */
export function checkoutsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * RN-9 (#1540, D6-b) — the live card (not terminated) other than `self` that works in `path` on node `nodeId`, or in a
 * checkout inside it or holding it — one live card per checkout of a node at a time — or undefined.
 */
export function checkoutHolder(
  cards: Iterable<readonly [string, CheckoutCard]>,
  nodeId: string,
  path: string,
  self?: unknown,
): { readonly key: string; readonly card: CheckoutCard; readonly path: string } | undefined {
  for (const [key, card] of cards) {
    if (card === self || card.terminated === true) continue;
    const placement = card.nodePlacement as { nodeId?: unknown; checkout?: { path?: unknown } } | null | undefined;
    const held = placement?.checkout?.path;
    if (placement?.nodeId === nodeId && typeof held === 'string' && checkoutsOverlap(held, path)) {
      return { key, card, path: held };
    }
  }
  return undefined;
}

/** RN-9 — how a card is named to its owner: its title, or its thread. */
export function cardLabel(card: CheckoutCard, key: string): string {
  if (card.title) return `*${card.title}*`;
  if (card.channelId) return `<#${card.channelId}>${card.threadTs ? ` 스레드 \`${card.threadTs}\`` : ''}`;
  return `\`${key}\``;
}

/** RN-9 — the words when another live card already works in the checkout. */
export function checkoutTakenText(
  path: string,
  holder: { readonly key: string; readonly card: CheckoutCard; readonly path?: string },
): string {
  if (holder.path !== undefined && holder.path !== path) {
    return `🚫 체크아웃 \`${path}\`은 다른 카드가 일하는 체크아웃 \`${holder.path}\`과 겹칩니다 — ${cardLabel(holder.card, holder.key)}. 겹치는 체크아웃(그 안 · 그 위)에서도 한 번에 한 카드만 돕니다${CHECKOUT_WAY_OUT}`;
  }
  return `🚫 체크아웃 \`${path}\`에서는 다른 카드가 일하고 있습니다 — ${cardLabel(holder.card, holder.key)}. 한 체크아웃에는 한 번에 한 카드만 돕니다${CHECKOUT_WAY_OUT}`;
}

/** RN-9 (review fable 6) — how a checkout another card holds comes free. */
const CHECKOUT_WAY_OUT = ' — 그 카드 스레드에서 `close`로 카드를 끝내면 고를 수 있습니다';

/**
 * RN-9 (#1540, D6-b) — a checkout chosen in a thread before its card exists (`node folder <path>` in a new thread): kept
 * for the new card that thread starts, used by {@link NodeRunPlanner.placeNewCard} only when that card is placed on the
 * node it was chosen on, by the person who chose it — once. In memory only (a restart forgets it: the card then works in
 * its card folder), at most {@link MAX_PENDING_CHECKOUTS}, each for {@link PENDING_CHECKOUT_TTL_MS}.
 */
export interface PendingCheckout {
  readonly nodeId: string;
  readonly by: string;
  readonly checkout: NodeCheckout;
  /** When it was chosen (ms). */
  readonly at: number;
  /**
   * Review K10 — the thread's card was waiting in its owner's line then: that entry's id. When the entry leaves the line
   * without starting (cancelled, its thread closed) the choice goes with it (`forgetPendingCheckoutOfEntry`).
   */
  readonly entryId?: string;
}

/** RN-9 — how long a checkout chosen before its card exists is kept. */
export const PENDING_CHECKOUT_TTL_MS = 24 * 60 * 60 * 1000;
/** RN-9 (review fable 4) — the most checkouts one person keeps for cards not started yet; past it their oldest goes. */
export const MAX_PENDING_CHECKOUTS_PER_USER = 16;
/** RN-9 — the most kept at all: past it a new choice is refused (nobody's is pushed out by someone else's). */
export const MAX_PENDING_CHECKOUTS = 4096;

const pendingCheckouts = new Map<string, PendingCheckout>();

/** RN-9 — `placement` with the card's chosen checkout on it (or none): the same node, the same maker — only the folder. */
export function withCheckout(placement: NodePlacement, checkout: NodeCheckout | undefined): NodePlacement {
  const { checkout: _was, ...rest } = placement;
  return checkout ? { ...rest, checkout: { root: checkout.root, path: checkout.path } } : rest;
}

/**
 * RN-9 (#1540, D6-b) — the card's owner chose `checkout` for it (or, undefined, went back to the card's folder): on the
 * placement it has. The caller checked who may (`node folder` — the owner, before the first node turn).
 */
export function setCardCheckout(session: { nodePlacement?: NodePlacement }, checkout: NodeCheckout | undefined): void {
  if (!session.nodePlacement) return;
  session.nodePlacement = withCheckout(session.nodePlacement, checkout);
}

/**
 * RN-9 — keep `choice` for the new card of `sessionKey` (replacing one kept before). Past
 * {@link MAX_PENDING_CHECKOUTS_PER_USER} of the chooser's, their oldest goes (review fable 4 — never anyone else's);
 * false when the store is full ({@link MAX_PENDING_CHECKOUTS}) and nothing was kept.
 */
export function setPendingCheckout(sessionKey: string, choice: PendingCheckout): boolean {
  if (!pendingCheckouts.has(sessionKey) && pendingCheckouts.size >= MAX_PENDING_CHECKOUTS) return false;
  pendingCheckouts.delete(sessionKey);
  pendingCheckouts.set(sessionKey, choice);
  const mine = [...pendingCheckouts].filter(([, kept]) => kept.by === choice.by);
  for (const [key] of mine.slice(0, Math.max(0, mine.length - MAX_PENDING_CHECKOUTS_PER_USER))) {
    pendingCheckouts.delete(key);
  }
  return true;
}

/** RN-9 (review K10) — the waiting entry `entryId` left the line without starting: a choice tied to it goes. */
export function forgetPendingCheckoutOfEntry(entryId: string): void {
  for (const [key, choice] of [...pendingCheckouts]) if (choice.entryId === entryId) pendingCheckouts.delete(key);
}

/** RN-9 — the checkout kept for the new card of `sessionKey`, unless it is too old (then it goes). */
export function pendingCheckoutOf(sessionKey: string, now: number = Date.now()): PendingCheckout | undefined {
  const choice = pendingCheckouts.get(sessionKey);
  if (!choice) return undefined;
  if (now - choice.at > PENDING_CHECKOUT_TTL_MS) {
    pendingCheckouts.delete(sessionKey);
    return undefined;
  }
  return choice;
}

/** RN-9 — forget the checkout kept for `sessionKey`; true when there was one. */
export function clearPendingCheckout(sessionKey: string): boolean {
  return pendingCheckouts.delete(sessionKey);
}

/** RN-9 — the thread (other than `exceptKey`) whose new card was given `path` on `nodeId`, or undefined. */
export function pendingCheckoutHolder(nodeId: string, path: string, exceptKey?: string): string | undefined {
  for (const [key] of [...pendingCheckouts]) {
    if (key === exceptKey) continue;
    const choice = pendingCheckoutOf(key);
    if (choice && choice.nodeId === nodeId && checkoutsOverlap(choice.checkout.path, path)) return key;
  }
  return undefined;
}

/** Tests: forget every kept choice. */
export function resetPendingCheckouts(): void {
  pendingCheckouts.clear();
}

/** The card's folder name on the node: its session key, with every character a folder name may not hold replaced. */
export function nodeFolderName(sessionKey: string): string {
  return sessionKey.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120) || 'session';
}

export type OwnPlacement =
  | { readonly ok: true; readonly placement: NodePlacement; readonly node: UserNode }
  | { readonly ok: false; readonly reason: string };

/**
 * An `owner/repo` the node turn's git token can be held to — the rule `agent place <node> owner/repo` takes its
 * repository by (`agent-place-handler.ts`'s grammar) and the git credential ledger serves (`git-credentials.ts`).
 */
const PLACEABLE_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * #1646 — the card's repository for a user placement, the way a main-host card knows it: the one repository its
 * channel is mapped to (the channel registry's `repos`, read from the channel's topic and purpose — the same single
 * repository `card-where.ts` shows for a main card), held to {@link PLACEABLE_REPO}. None, more than one (which one is
 * the card's is not guessed), or a name the ledger cannot serve: no repository — the card is placed all the same, and
 * the node's push is refused with the reason and the way out (`git-credentials.ts`).
 *
 * Bound once, not read at each turn: the scope of the node's push token is decided at a moment the owner caused (as
 * `agent place` decides it), and it does not move under a pinned card whose clone already lives on the node — a later
 * edit of the channel's topic (any member may make one) never points a running node card's token at another
 * repository. The binding is made at the card's first node turn ({@link bindPendingPlacementRepo}) — review round 3
 * of #1648 (Y2): there, and only there, it is saved before it is used; a placement never binds. D1 — no per-user GitHub authorization is asked, on purpose: parity with the main host,
 * where a card already runs git and gh as the bot with the installation-wide token; the node's token is narrower (one
 * repository, contents and pull requests, revoked at the turn's end). Every binding is in the remote-node audit ledger
 * (`card.repo`) before it is made.
 */
export function placementRepoOf(repos: readonly string[] | undefined): string | undefined {
  if (!Array.isArray(repos) || repos.length !== 1) return undefined;
  const [repo] = repos;
  return typeof repo === 'string' && PLACEABLE_REPO.test(repo) ? repo : undefined;
}

/** #1646 — one binding of a card to its channel's repository, as the audit ledger records it (`card.repo`). */
export interface PlacementRepoBinding {
  /** The card's owner — who placed it. */
  readonly actor: string;
  readonly channel: string;
  readonly repo: string;
  readonly nodeId: string;
  /** The card (its session key). */
  readonly session: string;
}

/** #1646 — where a user placement's repository comes from, and where its binding is recorded. */
export interface PlacementRepoSource {
  /** The repositories the channel is mapped to; undefined: the registry cannot say (not read yet, channel unknown). */
  readonly channelRepos: (channelId: string) => readonly string[] | undefined;
  /** Record the binding in the remote-node audit ledger; false: not recorded — then it is not made. */
  readonly record: (binding: PlacementRepoBinding) => boolean;
}

let repoSource: PlacementRepoSource | undefined;

/** Install the daemon's repository source (boot, with both switches on — off: none, no binding anywhere). */
export function setPlacementRepoSource(next: PlacementRepoSource | undefined): void {
  repoSource = next;
}

/**
 * The card's repository now: `bound` (to the channel's one repository, recorded in the audit ledger first — or to
 * none), `unknown` (the registry cannot say), or `unrecorded` (a binding the ledger did not take — nobody could trace
 * it, so it is not made).
 */
type RepoLookup =
  | { readonly state: 'bound'; readonly repo?: string }
  | { readonly state: 'unknown' }
  | { readonly state: 'unrecorded' };

function lookUpRepo(
  source: PlacementRepoSource,
  card: { readonly ownerId?: string; readonly channelId?: string },
  nodeId: string,
  sessionKey: string,
): RepoLookup {
  const channel = typeof card.channelId === 'string' ? card.channelId : '';
  if (!channel) return { state: 'bound' };
  let repos: readonly string[] | undefined;
  try {
    repos = source.channelRepos(channel);
  } catch {
    return { state: 'unknown' };
  }
  if (repos === undefined) return { state: 'unknown' };
  const repo = placementRepoOf(repos);
  if (!repo) return { state: 'bound' };
  let kept = false;
  try {
    kept = source.record({ actor: card.ownerId ?? '', channel, repo, nodeId, session: sessionKey });
  } catch {
    kept = false;
  }
  return kept ? { state: 'bound', repo } : { state: 'unrecorded' };
}

/**
 * Review round 1 of #1648 (M4) — the card's first node turn (before its options are built): the placement's pending
 * repository (every user placement's, review round 3 Y2) is looked up and bound — to the channel's one repository, or
 * (the registry cannot say) to none, so the push refusal names why. Once bound it is never read again. A binding the audit ledger did not take
 * stays pending for the next turn. Review round 2 (X3) — the binding is used only once it is saved: `save` must throw
 * when the sessions are not written (`saveSessionsOrThrow`); then the placement is put back to pending — this turn
 * runs without a repository (the push refusal says it is not bound yet), the next turn binds it again — and the save's
 * error is thrown on. True when the placement was bound and saved.
 */
export function bindPendingPlacementRepo(
  session: { nodePlacement?: NodePlacement; readonly ownerId?: string; readonly channelId?: string },
  sessionKey: string,
  save: () => void,
  source: PlacementRepoSource | undefined = repoSource,
): boolean {
  const placement = session.nodePlacement;
  if (!placement || placement.repoPending !== true || !source) return false;
  const found = lookUpRepo(source, session, placement.nodeId, sessionKey);
  if (found.state === 'unrecorded') return false;
  const { repoPending: _pending, ...bound } = placement;
  session.nodePlacement = withRepo(bound, found.state === 'bound' ? found : { state: 'bound' });
  try {
    save();
  } catch (error) {
    session.nodePlacement = placement;
    throw error;
  }
  return true;
}

/** The placement with what the lookup found: its repository (bound), none (bound to none), or pending. */
function withRepo(placement: NodePlacement, found: RepoLookup): NodePlacement {
  if (found.state !== 'bound') return { ...placement, repoPending: true };
  return found.repo ? { ...placement, repo: found.repo } : placement;
}

/**
 * `userId`'s own card on `userId`'s own live node: the placement (the card's folder under the node's work root, D6;
 * `placedBy` the person). Anyone else's card, anyone else's node, a deleted or unknown node: refused.
 */
export function ownNodePlacement(
  directory: UserNodeDirectory,
  input: {
    readonly userId: string;
    readonly cardOwner: string | undefined;
    readonly sessionKey: string;
    readonly nodeId: string;
  },
): OwnPlacement {
  if (!input.cardOwner || input.cardOwner !== input.userId) {
    return {
      ok: false,
      reason: '🚫 자기 카드만 노드에 배치할 수 있습니다 — 남의 카드를 노드에 새로 배치하는 권한은 없습니다.',
    };
  }
  let node: UserNode | undefined;
  try {
    node = directory.get(input.nodeId);
  } catch {
    return { ok: false, reason: '❌ 노드 등록부를 읽지 못했습니다. 잠시 뒤 다시 해 보세요.' };
  }
  if (!node || node.revokedAt !== undefined) {
    return { ok: false, reason: `노드 \`${input.nodeId}\`가 등록부에 없습니다.` };
  }
  if (node.owner !== input.userId) {
    return {
      ok: false,
      reason: '🚫 자기 노드에만 배치할 수 있습니다 — 남의 개인 노드에 카드를 새로 배치하는 권한은 없습니다.',
    };
  }
  return {
    ok: true,
    node,
    placement: {
      nodeId: node.id,
      workDir: path.posix.join(node.workRoot, nodeFolderName(input.sessionKey)),
      placedBy: input.userId,
    },
  };
}

/**
 * One of `userId`'s own live nodes by its id or name (case-insensitive); with no reference, the person's only node.
 * Never anyone else's. Two nodes may share a name (a Mac installed again after a failed first try keeps the earlier,
 * never-connected row): by name the one node seen online is taken; when the name cannot tell them apart (none online,
 * more than one, or a state that could not be read) nothing is guessed — the answer asks for an id and lists each
 * name, id and state (🟢 online · ⚪ offline · ❔ unknown — symbols, so the list reads the same in every language).
 * `exactId`: an id only, no name (the settings page sends ids).
 */
export function findOwnNode(
  directory: UserNodeDirectory,
  userId: string,
  ref: string | undefined,
  options: { readonly exactId?: boolean } = {},
): { readonly ok: true; readonly node: UserNode } | { readonly ok: false; readonly reason: string } {
  let mine: UserNode[];
  try {
    mine = directory.ownedBy(userId).filter((n) => n.owner === userId && n.revokedAt === undefined);
  } catch {
    return { ok: false, reason: '❌ 노드 등록부를 읽지 못했습니다. 잠시 뒤 다시 해 보세요.' };
  }
  if (mine.length === 0) {
    return { ok: false, reason: '등록한 노드가 없습니다 — `agent install`로 내 맥을 노드로 등록하세요.' };
  }
  // One read of each node's state: the choice and the list shown stand on the same observation.
  const state = new Map<string, boolean | undefined>();
  const stateOf = (n: UserNode): boolean | undefined => {
    if (!state.has(n.id)) {
      try {
        state.set(n.id, directory.isOnline(n.id) === true);
      } catch {
        state.set(n.id, undefined);
      }
    }
    return state.get(n.id);
  };
  const mark = (n: UserNode) => {
    const s = stateOf(n);
    return s === true ? '🟢' : s === false ? '⚪' : '❔';
  };
  const listed = (nodes: readonly UserNode[]) => nodes.map((n) => `\`${n.name}\` \`${n.id}\` ${mark(n)}`).join(', ');
  if (ref === undefined || ref === '') {
    if (mine.length === 1) return { ok: true, node: mine[0] };
    // Each with its id: a name may repeat, or be another node's id (the id would win when typed back).
    return { ok: false, reason: `노드가 ${mine.length}대입니다 — 이름이나 id를 붙여 주세요 (${listed(mine)}).` };
  }
  const byId = mine.find((n) => n.id === ref);
  if (byId) return { ok: true, node: byId };
  if (options.exactId) return { ok: false, reason: `내 노드 중에 \`${ref}\`가 없습니다.` };
  const wanted = ref.toLowerCase();
  const named = mine.filter((n) => n.name.toLowerCase() === wanted);
  if (named.length === 0) return { ok: false, reason: `내 노드 중에 \`${ref}\`가 없습니다.` };
  if (named.length === 1) return { ok: true, node: named[0] };
  const states = named.map(stateOf);
  const live = named.filter((_n, i) => states[i] === true);
  if (live.length === 1 && !states.includes(undefined)) return { ok: true, node: live[0] };
  return {
    ok: false,
    reason: `\`${ref}\` 이름의 노드가 ${named.length}대입니다 — id로 골라 주세요 (${listed(named)}).`,
  };
}

/** The person's first own node that is online now, else their first (oldest) one; never anyone else's. */
function firstOwnNode(
  directory: UserNodeDirectory,
  userId: string,
): { readonly ok: true; readonly node: UserNode } | { readonly ok: false; readonly reason: string } {
  let mine: UserNode[];
  try {
    mine = directory.ownedBy(userId).filter((n) => n.owner === userId && n.revokedAt === undefined);
  } catch {
    return { ok: false, reason: '❌ 노드 등록부를 읽지 못했습니다. 잠시 뒤 다시 해 보세요.' };
  }
  const node = mine.find((n) => directory.isOnline(n.id)) ?? mine[0];
  if (!node) return { ok: false, reason: '등록한 노드가 없습니다 — `agent install`로 내 맥을 노드로 등록하세요.' };
  return { ok: true, node };
}

/** The placement is pinned: its first node turn opened the CLI on the node (R17). */
export function isPinnedPlacement(placement: unknown): boolean {
  return typeof (placement as { pinnedAt?: unknown } | null | undefined)?.pinnedAt === 'number';
}

/**
 * The card already ran on its node (R17 — it stays there): its placement is pinned, or (bot review of #1571) a placement
 * from before the pin (RN-5's, no `pinnedAt`) whose card has a CLI session — `agent place` cleared it, so a session there
 * is the node CLI's own, adopted from a node turn that ran.
 */
export function hasRunOnNode(
  session: { readonly nodePlacement?: unknown; readonly sessionId?: string } | undefined,
): boolean {
  const placement = session?.nodePlacement;
  if (placement === undefined || placement === null) return false;
  return isPinnedPlacement(placement) || !!session?.sessionId;
}

/**
 * The card's first node turn opened the CLI on its node (the node CLI's `system/init`): pin the card there, once. True
 * when it was pinned now (the caller saves the session).
 */
export function pinNodePlacement(session: { nodePlacement?: NodePlacement }, now: number = Date.now()): boolean {
  const placement = session.nodePlacement;
  if (!placement || placement.pinnedAt !== undefined) return false;
  session.nodePlacement = { ...placement, pinnedAt: now };
  return true;
}

/**
 * Bot review of #1571 — the CLI session of a card is about to be cleared (a reset, an abort): when it is the only sign
 * that the card already ran on its node (a placement from before the pin), pin the placement first. True when pinned.
 */
export function pinIfRanOnNode(session: { nodePlacement?: NodePlacement; sessionId?: string }): boolean {
  return hasRunOnNode(session) ? pinNodePlacement(session) : false;
}

/**
 * Review rounds 2–3 of #1571 — the host's line for a node card's first request (the per-user task queue, installed by
 * the ingress with its planner): it holds the request from its gate; hears that its node turn started (`started` —
 * persisted before the pin is saved); takes it back as a main request when the card falls back to main (`handOff` —
 * true only when it took one, persisted before the placement goes); `mainCard` gives the card its main session folder
 * once it is a main card.
 */
export interface NodeRunLine {
  handOff(session: object, sessionKey: string): boolean;
  started(sessionKey: string): void;
  mainCard?(session: object, sessionKey: string): void;
}

let line: NodeRunLine | undefined;

/** Install the host's line (the ingress, with its planner); undefined with either switch off. */
export function setNodeRunLine(next: NodeRunLine | undefined): void {
  line = next;
}

/**
 * V3.4 — the card's node is offline before anything went to it (the dispatch gate's `notStarted`, or the hub refusing
 * the channel before the spawn frame — `takeNodeOfflineBeforeSpawn`): the card never ran there. Its request is handed
 * to the line first (review round 2 of #1571: persisted, so a restart finds it — or, before this, the card still
 * placed and its request still held); only when the line took it (review round 3) is the placement dropped and the
 * card given its main folder: true. Nothing taken (nothing held for the card, the line failing, no line): the card
 * keeps its placement and the turn's error says the request did not run (`nodeOfflineFallbackText`) — false. A card
 * that ran on its node is never moved (R17): false.
 */
export function fallBackToMain(session: { nodePlacement?: unknown; sessionId?: string }, sessionKey?: string): boolean {
  const placement = session.nodePlacement as { nodeId?: unknown } | null | undefined;
  if (!placement || hasRunOnNode(session) || !sessionKey || !line) return false;
  if (turnsLeftBehind(session, sessionKey).length > 0) return false;
  let handed = false;
  try {
    handed = line.handOff(session, sessionKey) === true;
  } catch {
    handed = false;
  }
  if (!handed) return false;
  session.nodePlacement = undefined;
  try {
    line.mainCard?.(session, sessionKey);
  } catch {
    // No main folder: the card works in its owner's folder.
  }
  return true;
}

/**
 * The words of a node card's turn refused because its node is offline before its first node turn (V3.4), by what became
 * of its request (fable review of #1571, round 3): handed back to the line as a main request, or not.
 */
export function nodeOfflineFallbackText(handed: boolean): string {
  return handed
    ? '노드가 오프라인이라 이 카드는 메인에서 실행합니다 — 이 요청은 내 작업 대기열 맨 앞에서 메인 작업 한도를 기다리고, 자리가 나면 메인에서 한 번 시작합니다'
    : '노드가 오프라인이라 이 요청은 실행하지 않았습니다 — 메인으로 넘기지 못했습니다. 다시 보내 주세요 (노드가 꺼져 있는 동안 보낸 요청은 메인 카드로 돕니다)';
}

/**
 * The card's node turn opened its CLI on the node: the line hears it first (its request `started`, persisted — review
 * round 3 of #1571), before the caller saves the pin.
 */
export function nodeRunStarted(sessionKey: string): void {
  try {
    line?.started(sessionKey);
  } catch {
    // A line that cannot hear it: the pinned card still never runs the request again (`alreadyStarted`).
  }
}

/** Turns whose node the hub found offline before anything was sent (by session key, until the claude handler reads it). */
const offlineBeforeSpawn = new Set<string>();

/** Review round 2 of #1571 — the hub refused this session's channel as offline before the spawn frame was sent. */
export function noteNodeOfflineBeforeSpawn(sessionKey: string): void {
  offlineBeforeSpawn.add(sessionKey);
}

/** Whether {@link noteNodeOfflineBeforeSpawn} was said of this session since it was last read — once. */
export function takeNodeOfflineBeforeSpawn(sessionKey: string): boolean {
  return offlineBeforeSpawn.delete(sessionKey);
}

/**
 * Review round 1 of #1571 (D5) — where a host turn for this card runs, as the task-queue limit sees it, for the host
 * entry points that hold a main slot before they send (pr-watch's settled delivery): `node` — a card on its node, which
 * is online (it runs outside the limit — no main slot, like its gate's `offLimit`); `wait` — a card that ran on its
 * node, which is offline (it waits for the node, never runs on main); `main`. Either switch off: `main` (golden).
 */
export function hostTurnPlace(
  session: { readonly nodePlacement?: unknown; readonly sessionId?: string } | undefined,
): 'node' | 'wait' | 'main' {
  const directory = userNodeDirectory();
  const placement = session?.nodePlacement as { nodeId?: unknown } | null | undefined;
  if (!directory || !placement || typeof placement.nodeId !== 'string') return 'main';
  let online = false;
  try {
    online = directory.isOnline(placement.nodeId);
  } catch {
    online = false;
  }
  if (online) return 'node';
  return hasRunOnNode(session) ? 'wait' : 'main';
}

/**
 * The node of a card that ran on one (it stays there), for a retry that must not spend itself on a refusal: `online` now,
 * `away` (offline, it may come back), or `removed` by its owner (it will not). Undefined: no such card, or the switches
 * are off.
 */
export function cardNodeState(
  session: { readonly nodePlacement?: unknown; readonly sessionId?: string } | undefined,
): 'online' | 'away' | 'removed' | undefined {
  const directory = userNodeDirectory();
  const nodeId = (session?.nodePlacement as { nodeId?: unknown } | null | undefined)?.nodeId;
  if (!directory || typeof nodeId !== 'string' || !hasRunOnNode(session)) return undefined;
  try {
    const node = directory.get(nodeId);
    if (!node || node.revokedAt !== undefined) return 'removed';
    return directory.isOnline(nodeId) ? 'online' : 'away';
  } catch {
    return 'away'; // The registry cannot be read now: look again.
  }
}

/**
 * The turns of a card whose CLI an earlier process of this host left on the card's node, by the node's last hello (it may
 * be away since), until the node confirms them gone. Nothing of the card runs beside one, there or on the main host.
 * `release`: a person lets go of them (`agent release`).
 */
export function turnsLeftBehind(
  session: { readonly nodePlacement?: unknown } | undefined,
  sessionKey: string,
  release = false,
): string[] {
  const nodeId = (session?.nodePlacement as { nodeId?: unknown } | null | undefined)?.nodeId;
  if (typeof nodeId !== 'string') return [];
  return userNodeDirectory()?.leftBehind?.(sessionKey, nodeId, release) ?? [];
}

/**
 * How long a turn waits for a node that is away — from when nodes can connect, or from when its agent began to restart into
 * an update: an agent looks for the main host every 60 s.
 */
const NODES_RETURN_MS = 90_000;
let nodesConnectSince = Number.NEGATIVE_INFINITY;

/** Nodes can connect to this host from now on (boot, once — the web server is up). `at`: tests. */
export function noteNodesCanConnect(at = performance.now()): void {
  nodesConnectSince = at;
}

/** Whether the nodes may still be on their way back after a restart of this host. */
function nodesComeBack(): boolean {
  return performance.now() - nodesConnectSince < NODES_RETURN_MS;
}

/**
 * Whether a request that an earlier process of this host had sent to a node waits before it is tried again: that process
 * may have started its CLI there, and only the node can say so — it is away while the nodes come back, or names one.
 */
export function nodeSpeaksFirst(nodeId: string, sessionKey: string): boolean {
  const directory = userNodeDirectory();
  if (!directory || !nodesComeBack()) return false;
  return !directory.isOnline(nodeId) || !!directory.leftBehind?.(sessionKey, nodeId).length;
}

/**
 * Why the resume of a cut turn waits before it goes to its card's node: {@link turnsLeftBehind} (`old-cli`), the agent
 * restarts (`updating`), or it is away while the nodes come back after a restart of this host (`offline`). A card that is
 * not pinned waits too: the host may have died before the first word of its CLI there. Undefined: it goes now, or is
 * refused or run on the main host as ever. Asked twice a second: it reads what the hub has in memory, not the registry.
 */
export function cardNodeWait(
  session: { readonly nodePlacement?: unknown } | undefined,
  sessionKey: string,
): 'old-cli' | 'offline' | 'updating' | undefined {
  const directory = userNodeDirectory();
  const nodeId = (session?.nodePlacement as { nodeId?: unknown } | null | undefined)?.nodeId;
  if (!directory || typeof nodeId !== 'string') return undefined;
  const online = directory.isOnline(nodeId);
  if (online && turnsLeftBehind(session, sessionKey).length > 0) return 'old-cli';
  if (directory.updating?.(nodeId, NODES_RETURN_MS)) return 'updating';
  return !online && nodesComeBack() ? 'offline' : undefined;
}

/**
 * A new card's first message that may not run on a node: an epic's child (its epic's folder), a placed folder, an
 * incident, and a project's task (its memory is kept apart by this host's sandbox) — one started in a project, or one
 * its owner starts again in the thread of an earlier task of it.
 */
export function mainOnlyMessage(
  message: PlanEvent | Record<string, unknown> | undefined,
  card: { sessionKey: string; userId: string },
): boolean {
  const m = message as
    | {
        epicChild?: unknown;
        workingDirectoryOverride?: unknown;
        projectId?: unknown;
        routeContext?: { incidentRequest?: unknown };
      }
    | undefined;
  if (!m) return false;
  if (m.epicChild !== undefined || !!m.workingDirectoryOverride || !!m.routeContext?.incidentRequest) return true;
  return m.projectId !== undefined || goesOnInProject(card.sessionKey, card.userId);
}

/** The parts of a message the plan reads (`MessageEvent`). */
export interface PlanEvent {
  readonly channel: string;
  readonly ts: string;
  readonly thread_ts?: string;
  readonly epicChild?: unknown;
  readonly workingDirectoryOverride?: string;
  readonly routeContext?: { readonly nodeRun?: string; readonly incidentRequest?: unknown } & Record<string, unknown>;
}

export interface TurnPlanInput<E extends PlanEvent> {
  readonly sessionKey: string;
  /** Whose task the thread is (its session's owner, or the sender of a new thread's first message). */
  readonly userId: string;
  readonly session: { nodePlacement?: NodePlacement; ownerId?: string; sessionId?: string } | undefined;
  readonly event: E;
  /** A replay the task queue admitted (its run location was decided when it entered the line). */
  readonly admitted: boolean;
  /**
   * Review round 3 of #1571 — the line handed a request of this card back to main (it is on its way, or this is it —
   * `routeContext.mainFallback`): the card is a main card, whatever placement a restart left behind.
   */
  readonly handedToMain?: boolean;
}

export interface TurnPlan<E extends PlanEvent> {
  /** The event to run (with `routeContext.nodeRun` when a new card's first turn goes to a node). */
  readonly event: E & { readonly routeContext?: { readonly nodeRun?: string } };
  /** The turn is a personal node card's: outside the person's task-queue limit, holding no slot (D5). */
  readonly offLimit: boolean;
  /**
   * Bot review of #1571 — the node a claimed waiting card (내 맥에서 실행) was sent to cannot take it now: its admission
   * was node-only (it took no main slot), so it is gated again as a main request, not run as admitted. Also (review
   * round 1) any carried node (`routeContext.nodeRun`) that reaches a card that is no node card now — a claimed replay
   * to a thread whose card exists, the host's re-entry of a request whose node went offline at its dispatch.
   */
  readonly claimLost?: boolean;
  /**
   * Review round 1 of #1571 (ADR 0004 §8) — the card's node was offline before its first node turn: its placement was
   * dropped, the card is a main card now — the host gives it its main session folder (a node card has none).
   */
  readonly mainFallback?: boolean;
  /**
   * Review round 3 of #1571 — this turn may be its card's first on this node (a new card planned there, a placed card
   * not yet pinned — `agent place`'s too): the line holds its request until its node turn starts, it is handed back to
   * main, or its run ends.
   */
  readonly firstNodeTurn?: string;
  /**
   * Review round 3 of #1571 — a node request the line tried again (a carried node) reached a card that already ran on
   * its node: that request's node turn started — it is not run a second time.
   */
  readonly alreadyStarted?: true;
}

export interface NodeRunPlanner {
  /** Where this turn runs, decided at the ingress gate, synchronously. */
  plan<E extends PlanEvent>(input: TurnPlanInput<E>): TurnPlan<E>;
  /**
   * The session initializer's step before a new card's first turn: place it on the planned node — the owner's own card
   * on the owner's own node, or not at all (the card then stays on the main host). True when placed. RN-9 — with the
   * checkout chosen in its thread before it existed, when chosen on that node by its owner (once).
   */
  placeNewCard(
    session: { nodePlacement?: unknown; ownerId?: string; channelId?: string; threadTs?: string },
    sessionKey: string,
    nodeId: string,
  ): boolean;
  /** The session is a node card (its task runs outside the limit, D5). */
  isNodeCard(session: { readonly nodePlacement?: unknown; readonly ownerId?: string } | undefined): boolean;
}

export interface NodeRunPlannerDeps {
  /** The node directory, as the switches allow ({@link userNodeDirectory}). */
  readonly directory: () => UserNodeDirectory | undefined;
  readonly defaults: RunLocationDefaults;
  /** Tell the thread (fire-and-forget: a notice that fails never touches the turn). */
  readonly notify: (channel: string, threadTs: string, text: string) => void;
  /** Persist the sessions (a placement dropped). */
  readonly save: () => void;
  /**
   * #1646 — the card's repository: a new card placed on its owner's node carries the one its channel names
   * ({@link placementRepoOf}, recorded first), or waits for its first node turn when the registry cannot say yet.
   * Absent: the placement names none (the switches' golden path).
   */
  readonly repoSource?: PlacementRepoSource;
}

/** The thread's words when its card runs on the main host because its node is offline before the first turn. */
export function offlineNoticeText(nodeName: string): string {
  return `⚠️ 노드 *${nodeName}*가 오프라인이라 이 카드는 메인에서 실행합니다 (메인의 작업 한도가 적용됩니다).`;
}

/** #1665 — a cron fire whose job did not opt into the node: its new card is not placed by the default run location. */
function cronFireStaysOnMain(event: PlanEvent): boolean {
  const route = event.routeContext;
  return route?.cronFire === true && route.cronRunsOnNode !== true;
}

function withNodeRun<E extends PlanEvent>(event: E, nodeId: string | undefined): E {
  const route = { ...(event.routeContext ?? {}) } as Record<string, unknown>;
  if (nodeId === undefined) {
    if (!('nodeRun' in route)) return event;
    delete route.nodeRun;
  } else {
    route.nodeRun = nodeId;
  }
  return { ...event, routeContext: route } as E;
}

export function createNodeRunPlanner(deps: NodeRunPlannerDeps): NodeRunPlanner {
  const say = (event: PlanEvent, text: string) => {
    try {
      deps.notify(event.channel, event.thread_ts || event.ts, text);
    } catch {
      // A notice never touches the turn.
    }
  };
  /** The person's own live node, and whether it is online — or why not. */
  const usable = (directory: UserNodeDirectory, userId: string, nodeId: string) => {
    let node: UserNode | undefined;
    try {
      node = directory.get(nodeId);
    } catch {
      node = undefined;
    }
    if (!node || node.revokedAt !== undefined || node.owner !== userId) return { node: undefined, online: false };
    return { node, online: directory.isOnline(node.id) };
  };

  return {
    plan<E extends PlanEvent>(input: TurnPlanInput<E>): TurnPlan<E> {
      const directory = deps.directory();
      const main = { event: withNodeRun(input.event, undefined), offLimit: false };
      if (!directory) return { event: input.event, offLimit: false };
      // A node the host carried with the event (host-only): a claimed card's replay, or the host's re-entry.
      const carried = typeof input.event.routeContext?.nodeRun === 'string' && !!input.event.routeContext.nodeRun;
      const placement = input.session?.nodePlacement;
      if (placement !== undefined && placement !== null) {
        if (hasRunOnNode(input.session)) {
          // Review round 3 of #1571 — a request carried here is the one whose node turn pinned the card (a restart cut
          // the line's word of it): not again.
          return carried
            ? { event: input.event, offLimit: true, alreadyStarted: true }
            : { event: input.event, offLimit: true };
        }
        // Review round 3 of #1571 — the line handed the card's request back to main (a restart may have kept the
        // placement): the hand-off wins — the card is a main card, what is left of the placement goes (told already).
        if (input.handedToMain) {
          if (input.session) input.session.nodePlacement = undefined;
          try {
            deps.save();
          } catch {
            // The placement is gone from memory either way; the next save keeps it gone.
          }
          return { ...main, mainFallback: true, ...(carried ? { claimLost: true } : {}) };
        }
        // Before its first node turn the node is offline: the card is a main card now (V3.4).
        // Not beside a CLI of it that the node named, and the resume of its cut turn waits for the node's word
        // (`cardNodeWait`).
        const stays =
          !!directory.leftBehind?.(input.sessionKey, placement.nodeId).length ||
          (input.event.routeContext?.autoResume === true && nodesComeBack());
        if (!directory.isOnline(placement.nodeId) && !stays) {
          const name = (() => {
            try {
              return directory.get(placement.nodeId)?.name ?? placement.nodeId;
            } catch {
              return placement.nodeId;
            }
          })();
          if (input.session) input.session.nodePlacement = undefined;
          try {
            deps.save();
          } catch {
            // The placement is gone from memory either way; the next save keeps it gone.
          }
          say(input.event, offlineNoticeText(name));
          return { ...main, mainFallback: true, ...(carried ? { claimLost: true } : {}) };
        }
        return { event: input.event, offLimit: true, firstNodeTurn: placement.nodeId };
      }
      // A card that exists already ran (or runs) where it is: its location is not chosen again. A carried node had a
      // node-only admission (no main slot): it is gated again as a main request (fable review of #1571, P2).
      if (input.session) return carried ? { ...main, claimLost: true } : { event: input.event, offLimit: false };
      // A new card's first turn. An epic's child works in its epic's folder, an incident runs restricted on the main
      // host: neither goes to a node.
      const event = input.event;
      if (mainOnlyMessage(event, input)) {
        // A claimed one (내 맥에서 실행) had a node-only admission: it is gated again as a main request.
        return event.routeContext?.nodeRun ? { ...main, claimLost: true } : main;
      }
      const chosen = event.routeContext?.nodeRun;
      if (typeof chosen === 'string' && chosen) {
        // 내 맥에서 실행 (the replay of the entry it claimed): checked again, here.
        const { node, online } = usable(directory, input.userId, chosen);
        if (node && online) return { event, offLimit: true, firstNodeTurn: node.id };
        say(event, offlineNoticeText(node?.name ?? chosen));
        return { ...main, claimLost: true };
      }
      // A request that waited in the line was a main card when it lined up: it stays one.
      if (input.admitted) return main;
      // #1665 (owner decision pin-main) — a scheduled job's fire opens its new card on the main host whatever the
      // owner's default run location says: a node card's token covers one repository and it has no main-host files.
      // Only a job that opted into the node (`runOn: 'node'` → host-only `cronRunsOnNode`) follows the default.
      if (cronFireStaysOnMain(event)) return main;
      let preferred: string | undefined;
      try {
        preferred = deps.defaults.get(input.userId);
      } catch {
        preferred = undefined;
      }
      if (!preferred) return main;
      const { node, online } = usable(directory, input.userId, preferred);
      if (!node) {
        say(
          event,
          '⚠️ 기본 실행 위치로 정한 노드를 찾지 못해 이 카드는 메인에서 실행합니다 — `node default`로 다시 정하세요.',
        );
        return main;
      }
      if (!online) {
        say(event, offlineNoticeText(node.name));
        return main;
      }
      return { event: withNodeRun(event, node.id), offLimit: true, firstNodeTurn: node.id };
    },

    placeNewCard(session, sessionKey, nodeId) {
      // RN-9 (#1540, D6-b) — a checkout chosen in this thread before the card existed is the card's to use now, or
      // nobody's: taken first, so no way out of here leaves it behind (review P2-2).
      const chosen = pendingCheckoutOf(sessionKey);
      clearPendingCheckout(sessionKey);
      const directory = deps.directory();
      if (!directory || session.nodePlacement !== undefined) return false;
      const own = ownNodePlacement(directory, {
        userId: session.ownerId ?? '',
        cardOwner: session.ownerId,
        sessionKey,
        nodeId,
      });
      if (!own.ok) return false;
      // Review round 3 of #1648 (Y2) — the repository is not bound here: a binding is used only once a save took it,
      // and nothing here saves (throwing). The card's first node turn binds it — the one binder that records, saves and
      // only then lets the turn use it ({@link bindPendingPlacementRepo}).
      const pending = deps.repoSource ? { repoPending: true as const } : {};
      // Used on that node, for its chooser.
      if (chosen && chosen.nodeId === nodeId && chosen.by === session.ownerId) {
        session.nodePlacement = withCheckout({ ...own.placement, ...pending }, chosen.checkout);
        return true;
      }
      session.nodePlacement = { ...own.placement, ...pending };
      if (chosen && session.channelId) {
        try {
          deps.notify(
            session.channelId,
            session.threadTs ?? '',
            `⚠️ 이 스레드에서 고른 체크아웃 \`${chosen.checkout.path}\`은 쓰지 않습니다 — 카드가 그 노드에서, 고른 사람의 카드로 시작하지 않았습니다. 카드는 카드 폴더에서 돕니다.`,
          );
        } catch {
          // A notice never touches the turn.
        }
      }
      return true;
    },

    isNodeCard(session) {
      return !!deps.directory() && session?.nodePlacement !== undefined && session?.nodePlacement !== null;
    },
  };
}

export type ClaimResult =
  | { readonly ok: true; readonly node: UserNode }
  | { readonly ok: false; readonly status: 403 | 404 | 409; readonly reason: string };

/**
 * 내 맥에서 실행 (V3.1): `by`'s own waiting card leaves their line and starts on `by`'s own online node — once
 * (`UserTaskQueue.runOnNode` claims it atomically against the line's own release and a second click). Only a request
 * whose card has not started (`cardStarted` — the thread has a session: its first turn ran on the main host, and it is
 * not moved). Nobody else's card — an admin neither (R16).
 */
export function runWaitingCardOnNode(args: {
  readonly directory: UserNodeDirectory;
  readonly queue: Pick<UserTaskQueue, 'entry' | 'runOnNode'>;
  readonly entryId: string;
  readonly by: string;
  readonly nodeRef?: string;
  readonly cardStarted: (sessionKey: string) => boolean;
}): ClaimResult {
  const entry = args.queue.entry(args.entryId);
  if (!entry) return { ok: false, status: 404, reason: '이 대기 항목은 이미 없습니다 — 시작했거나 취소됐습니다.' };
  if (entry.userId !== args.by) {
    return {
      ok: false,
      status: 403,
      reason: '🚫 자기 카드만 내 노드에서 실행할 수 있습니다 — 남의 카드는 노드로 보낼 수 없습니다.',
    };
  }
  if (mainOnlyMessage(entry.message, entry)) {
    return {
      ok: false,
      status: 409,
      reason: '이 카드는 노드에서 돌 수 없습니다 (에픽 자식 · 정해진 폴더 · 장애 대응 · 프로젝트 작업).',
    };
  }
  if (entry.kind !== 'request' || entry.state !== 'waiting') {
    return { ok: false, status: 409, reason: '이 카드는 더 이상 대기 중이 아닙니다 — 이미 시작했습니다.' };
  }
  if (args.cardStarted(entry.sessionKey)) {
    return {
      ok: false,
      status: 409,
      reason: '이 카드는 이미 메인에서 시작했습니다 — 실행 위치는 첫 턴 전에만 고릅니다.',
    };
  }
  // A node named, or (none named) the person's first node that is online now — their only one, if they have one.
  const found = args.nodeRef
    ? findOwnNode(args.directory, args.by, args.nodeRef)
    : firstOwnNode(args.directory, args.by);
  if (!found.ok) return { ok: false, status: 404, reason: found.reason };
  if (!args.directory.isOnline(found.node.id)) {
    return { ok: false, status: 409, reason: `노드 *${found.node.name}*가 오프라인입니다 — 켜진 뒤 다시 해 보세요.` };
  }
  const claimed = args.queue.runOnNode(args.entryId, args.by, found.node.id);
  if (!claimed.ok) {
    return claimed.reason === 'forbidden'
      ? { ok: false, status: 403, reason: '🚫 자기 카드만 내 노드에서 실행할 수 있습니다.' }
      : claimed.reason === 'not-found'
        ? { ok: false, status: 404, reason: '이 대기 항목은 이미 없습니다 — 시작했거나 취소됐습니다.' }
        : { ok: false, status: 409, reason: '이 카드는 더 이상 대기 중이 아닙니다 — 이미 시작했습니다.' };
  }
  return { ok: true, node: found.node };
}

/** `userId`'s default run location: one of their own live nodes (by id or name), or the main host (`null`). */
export function setDefaultRunLocation(
  directory: UserNodeDirectory,
  defaults: RunLocationDefaults,
  userId: string,
  ref: string | null,
  options: { readonly exactId?: boolean } = {},
): { readonly ok: true; readonly node?: UserNode } | { readonly ok: false; readonly reason: string } {
  if (ref === null) {
    defaults.set(userId, undefined);
    return { ok: true };
  }
  const found = findOwnNode(directory, userId, ref, options);
  if (!found.ok) return found;
  if (defaults.set(userId, found.node.id) === false) return { ok: false, reason: NO_SETTINGS_RECORD_TEXT };
  return { ok: true, node: found.node };
}

/** The words when a person with no settings record yet sets a default run location (nothing saved). */
export const NO_SETTINGS_RECORD_TEXT =
  '기본 실행 위치를 저장하지 못했습니다 — 아직 사용자 설정이 없습니다. 먼저 봇에게 말을 걸어 사용을 시작하세요(새 사용자는 관리자 승인이 필요합니다).';

/** The node owner turns their node's sandbox off or on (RN-4c's switch); nobody else — an admin neither. */
export function setNodeSandbox(
  directory: UserNodeDirectory,
  userId: string,
  ref: string | undefined,
  off: boolean,
): { readonly ok: true; readonly node: UserNode } | { readonly ok: false; readonly reason: string } {
  const found = findOwnNode(directory, userId, ref);
  if (!found.ok) return found;
  try {
    return { ok: true, node: directory.setSandbox(found.node.id, userId, off) };
  } catch {
    return { ok: false, reason: '❌ 노드의 샌드박스 설정을 바꾸지 못했습니다. 잠시 뒤 다시 해 보세요.' };
  }
}
