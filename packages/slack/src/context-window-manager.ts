import { Logger } from '@soma/common/logger';
import { displayLaneOf, messageLane } from './ordered-slack-api';
import type { SlackApiHelper } from './slack-api-helper';

export interface SessionUsage {
  contextWindow: number;
  currentInputTokens: number;
  currentCacheReadTokens: number;
  currentCacheCreateTokens: number;
  currentOutputTokens: number;
}

interface ContextState {
  channel: string;
  ts: string;
  currentEmoji: string | null;
}

/**
 * Context Window 사용량 추적 및 이모지 시각화
 * 스레드 첫 메시지에 남은 context window 비율을 이모지로 표시
 */
export class ContextWindowManager {
  private logger = new Logger('ContextWindowManager');
  private slackApi: SlackApiHelper;

  // Track context emoji per session (separate from status emoji)
  private contextState: Map<string, ContextState> = new Map();

  // Emoji thresholds (checked in order, first match wins)
  private static readonly EMOJI_THRESHOLDS = [
    { min: 80, emoji: '80p' },
    { min: 60, emoji: '60p' },
    { min: 40, emoji: '40p' },
    { min: 20, emoji: '20p' },
    { min: 0, emoji: '0p' },
  ];

  constructor(slackApi: SlackApiHelper) {
    this.slackApi = slackApi;
  }

  /**
   * Set the original message for context emoji (thread's first message)
   * Called from SessionInitializer when each message arrives.
   * - Same ts: preserve existing emoji state (no-op)
   * - Different ts: remove old emoji from Slack, then reset state
   * - First call: initialize fresh
   */
  async setOriginalMessage(sessionKey: string, channel: string, ts: string): Promise<void> {
    const existing = this.contextState.get(sessionKey);

    // Same ts - preserve emoji state to avoid duplicates
    if (existing && existing.ts === ts) {
      return;
    }

    // Different ts or cleanup happened - remove old emoji from Slack
    if (existing?.currentEmoji) {
      await this.slackApi.removeReaction(existing.channel, existing.ts, existing.currentEmoji);
      this.logger.debug('Removed old context emoji on message change', {
        sessionKey,
        oldEmoji: existing.currentEmoji,
        oldTs: existing.ts,
        newTs: ts,
      });
    }

    this.contextState.set(sessionKey, {
      channel,
      ts,
      currentEmoji: null,
    });
  }

  /**
   * Calculate remaining context window percentage.
   * Instance method for backward compatibility.
   */
  calculateRemainingPercent(usage: SessionUsage): number {
    return ContextWindowManager.computeRemainingPercent(usage);
  }

  /**
   * Static utility: compute remaining context window percentage from SessionUsage.
   * Single source of truth — all callers should use this instead of inline math.
   */
  static computeRemainingPercent(usage: SessionUsage): number {
    if (!usage || usage.contextWindow <= 0) return 0;
    const usedTokens = ContextWindowManager.computeUsedTokens(usage);
    const contextWindow = usage.contextWindow;
    return Math.max(0, Math.min(100, ((contextWindow - usedTokens) / contextWindow) * 100));
  }

  /**
   * Compute total tokens occupying the context window.
   *
   * SDK's modelUsage reports `inputTokens` as non-cached tokens only.
   * Cache-read and cache-creation tokens still occupy context window
   * space, so we must include them:
   *
   *   contextUsed = inputTokens + cacheReadTokens + cacheCreateTokens + outputTokens
   *
   * Example: inputTokens=3, cacheRead=117.5k, cacheCreate=5.8k, output=626
   *   → actual context = 123,929 tokens (not 629)
   */
  static computeUsedTokens(usage: SessionUsage): number {
    return (
      usage.currentInputTokens +
      usage.currentCacheReadTokens +
      usage.currentCacheCreateTokens +
      usage.currentOutputTokens
    );
  }

  /**
   * Get emoji for percentage (first threshold that matches)
   */
  getEmojiForPercent(percent: number): string {
    for (const threshold of ContextWindowManager.EMOJI_THRESHOLDS) {
      if (percent >= threshold.min) {
        return threshold.emoji;
      }
    }
    return '0p'; // Fallback
  }

