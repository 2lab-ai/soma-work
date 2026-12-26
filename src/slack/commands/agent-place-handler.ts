/**
 * `agent place <node> [owner/repo]` (#1534, RN-5, .prd/42 §7 — V5.4 · V5.5 · D4's cost): an admin places their own card
 * on their own registered node, so its next turn runs there — a card that already ran on the main host too (its
 * conversation starts anew on the node). The user's own placements (#1535, RN-3 — Slack `node`, 내 맥에서 실행, the default
 * run location) choose only before a card's first turn (`src/remote-node-placement.ts`).
 *
 * Only while `remoteNodes.dispatch` is on (off, the words are not a command), only by an admin, only in a thread whose
 * card the admin owns, onto a node the admin owns (never someone else's card onto a personal node — D4's cost), only a
 * card not already on a node and not mid-turn. The placement names its maker (`placedBy`, which the dispatch gate
 * checks), the card's folder under the node's work root (`<workRoot>/<session>`, D6) and, when given, the session's
 * repository (what the node turn's git token is held to). The card starts a new conversation there: the main side's
 * transcript does not travel. Recorded in the audit ledger (`card.place`).
 *
 * The remote-node services are loaded lazily, on the first use, so a host with the switch off never loads them.
 */
import * as path from 'node:path';
import { isAdminUser } from '../../admin-utils';
import { Logger } from '../../logger';
import { projectMembershipOf } from '../../projects/turn';
import { nodeFolderName } from '../../remote-node-placement';
import { isNodeDispatchOn } from '../../remote-nodes-config';
import type { ConversationSession } from '../../types';
import type { CommandContext, CommandHandler, CommandResult } from './types';

const logger = new Logger('AgentPlaceHandler');

