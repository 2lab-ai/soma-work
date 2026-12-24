/**
 * TurnRunner — Slack-facing 턴 라이프사이클 관리자 (Issue #84)
 *
 * AgentSession이 Slack을 모르게 분리하는 레이어.
 * begin/finish/fail 3개 메서드로 ThreadSurface 상태를 제어한다.
 *
 * 설계 원칙:
 * 1. fire-and-forget — ThreadSurface 에러가 턴 실행을 방해하지 않음
 * 2. Optional deps — threadSurface 없으면 모든 메서드가 no-op
 * 3. deriveStatus() 순수 함수로 상태 결정
 */

import type { AgentTurnResult, EndTurnInfo } from './agent-session-types.js';
import { deriveStatus } from './derive-status.js';

/** ThreadSurface의 필요한 메서드만 추출한 인터페이스 */
export interface TurnRunnerSurface {
  setStatus(
    session: any,
    sessionKey: string,
    patch: { agentPhase?: string; activeTool?: string; waitingForChoice?: boolean },
  ): Promise<void>;
  finalizeOnEndTurn(
    session: any,
    sessionKey: string,
    endTurnInfo: EndTurnInfo,
    hasPendingChoice: boolean,
  ): Promise<void>;
  /**
   * Optional post-turn hook. Called once with the full assistant
   * messages array AFTER `finalizeOnEndTurn` resolves. The
   * slack-handler uses this to detect a goal completion sentinel
   * and dispatch a host-side eval — see
   * `docs/goal-command/spec.md` §Completion via Host-Side Eval
   * Model. Stays optional so other consumers of TurnRunner (tests,
   * acp-prep) don't need to implement it.
   */
  onAssistantTurnComplete?(session: any, sessionKey: string, assistantMessages: string[]): Promise<void>;
  /**
   * Optional: a turn (one leg of a dispatch) begins. Lets the slack-handler
   * tell a turn's end apart from the end of a turn that ran INSIDE it — a
   * post-compact replay runs in the `/compact` turn's teardown and ends first
   * (#893). Synchronous and best-effort, like every surface call here.
   */
  onTurnBegin?(session: any, sessionKey: string): void;
}

export interface TurnRunnerDeps {
  threadSurface?: TurnRunnerSurface;
  session: any;
  sessionKey: string;
}

export class TurnRunner {
  private readonly surface?: TurnRunnerSurface;
  private readonly session: any;
  private readonly sessionKey: string;

  constructor(deps: TurnRunnerDeps) {
    this.surface = deps.threadSurface;
    this.session = deps.session;
    this.sessionKey = deps.sessionKey;
  }

  /** 턴 시작 — '생각 중' 상태로 전환 */
  async begin(_turnId: string): Promise<void> {
    try {
      this.surface?.onTurnBegin?.(this.session, this.sessionKey);
    } catch {
      // fire-and-forget
    }
    this.showStatus({ agentPhase: '생각 중', waitingForChoice: false });
  }

  /** 턴 정상 종료 — deriveStatus() → finalizeOnEndTurn() */
  async finish(result: AgentTurnResult): Promise<void> {
    // Trace S4 3c: deriveStatus로 최종 phase 결정
    // Phase 3c에서 TurnRunnerSurface API를 확장하여 finalPhase를 전달할 예정
    const _finalPhase = deriveStatus(result.endTurn, result.hasPendingChoice);

    this.show(() =>
      this.surface?.finalizeOnEndTurn(this.session, this.sessionKey, result.endTurn, result.hasPendingChoice),
    );
    // Forward assistant messages to the optional post-turn hook.
    // Wrapped in its own try/catch so a goal-detector failure
    // can never destabilize the turn pipeline.
    try {
      await this.surface?.onAssistantTurnComplete?.(this.session, this.sessionKey, result.messages);
    } catch {
      // fire-and-forget
    }
  }

  /** 턴 실패 — '오류' 상태로 전환 */
  async fail(_error: Error): Promise<void> {
    this.showStatus({ agentPhase: '오류', waitingForChoice: false });
  }

  private showStatus(patch: { agentPhase?: string; activeTool?: string; waitingForChoice?: boolean }): void {
    this.show(() => this.surface?.setStatus(this.session, this.sessionKey, patch));
  }

  /**
   * The surface writes the session's state at the call; its drawing goes on by itself. The turn neither waits for it
   * nor fails with it.
   */
  private show(start: () => Promise<void> | undefined): void {
    try {
      start()?.catch(() => undefined);
    } catch {
      // ThreadSurface 에러가 턴 실행을 방해하지 않음
    }
  }
}
