/**
 * Slack `node` (#1535, RN-3, .prd/42 §7): the person's own nodes and where their cards run. Only on a host with both
 * remote-node switches on (`remoteNodes.registration` and `remoteNodes.dispatch`, and the node directory installed at
 * boot — `userNodeDirectory()`); with either off the words are not a command.
 *
 *   node | node list | node status    my nodes (online or not, sandbox), my default run location, this thread's card
 *   node run [<node>]                 this thread's waiting card leaves my queue and starts on my node (V3.1)
 *   node default <node> | main        new cards start on my node from their first turn, or on the main host (V3.2)
 *   node sandbox on | off [<node>]    my node's sandbox switch — the owner only (RN-4c's store and path, D3)
 *
 * Own card, own node only: nobody — an admin neither — sends someone else's card to a node, or any card to someone
 * else's personal node (D4's cost, R16). A card's run location is chosen before its first turn: a card that already
 * started stays where it is (an admin's `agent place` is RN-5's, unchanged).
 */
import { Logger } from '../../logger';
import {
  findOwnNode,
  isPinnedPlacement,
  type RunLocationDefaults,
  runWaitingCardOnNode,
  setDefaultRunLocation,
  setNodeSandbox,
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

/** Whether `text` is the `node` command right now (both switches on, these words). */
export function isNodeCommand(text: string): boolean {
  return userNodeDirectory() !== undefined && GRAMMAR.test((text ?? '').trim());
}

/** The thread's card, as the command reads it. */
export interface NodeCommandSessions {
  get(channel: string, threadTs: string): ConversationSession | undefined;
  keyOf(channel: string, threadTs: string): string;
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
    const match = GRAMMAR.exec((ctx.text ?? '').trim());
    if (!directory || !match) return { handled: false };
    const reply = async (text: string) => {
      await ctx.say({ text, thread_ts: ctx.threadTs });
    };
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
      '_`node run [노드]` 대기 중인 이 카드를 내 노드에서 · `node default <노드>|main` · `node sandbox on|off [노드]`_',
    );
    return lines.join('\n');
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
