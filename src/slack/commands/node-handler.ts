/**
 * Slack `node` (#1535, RN-3, .prd/42 §7): the person's own nodes and where their cards run. Only on a host with both
 * remote-node switches on (`remoteNodes.registration` and `remoteNodes.dispatch`, and the node directory installed at
 * boot — `userNodeDirectory()`); with either off the words are not a command.
 *
 *   node | node list | node status    my nodes (online or not, sandbox), my default run location, this thread's card
 *   node run [<node>]                 this thread's waiting card leaves my queue and starts on my node (V3.1)
 *   node default <node> | main        new cards start on my node from their first turn, or on the main host (V3.2)
 *   node sandbox on | off [<node>]    my node's sandbox switch — the owner only (RN-4c's store and path, D3)
 *   node root [list]                  RN-9 (#1540, D6-a): my nodes' allowed roots (and which agents need an update)
 *   node root add | remove <path> [<node>]
 *                                     my node's allowed roots — the owner only; an added one is checked on the node's
 *                                     facts and kept as its real path (`userNodes.checkouts`)
 *   node folder [<path> [<node>] | reset]
 *                                     RN-9 (D6-b): this thread's card works in an existing checkout under an allowed root
 *                                     of its node, from its first node turn — chosen before that turn only (a placed card
 *                                     not yet pinned, or, no card yet, the new card this thread will start on that node);
 *                                     one live card per checkout. `reset`: back to the card's folder. No path: show it.
 *
 * Own card, own node only: nobody — an admin neither — sends someone else's card to a node, or any card to someone
 * else's personal node (D4's cost, R16). A card's run location is chosen before its first turn: a card that already
 * started stays where it is (an admin's `agent place` is RN-5's, unchanged).
 */
import { Logger } from '../../logger';
import {
  type CheckoutCard,
  checkoutHolder,
  checkoutTakenText,
  clearPendingCheckout,
  findOwnNode,
  hasRunOnNode,
  isPinnedPlacement,
  type NodeCheckouts,
  PENDING_CHECKOUT_TTL_MS,
  pendingCheckoutHolder,
  pendingCheckoutOf,
  type RunLocationDefaults,
  runWaitingCardOnNode,
  setCardCheckout,
  setDefaultRunLocation,
  setNodeSandbox,
  setPendingCheckout,
  type UserNode,
  type UserNodeDirectory,
  userNodeDirectory,
} from '../../remote-node-placement';
import type { ConversationSession } from '../../types';
import type { UserTaskQueue } from '../../user-task-queue/user-task-queue';
import type { CommandContext, CommandHandler, CommandResult } from './types';

const logger = new Logger('NodeHandler');

const NODE_REF = '[A-Za-z0-9_.-]{1,64}';
const GRAMMAR = new RegExp(
  `^/?node(?:\\s+(?:(list|status)|(run)(?:\\s+(${NODE_REF}))?|(default)\\s+(${NODE_REF})|(sandbox)\\s+(on|off)(?:\\s+(${NODE_REF}))?))?$`,
  'i',
);

/** RN-9 — a node path as typed: quoted ("…" or `…`, may hold spaces) or bare (`/` first, no space). */
const PATH = '(?:"([^"\\n]+)"|`([^`\\n]+)`|(/\\S*))';
/** RN-9 — `node root [list]` · `node root add|remove <path> [<node>]`. */
const ROOT_GRAMMAR = new RegExp(
  `^/?node\\s+root(?:\\s+(list)|\\s+(add|remove)\\s+${PATH}(?:\\s+(${NODE_REF}))?)?$`,
  'i',
);
/** RN-9 — `node folder` · `node folder reset` · `node folder <path> [<node>]`. */
const FOLDER_GRAMMAR = new RegExp(`^/?node\\s+folder(?:\\s+(reset)|\\s+${PATH}(?:\\s+(${NODE_REF}))?)?$`, 'i');

