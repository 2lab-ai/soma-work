/**
 * `agent release` (#1546 — the RN-2a follow-ups' "before RN-3" item, carried into #1535): an admin releases this
 * thread's held session. The main side holds a session while its node turn's exit is unconfirmed (RN-1's hold — only the
 * node's `cleared: true` frees it), and a node gone for good, or a turn the node can only report `cleared: false`,
 * never does: the card cannot start another turn. This lets go of it by hand.
 *
 * Only while `remoteNodes.dispatch` is on (off, the words are not a command — no node turn runs, nothing is held by
 * one), only an admin, recorded in the audit ledger (`session.release`, the turns) before anything is released — no
 * record, no release. The node keeps its record and retries its report; a later confirmation of a released turn is a
 * no-op. The node's CLI may still run there: the reply says so.
 *
 * The remote-node services are loaded lazily, on the first use, so a host with the switch off never loads them.
 */
import { isAdminUser } from '../../admin-utils';
import { getClaudeChildProcessRegistry } from '../../agent-runtime/claude-child-process-registry';
import { Logger } from '../../logger';
import { turnsLeftBehind } from '../../remote-node-placement';
import { isNodeDispatchOn } from '../../remote-nodes-config';
import type { CommandContext, CommandHandler, CommandResult } from './types';

const logger = new Logger('AgentReleaseHandler');

const GRAMMAR = /^\/?agent\s+release$/i;

/** The part of the remote-node services this command uses (structural: no static import of the remote code). */
export interface AgentReleaseServices {
  audit(record: { action: 'session.release'; actor: string; session: string; turns: string[] }): boolean;
}

/** The holds this command reads and releases (the Claude child-process registry). */
export interface AgentReleaseRegistry {
  heldTurnsOf(sessionKey: string): string[];
  releaseHeldSession(sessionKey: string): string[];
}

async function sharedServices(): Promise<AgentReleaseServices> {
  const { getRemoteNodeServices } = await import('../../remote-node/services');
  return getRemoteNodeServices();
}

export class AgentReleaseHandler implements CommandHandler {
  private readonly keyOf: (channel: string, threadTs: string) => string;
  private readonly cardOf: (channel: string, threadTs: string) => { readonly nodePlacement?: unknown } | undefined;
  private readonly registry: AgentReleaseRegistry;
  private readonly services: () => Promise<AgentReleaseServices>;

  constructor(options: {
    keyOf: (channel: string, threadTs: string) => string;
    /** The thread's card: which node its turns may have been left on. */
    cardOf: (channel: string, threadTs: string) => { readonly nodePlacement?: unknown } | undefined;
    registry?: AgentReleaseRegistry;
    services?: () => Promise<AgentReleaseServices>;
  }) {
    this.keyOf = options.keyOf;
    this.cardOf = options.cardOf;
    this.registry = options.registry ?? getClaudeChildProcessRegistry();
    this.services = options.services ?? sharedServices;
  }

  canHandle(text: string): boolean {
    return isNodeDispatchOn() && GRAMMAR.test((text ?? '').trim());
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    if (!isNodeDispatchOn() || !GRAMMAR.test((ctx.text ?? '').trim())) return { handled: false };
    const reply = async (text: string) => {
      await ctx.say({ text, thread_ts: ctx.threadTs });
    };
    if (!isAdminUser(ctx.user)) {
      await reply('🚫 붙들린 세션을 푸는 것은 어드민만 할 수 있습니다.');
      return { handled: true };
    }
    const sessionKey = this.keyOf(ctx.channel, ctx.threadTs);
    let services: AgentReleaseServices;
    try {
      services = await this.services();
    } catch (error) {
      logger.error('The remote-node services could not be loaded', { error: (error as Error)?.name });
      await reply('❌ 감사 원장을 열지 못해 풀지 않았습니다. 잠시 뒤 다시 해 보세요.');
      return { handled: true };
    }
    // The turns of this process, and those an earlier one left on the card's node. Nothing is awaited between this look
    // and the release: the record names what is let go.
    const leftBehind = (release = false) =>
      turnsLeftBehind(this.cardOf(ctx.channel, ctx.threadTs), sessionKey, release);
    const turns = [...this.registry.heldTurnsOf(sessionKey), ...leftBehind()];
    if (turns.length === 0) {
      await reply('이 카드에는 노드의 종료 확인을 기다리며 붙들린 세션이 없습니다.');
      return { handled: true };
    }
    // The record first: a release nobody can trace is not made.
    if (!services.audit({ action: 'session.release', actor: ctx.user, session: sessionKey, turns })) {
      await reply('❌ 감사 기록을 남기지 못해 풀지 않았습니다.');
      return { handled: true };
    }
    const released = this.registry.releaseHeldSession(sessionKey).concat(leftBehind(true));
    logger.warn('A held session was released by hand', { sessionKey, turns: released, by: ctx.user });
    await reply(
      `✅ 노드의 종료 확인을 기다리던 이 카드의 세션을 풀었습니다 (턴 ${released.length}개). ` +
        '노드에서 그 CLI가 아직 돌고 있을 수 있습니다 — 노드가 나중에 보내는 종료 확인은 무시됩니다.',
    );
    return { handled: true };
  }
}