  /**
   * Update context emoji on thread's first message
   * Removes old context emoji if different, adds new one.
   * Safety: if currentEmoji is null (e.g., after cleanup/re-entry), removes all possible context emojis first.
   */
  async updateContextEmoji(sessionKey: string, percent: number): Promise<void> {
    const state = this.contextState.get(sessionKey);
    if (!state) {
      this.logger.warn('No context state found for session', { sessionKey });
      return;
    }

    // One change at a time per message: what to take off depends on what the last change left there.
    await displayLaneOf(this.slackApi).run(messageLane(state.channel, state.ts), 'context emoji', () =>
      this.swapContextEmoji(sessionKey, state, percent),
    );
  }

  private async swapContextEmoji(sessionKey: string, state: ContextState, percent: number): Promise<void> {
    const newEmoji = this.getEmojiForPercent(percent);

    // Skip if same emoji
    if (state.currentEmoji === newEmoji) {
      this.logger.debug('Context emoji unchanged', { sessionKey, emoji: newEmoji, percent: Math.round(percent) });
      return;
    }

    // Safety: if currentEmoji is unknown (null), remove all possible context emojis
    // This handles re-entry after cleanup where stale emojis may linger on Slack
    if (state.currentEmoji === null) {
      await this.removeAllContextEmojis(state.channel, state.ts, newEmoji);
    } else {
      // Normal path: remove the known old emoji
      await this.slackApi.removeReaction(state.channel, state.ts, state.currentEmoji);
      this.logger.debug('Removed old context emoji', {
        sessionKey,
        oldEmoji: state.currentEmoji,
      });
    }

    // Add new context emoji
    const success = await this.slackApi.addReaction(state.channel, state.ts, newEmoji);
    if (success) {
      state.currentEmoji = newEmoji;
      this.logger.info('Updated context emoji', {
        sessionKey,
        emoji: newEmoji,
        percent: Math.round(percent),
      });
    }
  }

  /**
   * Remove all possible context emojis except the specified one.
   * Used as a safety net when currentEmoji state is lost.
   */
  private async removeAllContextEmojis(channel: string, ts: string, exceptEmoji?: string): Promise<void> {
    const removals = ContextWindowManager.EMOJI_THRESHOLDS.filter((t) => t.emoji !== exceptEmoji).map((t) =>
      this.slackApi.removeReaction(channel, ts, t.emoji),
    );
    await Promise.all(removals);
  }

  /**
   * Handle prompt too long error - force 0p emoji
   */
  async handlePromptTooLong(sessionKey: string): Promise<void> {
    await this.updateContextEmoji(sessionKey, 0);
    this.logger.warn('Context overflow - set 0p emoji', { sessionKey });
  }

  /**
   * Cleanup session state
   */
  cleanup(sessionKey: string): void {
    this.contextState.delete(sessionKey);
    this.logger.debug('Cleaned up context state', { sessionKey });
  }

  /**
   * Cleanup session state AND remove emoji from Slack
   * Use this when resetting session (new/renew commands)
   * @returns The removed emoji name, or null if none was set
   */
  async cleanupWithReaction(sessionKey: string): Promise<string | null> {
    const state = this.contextState.get(sessionKey);
    if (!state) {
      this.logger.debug('No context state to cleanup', { sessionKey });
      return null;
    }

    const removedEmoji = state.currentEmoji;

    // Remove emoji from Slack using stored channel/ts (correct location!)
    if (state.currentEmoji) {
      await this.slackApi.removeReaction(state.channel, state.ts, state.currentEmoji);
      this.logger.debug('Removed context emoji during cleanup', {
        sessionKey,
        emoji: state.currentEmoji,
        channel: state.channel,
        ts: state.ts,
      });
    }

    // Delete state
    this.contextState.delete(sessionKey);
    this.logger.debug('Cleaned up context state with reaction', { sessionKey });

    return removedEmoji;
  }

  /**
   * Get the stored original message info (channel, ts) for a session
   * Useful for cleanup operations that need the correct ts
   */
  getOriginalMessage(sessionKey: string): { channel: string; ts: string } | null {
    const state = this.contextState.get(sessionKey);
    if (!state) return null;
    return { channel: state.channel, ts: state.ts };
  }
}
