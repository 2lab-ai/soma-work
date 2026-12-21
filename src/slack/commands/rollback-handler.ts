/**
 * `rollback` — roll the model's conversation context back to just before one
 * of the owner's inputs (#743). Files are not touched; only what the model
 * remembers. The next turn resumes there.
 *
 *   rollback            list the inputs you can roll back before (numbered)
 *   rollback <n>        roll back to just before input n
 *   rollback cancel     drop a rollback that has not run yet
 *   rollback redo       take the last rollback back (until the next turn runs)
 *
 * Korean alias: `롤백` (`롤백 3`, `롤백 취소`, `롤백 다시`). The matcher is strict on purpose —
 * "rollback the migration" is an instruction for the model, not this command.
 */

import { NODE_CARD_UNSUPPORTED } from '../../agent-runtime/node-placement';
import { getConversation } from '../../conversation/recorder';
import { cardTranscriptAccess, mirrorUnprovenText, NodeCardMirrorUnprovenError } from '../../remote-node-transcripts';
import {
  activeChainFilter,
  CONTEXT_ROLLBACK_REFUSAL_TEXT,
  cancelContextRollback,
  contextRedoNotice,
  contextRollbackNotice,
  inputAnchorsFromTranscript,
  keptUntilOf,
  readTranscriptText,
  redoContextRollback,
  requestContextRollback,
  rollbackInputLabel,
  rollbackInputPoints,
} from '../../session/context-rollback';
import { requestGoalStallRollback } from '../goal-stall';
import { recordSessionNotice } from '../session-notice';
import type { CommandContext, CommandDependencies, CommandHandler, CommandResult } from './types';

const ROLLBACK_RE = /^\/?(?:rollback|롤백)(?:\s+(\d{1,3}|cancel|취소|goal|redo|다시))?$/i;

/** How many of the latest inputs the list shows. */
export const ROLLBACK_LIST_MAX = 10;

export class RollbackHandler implements CommandHandler {
  constructor(private deps: CommandDependencies) {}

  canHandle(text: string): boolean {
    return ROLLBACK_RE.test(text.trim());
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    try {
      return await this.run(ctx);
    } catch (error) {
      // Review R1 of #1680 (K1) — a node card's copy taken by a turn between its proof and the read: the mirror's reason.
      if (!(error instanceof NodeCardMirrorUnprovenError)) throw error;
      await this.deps.slackApi.postSystemMessage(ctx.channel, `⛔ ${error.message}`, { threadTs: ctx.threadTs });
      return { handled: true };
    }
  }