const GRAMMAR = /^\/?agent\s+place\s+([A-Za-z0-9_-]{1,64})(?:\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?$/i;

/** The part of the remote-node services this command uses (structural: no static import of the remote code). */
export interface AgentPlaceServices {
  readonly registry: {
    get(
      id: string,
    ):
      | { readonly owner: string; readonly name: string; readonly workRoot: string; readonly revokedAt?: string }
      | undefined;
  };
  audit(record: {
    action: 'card.place';
    actor: string;
    nodeId: string;
    owner: string;
    session: string;
    channel?: string;
    repo?: string;
  }): boolean;
}

/** The thread's card, as the command reads and saves it. */
export interface AgentPlaceSessions {
  get(channel: string, threadTs: string): ConversationSession | undefined;
  keyOf(channel: string, threadTs: string): string;
  save(): void;
}

/** Whether `text` is the `agent place` command right now (dispatch on, these words). */
export function isAgentPlaceCommand(text: string): boolean {
  return isNodeDispatchOn() && GRAMMAR.test((text ?? '').trim());
}

async function sharedServices(): Promise<AgentPlaceServices> {
  const { getRemoteNodeServices } = await import('../../remote-node/services');
  return getRemoteNodeServices();
}

export class AgentPlaceHandler implements CommandHandler {
  private readonly services: () => Promise<AgentPlaceServices>;
  private readonly sessions: AgentPlaceSessions;

  constructor(options: { sessions: AgentPlaceSessions; services?: () => Promise<AgentPlaceServices> }) {
    this.sessions = options.sessions;
    this.services = options.services ?? sharedServices;
  }

  canHandle(text: string): boolean {
    return isAgentPlaceCommand(text);
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const reply = async (text: string) => {
      await ctx.say({ text, thread_ts: ctx.threadTs });
    };
    const match = GRAMMAR.exec((ctx.text ?? '').trim());
    if (!match || !isNodeDispatchOn()) return { handled: false };
    const [, nodeId, repo] = match;
    if (!isAdminUser(ctx.user)) {
      await reply(
        '🚫 `agent place`는 어드민 명령입니다 — 내 카드를 내 노드에서 돌리려면 `node run`(대기 중인 카드)이나 `node default`(새 카드)를 쓰세요.',
      );
      return { handled: true };
    }
    // What the placement depends on, read now and again right before it is written: the services load lazily (an
    // await), and a turn that starts meanwhile would run on this host while the card is placed under it (review round
    // 1 of #1564, fable P3).
    const first = this.placeable(ctx);
    if ('refusal' in first) {
      await reply(first.refusal);
      return { handled: true };
    }
    let services: AgentPlaceServices;
    try {
      services = await this.services();
    } catch (error) {
      logger.error('The remote-node services could not be loaded', { error: (error as Error)?.name });
      await reply('❌ 노드 등록부를 읽지 못했습니다. 잠시 뒤 다시 해 보세요.');
      return { handled: true };
    }
    const node = services.registry.get(nodeId);
    if (!node || node.revokedAt !== undefined) {
      await reply(`노드 \`${nodeId}\`가 등록부에 없습니다.`);
      return { handled: true };
    }
    if (node.owner !== ctx.user) {
      await reply('🚫 자기 노드에만 배치할 수 있습니다 — 남의 개인 노드에 카드를 새로 배치하는 권한은 없습니다.');
      return { handled: true };
    }
    // From here to the write nothing is awaited: the card is the one checked now.
    const card = this.placeable(ctx);
    if ('refusal' in card) {
      await reply(card.refusal);
      return { handled: true };
    }
    const { session } = card;
    const sessionKey = this.sessions.keyOf(ctx.channel, ctx.threadTs);
    const workDir = path.posix.join(node.workRoot, nodeFolderName(sessionKey));
    // The record first: a placement nobody can trace is not made.
    // #1646 (review round 1 of #1648, D1) — the repository the card is bound to is on the record too.
    const record = { action: 'card.place' as const, actor: ctx.user, nodeId, owner: node.owner, session: sessionKey };
    if (!services.audit({ ...record, ...(repo ? { channel: ctx.channel, repo } : {}) })) {
      await reply('❌ 배치 기록을 남기지 못해 배치하지 않았습니다.');
      return { handled: true };
    }
    session.nodePlacement = { nodeId, workDir, ...(repo ? { repo } : {}), placedBy: ctx.user };
    // The main side's conversation does not travel: the card starts a new one on the node.
    session.sessionId = undefined;
    this.sessions.save();
    logger.info('A card was placed on a node', { sessionKey, nodeId, placedBy: ctx.user });
    await reply(
      `✅ 이 카드의 다음 턴부터 노드 *${node.name}*에서 돕니다 (폴더 \`${workDir}\`${repo ? `, 저장소 \`${repo}\`` : ''}). ` +
        '메인의 대화는 이어지지 않고 노드에서 새로 시작합니다.',
    );
    return { handled: true };
  }

  /** This thread's card when `ctx.user` may place it now — there is one, theirs, not placed, idle — else why not. */
  private placeable(ctx: CommandContext): { readonly session: ConversationSession } | { readonly refusal: string } {
    const session = this.sessions.get(ctx.channel, ctx.threadTs);
    if (!session)
      return { refusal: '이 스레드에 아직 카드가 없습니다. 카드를 먼저 시작한 뒤 그 스레드에서 다시 해 보세요.' };
    if (session.ownerId !== ctx.user) {
      return {
        refusal: '🚫 자기 카드만 노드에 배치할 수 있습니다 — 남의 카드를 노드에 새로 배치하는 권한은 없습니다.',
      };
    }
    if (session.nodePlacement !== undefined) {
      return { refusal: '이 카드는 이미 노드에 배치되어 있습니다. 한 번 배치한 카드는 그 노드에 고정됩니다.' };
    }
    if (projectMembershipOf(session.taskId)) {
      return { refusal: '프로젝트 작업은 봇 서버에서만 실행합니다. 노드에 배치할 수 없습니다.' };
    }
    if (session.activityState === 'working') {
      return { refusal: '턴이 도는 중에는 배치할 수 없습니다. 턴이 끝난 뒤 다시 해 보세요.' };
    }
    return { session };
  }
}