/** Whether `text` is the `node` command right now (both switches on, these words). */
export function isNodeCommand(text: string): boolean {
  const words = (text ?? '').trim();
  return (
    userNodeDirectory() !== undefined && (GRAMMAR.test(words) || ROOT_GRAMMAR.test(words) || FOLDER_GRAMMAR.test(words))
  );
}

/** RN-9 — the path a match carries (Slack's `&amp;` · `&lt;` · `&gt;` undone), trailing slashes dropped. */
function pathOf(quoted: string | undefined, ticked: string | undefined, bare: string | undefined): string {
  const raw = (quoted ?? ticked ?? bare ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
}

/** RN-9 — the words when this host has no checkout port. */
const NO_CHECKOUTS_TEXT = '이 호스트에서는 허용 루트 · 체크아웃 고르기를 쓸 수 없습니다.';
/** RN-9 — the words when the node's agent is older than the checkouts. */
const UPDATE_AGENT_TEXT =
  '이 노드의 에이전트는 체크아웃 고르기보다 오래됐습니다 — 그 맥에서 설치 줄(`agent install`)을 다시 실행해 에이전트를 업데이트하세요';
const OFFLINE_TEXT = '노드가 오프라인입니다 — 켜진 뒤 다시 해 보세요';
/** RN-9 (review K11) — the words when the sessions cannot be saved (the choice is taken back, not made). */
const SAVE_FAILED_TEXT = '❌ 카드를 저장하지 못해 체크아웃을 바꾸지 않았습니다 — 잠시 뒤 다시 해 보세요.';
/** RN-9 (review P3-3) — the words when a choice cannot be put on the audit ledger (and so is not made). */
const AUDIT_REFUSED_TEXT = '❌ 감사 기록을 남기지 못해 체크아웃을 바꾸지 않았습니다 — 잠시 뒤 다시 해 보세요.';

/** The thread's card, as the command reads it. */
export interface NodeCommandSessions {
  get(channel: string, threadTs: string): ConversationSession | undefined;
  keyOf(channel: string, threadTs: string): string;
  /** RN-9 — persist the sessions (a card's chosen checkout); throws when they could not be written (review K11). */
  save?(): void;
  /** RN-9 — the host's live cards (one live card per checkout of a node). */
  all?(): Iterable<readonly [string, CheckoutCard]>;
}

export interface NodeHandlerDeps {
  readonly sessions: NodeCommandSessions;
  /** The per-user task queue (absent when it did not start). */
  readonly queue: () => Pick<UserTaskQueue, 'entry' | 'runOnNode' | 'waitingEntryFor'> | undefined;
  /** Where the default run locations are kept (the user settings store). */
  readonly defaults: RunLocationDefaults;
}

const MAIN_WORDS = new Set(['main', '메인', 'off', 'none']);

function nodeLine(directory: UserNodeDirectory, node: UserNode, defaultId: string | undefined): string {
  const online = directory.isOnline(node.id) ? '🟢 온라인' : '⚪ 오프라인';
  const sandbox = node.sandboxOff ? '샌드박스 꺼짐' : '샌드박스 켬';
  const star = node.id === defaultId ? ' · 기본 실행 위치' : '';
  return `• *${node.name}* (\`${node.id}\`) — ${online} · ${sandbox}${star}`;
}

export class NodeHandler implements CommandHandler {
  constructor(private readonly deps: NodeHandlerDeps) {}

  canHandle(text: string): boolean {
    return isNodeCommand(text);
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const directory = userNodeDirectory();
    const words = (ctx.text ?? '').trim();
    const reply = async (text: string) => {
      await ctx.say({ text, thread_ts: ctx.threadTs });
    };
    // RN-9 (#1540) — the allowed roots and a card's checkout.
    const root = directory ? ROOT_GRAMMAR.exec(words) : null;
    const folder = directory ? FOLDER_GRAMMAR.exec(words) : null;
    if (directory && (root || folder)) {
      try {
        if (root) await reply(await this.roots(directory, ctx, root));
        else if (folder) await reply(await this.folder(directory, ctx, folder));
      } catch (error) {
        logger.error('The node command failed', { error: (error as Error)?.name });
        await reply('❌ 노드 명령을 처리하지 못했습니다. 잠시 뒤 다시 해 보세요.');
      }
      return { handled: true };
    }
    const match = GRAMMAR.exec(words);
    if (!directory || !match) return { handled: false };
    const [, , run, runRef, def, defRef, sandbox, sandboxState, sandboxRef] = match;
    try {
      if (run) await reply(this.runHere(directory, ctx, runRef));
      else if (def) await reply(this.setDefault(directory, ctx.user, defRef));
      else if (sandbox)
        await reply(this.switchSandbox(directory, ctx.user, sandboxState.toLowerCase() === 'off', sandboxRef));
      else await reply(this.list(directory, ctx));
    } catch (error) {
      logger.error('The node command failed', { error: (error as Error)?.name });
      await reply('❌ 노드 명령을 처리하지 못했습니다. 잠시 뒤 다시 해 보세요.');
    }
    return { handled: true };
  }

  private list(directory: UserNodeDirectory, ctx: CommandContext): string {
    let mine: UserNode[];
    try {
      mine = directory.ownedBy(ctx.user).filter((n) => n.owner === ctx.user && n.revokedAt === undefined);
    } catch {
      return '❌ 노드 등록부를 읽지 못했습니다. 잠시 뒤 다시 해 보세요.';
    }
    const defaultId = this.deps.defaults.get(ctx.user);
    const defaultNode = mine.find((n) => n.id === defaultId);
    const lines = ['*내 노드*'];
    if (mine.length === 0) lines.push('등록한 노드가 없습니다 — `agent install`로 내 맥을 노드로 등록하세요.');
    else for (const node of mine) lines.push(nodeLine(directory, node, defaultId));
    lines.push(
      `기본 실행 위치: ${defaultNode ? `노드 *${defaultNode.name}* — 새 카드가 첫 턴부터 그 노드에서 돕니다` : '메인'}`,
    );
    lines.push(`이 스레드: ${this.here(directory, ctx)}`);
    lines.push(
      '_`node run [노드]` 대기 중인 이 카드를 내 노드에서 · `node default <노드>|main` · `node sandbox on|off [노드]` · `node root add|remove <경로> [노드]` 허용 루트 · `node folder <경로>|reset` 이 카드의 체크아웃_',
    );
    return lines.join('\n');
  }

  // ── RN-9 (#1540, D6): allowed roots and a card's checkout ─────────────────────────────────────────────────────────

  /** Review K11 — the sessions written (a throwing save): false when they could not be. */
  private saved(): boolean {
    try {
      this.deps.sessions.save?.();
      return true;
    } catch (error) {
      logger.error('The sessions could not be saved after a checkout change', { error: (error as Error)?.name });
      return false;
    }
  }

  private async roots(directory: UserNodeDirectory, ctx: CommandContext, match: RegExpExecArray): Promise<string> {
    const port = directory.checkouts;
    if (!port) return NO_CHECKOUTS_TEXT;
    const [, , verb, quoted, ticked, bare, ref] = match;
    if (!verb) return this.listRoots(directory, port, ctx.user);
    const found = findOwnNode(directory, ctx.user, ref);
    if (!found.ok) {
      return found.reason.startsWith('내 노드 중에')
        ? `🚫 ${found.reason} 남의 노드의 허용 루트는 바꿀 수 없습니다.`
        : found.reason;
    }
    const path = pathOf(quoted, ticked, bare);
    if (verb.toLowerCase() === 'add') {
      const added = await port.addRoot(found.node.id, ctx.user, path);
      if (!added.ok) return `❌ ${added.reason}`;
      logger.info('An allowed root was added', { nodeId: found.node.id, by: ctx.user });
      return `✅ 노드 *${found.node.name}*에 허용 루트 \`${added.root}\`를 더했습니다 — 그 아래의 git 체크아웃을 카드마다 고를 수 있습니다 (그 카드 스레드에서 \`node folder <경로>\`, 첫 노드 턴 전에만).`;
    }
    const removed = port.removeRoot(found.node.id, ctx.user, path);
    if (!removed.ok) return `❌ ${removed.reason}`;
    logger.info('An allowed root was removed', { nodeId: found.node.id, by: ctx.user });
    return `✅ 노드 *${found.node.name}*에서 허용 루트 \`${path}\`를 뺐습니다 — 그 아래 체크아웃을 고른 카드는 다시 허용할 때까지 돌지 않습니다.`;
  }

  private listRoots(directory: UserNodeDirectory, port: NodeCheckouts, user: string): string {
    let mine: UserNode[];
    try {
      mine = directory.ownedBy(user).filter((n) => n.owner === user && n.revokedAt === undefined);
    } catch {
      return '❌ 노드 등록부를 읽지 못했습니다. 잠시 뒤 다시 해 보세요.';
    }
    if (mine.length === 0) return '등록한 노드가 없습니다 — `agent install`로 내 맥을 노드로 등록하세요.';
    const lines = ['*내 노드의 허용 루트* — 그 아래의 git 체크아웃을 카드 폴더로 고를 수 있습니다'];
    for (const node of mine) {
      const roots = node.allowedRoots ?? [];
      const state = !directory.isOnline(node.id)
        ? ' · ⚪ 오프라인'
        : port.works(node.id)
          ? ''
          : ' · ⚠️ 에이전트 업데이트 필요 — 그 맥에서 설치 줄(`agent install`)을 다시 실행하세요';
      lines.push(
        `• *${node.name}* (\`${node.id}\`)${state} — ${roots.length > 0 ? roots.map((r) => `\`${r}\``).join(', ') : '허용 루트 없음 (작업 루트는 허용 루트가 아닙니다)'}`,
      );
    }
    lines.push('_`node root add <경로> [노드]` · `node root remove <경로> [노드]` — 노드 주인만_');
    return lines.join('\n');
  }

  private async folder(directory: UserNodeDirectory, ctx: CommandContext, match: RegExpExecArray): Promise<string> {
    const port = directory.checkouts;
    if (!port) return NO_CHECKOUTS_TEXT;
    const [, reset, quoted, ticked, bare, ref] = match;
    const key = this.deps.sessions.keyOf(ctx.channel, ctx.threadTs);
    const session = this.deps.sessions.get(ctx.channel, ctx.threadTs);
    if (reset) return this.resetFolder(directory, port, ctx, key);
    if (quoted === undefined && ticked === undefined && bare === undefined) {
      return this.showFolder(directory, session, key, ctx.user);
    }
    const path = pathOf(quoted, ticked, bare);
    return session
      ? this.chooseForCard(directory, port, ctx, key, path, ref)
      : this.chooseForNewCard(directory, port, ctx, key, path, ref);
  }

  /** This thread's card when `ctx.user` may choose its checkout now — theirs, on their node, before its first node turn. */
  private choosable(
    directory: UserNodeDirectory,
    ctx: CommandContext,
  ):
    | {
        readonly session: ConversationSession;
        readonly node: UserNode;
        readonly placement: NonNullable<ConversationSession['nodePlacement']>;
      }
    | { readonly refusal: string } {
    const session = this.deps.sessions.get(ctx.channel, ctx.threadTs);
    if (!session) return { refusal: '이 스레드의 카드가 없습니다.' };
    if (session.ownerId !== ctx.user) {
      return { refusal: '🚫 자기 카드의 폴더만 고를 수 있습니다 — 관리자도 남의 카드의 폴더는 고르지 못합니다.' };
    }
    const placement = session.nodePlacement;
    if (!placement) {
      return {
        refusal:
          '이 카드는 메인 카드입니다 — 노드 카드만 체크아웃을 고릅니다 (`node default <노드>`로 새 카드를 노드에서 시작하세요).',
      };
    }
    if (hasRunOnNode(session)) {
      return {
        refusal: '이 카드는 이미 노드에서 돌았습니다 — 폴더는 첫 노드 턴 전에만 고릅니다 (그 폴더에 대화가 있습니다).',
      };
    }
    if (session.activityState === 'working') {
      return { refusal: '턴이 도는 중에는 폴더를 바꿀 수 없습니다 — 턴이 끝난 뒤 다시 해 보세요.' };
    }
    let node: UserNode | undefined;
    try {
      node = directory.get(placement.nodeId);
    } catch {
      return { refusal: '❌ 노드 등록부를 읽지 못했습니다. 잠시 뒤 다시 해 보세요.' };
    }
    if (!node || node.revokedAt !== undefined) return { refusal: `노드 \`${placement.nodeId}\`가 등록부에 없습니다.` };
    if (node.owner !== ctx.user) return { refusal: '🚫 자기 노드의 체크아웃만 고를 수 있습니다.' };
    return { session, node, placement };
  }

  /** Why `node` cannot be asked about a checkout now (offline, an old agent), or undefined. */
  private unasked(directory: UserNodeDirectory, port: NodeCheckouts, node: UserNode): string | undefined {
    let online = false;
    try {
      online = directory.isOnline(node.id);
    } catch {
      online = false;
    }
    if (!online) return OFFLINE_TEXT;
    if (!port.works(node.id)) return UPDATE_AGENT_TEXT;
    return undefined;
  }

  /** Who else holds `path` on `nodeId`: a live card, or a thread's new card — the words, or undefined. */
  private taken(nodeId: string, path: string, self: unknown, key: string): string | undefined {
    const holder = checkoutHolder(this.deps.sessions.all?.() ?? [], nodeId, path, self);
    if (holder) return checkoutTakenText(path, holder);
    const pending = pendingCheckoutHolder(nodeId, path, key);
    if (pending) {
      return `🚫 체크아웃 \`${path}\`은 다른 스레드(\`${pending}\`)의 새 카드가 이미 골랐습니다 — 한 체크아웃에는 한 번에 한 카드만 돕니다`;
    }
    return undefined;
  }

  private async chooseForCard(
    directory: UserNodeDirectory,
    port: NodeCheckouts,
    ctx: CommandContext,
    key: string,
    path: string,
    ref: string | undefined,
  ): Promise<string> {
    const first = this.choosable(directory, ctx);
    if ('refusal' in first) return first.refusal;
    const { node } = first;
    if (ref && ref !== node.id && ref.toLowerCase() !== node.name.toLowerCase()) {
      return `이 카드는 노드 *${node.name}*에 배치되어 있습니다 — 그 노드의 체크아웃만 고릅니다.`;
    }
    const unasked = this.unasked(directory, port, node);
    if (unasked) return unasked;
    const verdict = await port.check(node.id, path);
    if (!verdict.ok) return `❌ ${verdict.reason}`;
    // Read again after the wait: the card must still be the one checked, on the same node, before its first node turn.
    const again = this.choosable(directory, ctx);
    if ('refusal' in again) return again.refusal;
    if (again.session !== first.session || again.placement.nodeId !== node.id) {
      return '카드가 그사이 바뀌었습니다 — 다시 해 보세요.';
    }
    const taken = this.taken(node.id, verdict.checkout.path, again.session, key);
    if (taken) return taken;
    // Review P3-3 — the record first: a choice nobody can trace is not made.
    if (port.record?.({ actor: ctx.user, nodeId: node.id, session: key, path: verdict.checkout.path }) === false) {
      return AUDIT_REFUSED_TEXT;
    }
    const before = again.placement.checkout;
    setCardCheckout(again.session, verdict.checkout);
    // Review K11 — on disk before the reply says so; a save that fails takes the choice back.
    if (!this.saved()) {
      setCardCheckout(again.session, before);
      return SAVE_FAILED_TEXT;
    }
    logger.info('A node card’s checkout was chosen', { sessionKey: key, nodeId: node.id, by: ctx.user });
    return `✅ 이 카드는 첫 노드 턴부터 노드 *${node.name}*의 체크아웃 \`${verdict.checkout.path}\`에서 돕니다 (허용 루트 \`${verdict.checkout.root}\`). 업로드는 카드 폴더 \`${again.placement.workDir}/uploads\`에 둡니다. 노드가 턴마다 다시 확인합니다.`;
  }

  private async chooseForNewCard(
    directory: UserNodeDirectory,
    port: NodeCheckouts,
    ctx: CommandContext,
    key: string,
    path: string,
    ref: string | undefined,
  ): Promise<string> {
    const waiting = this.deps.queue()?.waitingEntryFor(key);
    if (waiting && waiting.userId !== ctx.user) {
      return '🚫 이 스레드의 대기 중인 카드는 다른 사람의 것입니다 — 자기 카드의 폴더만 고를 수 있습니다.';
    }
    // Review K9 — a choice kept for this thread is its chooser's: nobody else's replaces it.
    const held = pendingCheckoutOf(key);
    if (held && held.by !== ctx.user) {
      return `🚫 이 스레드의 새 카드를 위한 체크아웃은 <@${held.by}>님이 이미 골랐습니다 — 고른 사람만 바꾸거나 취소합니다.`;
    }
    // The node: the one named, else my default run location (when it is one of my nodes), else my only node.
    let target = ref;
    if (target === undefined) {
      let preferred: string | undefined;
      try {
        preferred = this.deps.defaults.get(ctx.user);
      } catch {
        preferred = undefined;
      }
      if (preferred) target = preferred;
    }
    const found = findOwnNode(directory, ctx.user, target);
    if (!found.ok) {
      return found.reason.startsWith('내 노드 중에')
        ? `🚫 ${found.reason} 남의 노드의 체크아웃은 고를 수 없습니다.`
        : found.reason;
    }
    const { node } = found;
    const unasked = this.unasked(directory, port, node);
    if (unasked) return unasked;
    const verdict = await port.check(node.id, path);
    if (!verdict.ok) return `❌ ${verdict.reason}`;
    if (this.deps.sessions.get(ctx.channel, ctx.threadTs)) {
      return '이 스레드의 카드가 그사이 시작했습니다 — 카드가 노드에 배치됐고 첫 노드 턴 전이면 `node folder <경로>`를 다시 보내세요.';
    }
    // Review K10' — the line may have moved while the node was asked: the entry this choice was for, read again. Gone (or
    // another in its place) — it was cancelled: nothing is kept for it.
    const now = this.deps.queue()?.waitingEntryFor(key);
    if (waiting && now?.id !== waiting.id) {
      return '이 스레드의 대기 중인 카드가 그사이 취소됐습니다 — 체크아웃을 고르지 않았습니다. 새 카드를 위해 고르려면 `node folder <경로>`를 다시 보내세요.';
    }
    if (!waiting && now && now.userId !== ctx.user) {
      return '🚫 이 스레드의 대기 중인 카드는 다른 사람의 것입니다 — 자기 카드의 폴더만 고를 수 있습니다.';
    }
    const taken = this.taken(node.id, verdict.checkout.path, undefined, key);
    if (taken) return taken;
    if (port.record?.({ actor: ctx.user, nodeId: node.id, session: key, path: verdict.checkout.path }) === false) {
      return AUDIT_REFUSED_TEXT;
    }
    const again = pendingCheckoutOf(key);
    if (again && again.by !== ctx.user) {
      return `🚫 이 스레드의 새 카드를 위한 체크아웃은 <@${again.by}>님이 이미 골랐습니다 — 고른 사람만 바꾸거나 취소합니다.`;
    }
    const kept = setPendingCheckout(key, {
      nodeId: node.id,
      by: ctx.user,
      checkout: verdict.checkout,
      at: Date.now(),
      // Review K10 — tied to the thread's waiting entry, if its card waits in the line now (as read after the check).
      ...(now ? { entryId: now.id } : {}),
    });
    if (!kept) return '❌ 지금은 체크아웃을 미리 고를 수 없습니다 — 잠시 뒤 다시 해 보세요.';
    const hours = Math.round(PENDING_CHECKOUT_TTL_MS / 3_600_000);
    return `✅ 이 스레드에서 시작하는 내 새 카드가 노드 *${node.name}*에서 돌면 첫 턴부터 체크아웃 \`${verdict.checkout.path}\`에서 돕니다 — 기본 실행 위치가 그 노드이거나(\`node default ${node.name}\`) 대기 중인 이 카드를 \`node run ${node.name}\`로 보낼 때. 다른 곳에서 시작하면 이 선택은 쓰지 않습니다 (${hours}시간 유지, \`node folder reset\`으로 취소).`;
  }

  private showFolder(
    directory: UserNodeDirectory,
    session: ConversationSession | undefined,
    key: string,
    user: string,
  ): string {
    // Review fable 5 — a card's folder is its owner's to see (a path on their machine).
    if (session && session.ownerId !== user) return '🚫 이 카드의 폴더는 카드 주인만 봅니다.';
    const placement = session?.nodePlacement;
    if (placement) {
      let name = placement.nodeId;
      try {
        name = directory.get(placement.nodeId)?.name ?? name;
      } catch {
        // The id then.
      }
      return placement.checkout
        ? `이 카드는 노드 *${name}*의 체크아웃 \`${placement.checkout.path}\`에서 돕니다 (허용 루트 \`${placement.checkout.root}\`).`
        : `이 카드는 노드 *${name}*의 카드 폴더 \`${placement.workDir}\`에서 돕니다${hasRunOnNode(session) ? '' : ' — 첫 노드 턴 전이면 `node folder <경로>`로 허용 루트 안의 체크아웃을 고를 수 있습니다'}.`;
    }
    if (session) return '이 카드는 메인 카드입니다 — 노드 카드만 체크아웃을 고릅니다.';
    const pending = pendingCheckoutOf(key);
    if (pending && pending.by !== user) return '🚫 이 스레드에서 고른 체크아웃은 고른 사람만 봅니다.';
    if (pending) {
      let name = pending.nodeId;
      try {
        name = directory.get(pending.nodeId)?.name ?? name;
      } catch {
        // The id then.
      }
      return `이 스레드의 새 카드는 노드 *${name}*에서 시작하면 체크아웃 \`${pending.checkout.path}\`에서 돕니다 (\`node folder reset\`으로 취소).`;
    }
    return '이 스레드에 아직 카드가 없습니다 — `node folder <경로>`로 새 카드의 체크아웃을 미리 고를 수 있습니다.';
  }

  private resetFolder(directory: UserNodeDirectory, port: NodeCheckouts, ctx: CommandContext, key: string): string {
    const session = this.deps.sessions.get(ctx.channel, ctx.threadTs);
    // A choice kept for this thread's new card: its chooser takes it back — also when the card exists by now (review
    // P2-2: it started on main, and the choice would hold the checkout until it expired).
    const pending = pendingCheckoutOf(key);
    if (pending && (pending.by === ctx.user || !session)) {
      if (pending.by !== ctx.user) return '🚫 다른 사람이 고른 체크아웃은 되돌릴 수 없습니다.';
      if (port.record?.({ actor: ctx.user, nodeId: pending.nodeId, session: key }) === false) return AUDIT_REFUSED_TEXT;
      clearPendingCheckout(key);
      return '✅ 이 스레드의 새 카드를 위해 고른 체크아웃을 취소했습니다 — 카드 폴더에서 돕니다.';
    }
    if (!session) return '되돌릴 체크아웃이 없습니다.';
    const card = this.choosable(directory, ctx);
    if ('refusal' in card) return card.refusal;
    if (!card.placement.checkout) return '이 카드는 이미 카드 폴더에서 돕니다.';
    if (port.record?.({ actor: ctx.user, nodeId: card.node.id, session: key }) === false) return AUDIT_REFUSED_TEXT;
    const before = card.placement.checkout;
    setCardCheckout(card.session, undefined);
    if (!this.saved()) {
      setCardCheckout(card.session, before);
      return SAVE_FAILED_TEXT;
    }
    return `✅ 이 카드는 첫 노드 턴부터 카드 폴더 \`${card.placement.workDir}\`에서 돕니다.`;
  }

  /** Where this thread's card runs, in a line. */
  private here(directory: UserNodeDirectory, ctx: CommandContext): string {
    const session = this.deps.sessions.get(ctx.channel, ctx.threadTs);
    const placement = session?.nodePlacement;
    if (placement) {
      let name = placement.nodeId;
      try {
        name = directory.get(placement.nodeId)?.name ?? name;
      } catch {
        // The id then.
      }
      return isPinnedPlacement(placement)
        ? `노드 *${name}*에 고정된 카드 (메인에서 다시 띄우지 않습니다)`
        : `노드 *${name}*에 배치된 카드 (첫 노드 턴 전)`;
    }
    if (session) return '메인에서 시작한 카드';
    const waiting = this.deps.queue()?.waitingEntryFor(this.deps.sessions.keyOf(ctx.channel, ctx.threadTs));
    if (waiting) return '대기 중인 카드 — `node run`으로 내 노드에서 바로 시작할 수 있습니다';
    return '아직 카드가 없습니다';
  }

  private runHere(directory: UserNodeDirectory, ctx: CommandContext, ref: string | undefined): string {
    const queue = this.deps.queue();
    const sessionKey = this.deps.sessions.keyOf(ctx.channel, ctx.threadTs);
    const entry = queue?.waitingEntryFor(sessionKey);
    if (!queue || !entry) {
      return this.deps.sessions.get(ctx.channel, ctx.threadTs)
        ? '이 카드는 이미 시작했습니다 — 실행 위치는 첫 턴 전에만 고릅니다 (대기 중인 카드나 새 카드).'
        : '이 스레드에 대기 중인 카드가 없습니다 — 새 카드를 노드에서 시작하려면 `node default <노드>`로 기본 실행 위치를 정하세요.';
    }
    const result = runWaitingCardOnNode({
      directory,
      queue,
      entryId: entry.id,
      by: ctx.user,
      ...(ref ? { nodeRef: ref } : {}),
      // The thread has a session: its first turn ran on the main host — the card is not moved.
      cardStarted: () => this.deps.sessions.get(ctx.channel, ctx.threadTs) !== undefined,
    });
    if (!result.ok) return result.reason;
    logger.info('A waiting card was sent to its owner’s node', { sessionKey, nodeId: result.node.id, by: ctx.user });
    return `✅ 대기 중이던 이 카드를 노드 *${result.node.name}*에서 시작합니다 — 대기열에서 빠졌고, 노드 카드는 작업 한도에 들지 않습니다.`;
  }

  private setDefault(directory: UserNodeDirectory, user: string, ref: string): string {
    const toMain = MAIN_WORDS.has(ref.toLowerCase());
    const result = setDefaultRunLocation(directory, this.deps.defaults, user, toMain ? null : ref);
    if (!result.ok) return result.reason;
    return result.node
      ? `✅ 기본 실행 위치를 노드 *${result.node.name}*로 정했습니다 — 새 카드가 첫 턴부터 그 노드에서 돕니다 (노드가 오프라인이면 메인에서).`
      : '✅ 기본 실행 위치를 메인으로 되돌렸습니다.';
  }

  private switchSandbox(directory: UserNodeDirectory, user: string, off: boolean, ref: string | undefined): string {
    const found = findOwnNode(directory, user, ref);
    if (!found.ok)
      return found.reason.startsWith('내 노드 중에')
        ? `🚫 ${found.reason} 남의 노드의 샌드박스는 바꿀 수 없습니다.`
        : found.reason;
    const result = setNodeSandbox(directory, user, found.node.id, off);
    if (!result.ok) return result.reason;
    return off
      ? `✅ 노드 *${result.node.name}*의 샌드박스를 껐습니다 — 내가 말한 턴에만 적용되고, 관리자가 시킨 턴은 기본 샌드박스로 돕니다. 메인의 쓰기 경계 · 비밀 경로 검사는 그대로입니다.`
      : `✅ 노드 *${result.node.name}*의 샌드박스를 다시 켰습니다.`;
  }
}