  private async run(ctx: CommandContext): Promise<CommandResult> {
    const { channel, threadTs, user } = ctx;
    const post = (text: string) => this.deps.slackApi.postSystemMessage(channel, text, { threadTs });
    const session = this.deps.claudeHandler.getSession(channel, threadTs);
    if (!session) {
      await post('💡 이 스레드에는 되돌릴 대화가 없습니다.');
      return { handled: true };
    }
    // RN-8b (#1626) — a node card's transcript is on its node: read only from its proven mirror. With no mirror on this
    // host (a remote-node switch off) rollback is not supported there, as before (#1533 R21).
    const access = await cardTranscriptAccess(session, readTranscriptText);
    if (access.kind === 'unsupported') {
      await post(`💡 ${NODE_CARD_UNSUPPORTED.rollback.text}`);
      return { handled: true };
    }
    /** A copy not proven is never read: what needs the transcript answers with the mirror's reason. */
    const unproven = async (): Promise<boolean> => {
      if (access.kind !== 'unproven') return false;
      await post(`⛔ ${mirrorUnprovenText(access.reason)}`);
      return true;
    };
    const readTranscript = access.kind === 'readable' ? access.read : () => undefined;
    const arg = (ctx.text.trim().match(ROLLBACK_RE)?.[1] ?? '').toLowerCase();

    if (arg === 'cancel' || arg === '취소') {
      if (user !== session.ownerId) {
        await post(`⛔ ${CONTEXT_ROLLBACK_REFUSAL_TEXT['not-owner']}`);
        return { handled: true };
      }
      const had = cancelContextRollback(session);
      if (had) this.deps.claudeHandler.saveSessions();
      await post(had ? '↩️ 예약된 문맥 되돌리기를 취소했습니다.' : '💡 예약된 문맥 되돌리기가 없습니다.');
      return { handled: true };
    }

    if (arg === 'redo' || arg === '다시') {
      const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);
      const redo = redoContextRollback(session, user, {
        requestActive: this.deps.requestCoordinator.isRequestActive(sessionKey),
      });
      if (!redo.ok) {
        await post(`${redo.reason === 'nothing-to-redo' ? '💡' : '⛔'} ${CONTEXT_ROLLBACK_REFUSAL_TEXT[redo.reason]}`);
        return { handled: true };
      }
      this.deps.claudeHandler.saveSessions();
      const notice = contextRedoNotice(redo, '스레드');
      recordSessionNotice(session, notice);
      await post(notice);
      return { handled: true };
    }
    if (arg === 'goal') {
      if (await unproven()) return { handled: true };
      // #745: to where the stalled goal first failed — offered only when the repeated turns did nothing.
      const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);
      const result = requestGoalStallRollback(session, user, {
        requestActive: this.deps.requestCoordinator.isRequestActive(sessionKey),
        readTranscript,
      });
      if (!result) {
        await post(
          '💡 되돌릴 goal 실패 지점이 없습니다 (goal이 같은 이유로 멈췄고, 그 사이 한 일이 없을 때만 있습니다).',
        );
        return { handled: true };
      }
      if (!result.ok) {
        await post(`⛔ ${CONTEXT_ROLLBACK_REFUSAL_TEXT[result.reason]}`);
        return { handled: true };
      }
      this.deps.claudeHandler.saveSessions();
      const notice =
        '⏪ 다음 턴부터 모델 문맥을 goal이 처음 실패한 지점으로 되돌립니다 (그 뒤의 반복된 턴이 문맥에서 빠집니다. 파일 변경은 되돌리지 않습니다). 다음 지시를 보내세요.';
      recordSessionNotice(session, notice);
      await post(notice);
      return { handled: true };
    }

    if (await unproven()) return { handled: true };
    const record = session.conversationId ? await getConversation(session.conversationId) : null;
    // Only the active branch: after a rollback the dropped inputs stay in the record.
    const transcript = session.sessionId ? readTranscript(session.sessionId) : undefined;
    const points = rollbackInputPoints(
      session,
      record,
      activeChainFilter(session, () => transcript),
      inputAnchorsFromTranscript(session, record, transcript),
    ).slice(-ROLLBACK_LIST_MAX);

    if (!arg) {
      if (points.length === 0) {
        await post(
          '💡 되돌릴 수 있는 입력이 없습니다. (첫 입력 이전으로 가려면 `new`, 문맥 압축 이전 지점은 되돌릴 수 없습니다.)',
        );
        return { handled: true };
      }
      const lines = points.map((p, i) => `${i + 1}. ${rollbackInputLabel(p.text)}`);
      const pending = session.pendingRewind ? `\n⏳ 예약됨: ${session.pendingRewind.label}` : '';
      await post(
        `⏪ *문맥 되돌리기* — 번호의 입력 *직전*으로 모델의 대화 문맥을 되돌립니다 (파일은 그대로).\n${lines.join('\n')}\n\n\`rollback <번호>\` 로 실행, \`rollback cancel\` 로 취소.${pending}`,
      );
      return { handled: true };
    }

    const n = Number(arg);
    const point = points[n - 1];
    if (!point) {
      await post(`💡 ${n}번 입력이 없습니다. \`rollback\` 으로 목록을 확인하세요.`);
      return { handled: true };
    }
    const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);
    const label = `입력 직전: ${rollbackInputLabel(point.text)}`;
    // Inputs that started from the same point (the first stopped before any reply) leave together: the rollback
    // keeps up to just before the earliest of them (as the dashboard's points do).
    const earliest = Math.min(...points.filter((p) => p.anchor === point.anchor).map((p) => p.timestamp));
    const target = {
      anchor: point.anchor,
      label,
      source: 'input' as const,
      keptUntil: keptUntilOf('input', earliest),
    };
    const result = requestContextRollback(session, target, user, {
      requestActive: this.deps.requestCoordinator.isRequestActive(sessionKey),
      readTranscript,
    });
    if (!result.ok) {
      await post(`⛔ ${CONTEXT_ROLLBACK_REFUSAL_TEXT[result.reason]}`);
      return { handled: true };
    }
    this.deps.claudeHandler.saveSessions();
    const dropped = points.length - (n - 1);
    const notice = `${contextRollbackNotice(result.rewind, '스레드', point.text)}\n(이후 입력 ${dropped}개와 그 작업이 문맥에서 빠집니다.)`;
    recordSessionNotice(session, notice);
    await post(notice);
    return { handled: true };
  }
}
