/**
 * The one line that says a turn is at work, in a thread that shows nothing of it yet (.prd/49 §5, #1721).
 *
 * Slack has its own sign for this (`assistant.threads.setStatus`, `AssistantStatusManager`), and refuses it in many
 * threads. Where it does, and nothing the turn said, asked or planned is there after a few seconds, a small message
 * stands in for it: what the turn is doing and since when. It goes with the first thing the turn shows, or with the turn.
 *
 * It is a message of its own and never part of the turn's stream: Slack ends a stream after ten minutes and marks what
 * was still in progress in it as failed. How long ago the turn began is a date token Slack keeps up to date itself, so
 * the message is edited only when the step changed, and at most every {@link EDIT_EVERY_MS}.
 */

import type { Logger } from '@soma/common/logger';
import { escapeSlackMrkdwn } from './mrkdwn-escape';
import type { SlackApiHelper } from './slack-api-helper';

/** A turn that answers sooner needs no sign. */
export const SHOW_AFTER_MS = 3_000;
const LOOK_EVERY_MS = 5_000;
export const EDIT_EVERY_MS = 30_000;

/** What the turn's owner brings for it (`TurnContext.workingLine`). */
export interface WorkingLineHost {
  /** The step the turn is at ('🔧 Bash', '생각 중'); nothing when none is known. */
  step(): string | undefined;
  /** A line an earlier turn of this session could not take away (its process died): it goes first. */
  left?: string;
  /** Where the line is now, to be kept with the session; undefined once it is gone. */
  keep(ts: string | undefined): void;
}

export interface WorkingLineDeps {
  slackApi: Pick<SlackApiHelper, 'postMessage' | 'updateMessage' | 'deleteMessage'>;
  /** Does `work` when its place in the thread's line comes: by then the turn may have shown something. */
  inThread: (what: string, work: () => Promise<void>) => Promise<void>;
  /** Slack took its own sign for this thread: no line is needed. */
  slackShowsIt: () => boolean;
  logger: Pick<Logger, 'debug'>;
}

export class WorkingLine {
  private timer: NodeJS.Timeout | undefined;
  private ts: string | undefined;
  private drawn = '';
  private drawnAt = 0;
  private over = false;
  /** The call to Slack under way: one at a time, and the end waits for it. */
  private calling: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: WorkingLineDeps,
    private readonly at: { channelId: string; threadTs: string },
    private readonly host: WorkingLineHost,
    private readonly startedAt: number,
  ) {}

  start(): void {
    const { left } = this.host;
    if (left) this.call('take away the last turn’s line', () => this.remove(left));
    this.look(SHOW_AFTER_MS);
  }

  /** The turn showed something, or is over: the line goes, and does not come back this turn. Never throws. */
  end(): void {
    if (this.over) return;
    this.over = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // Behind a post still on its way: only then is it known what to take away.
    this.call('take the line away', async () => {
      if (this.ts) await this.remove(this.ts);
    });
  }

  private look(after: number): void {
    this.timer = setTimeout(() => {
      this.call('draw the line', () => this.draw());
      this.look(LOOK_EVERY_MS);
    }, after);
    this.timer.unref?.();
  }

  private async draw(): Promise<void> {
    if (this.over || this.deps.slackShowsIt()) return;
    const step = this.host.step();
    const since = this.since();
    const text = step ? `⏳ *작업 중* · ${escapeSlackMrkdwn(step)} · ${since} 시작` : `⏳ *작업 중* · ${since} 시작`;
    if (text === this.drawn || (this.ts && Date.now() - this.drawnAt < EDIT_EVERY_MS)) return;
    const blocks = [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }];
    const { channelId, threadTs } = this.at;
    if (this.ts) {
      await this.deps.slackApi.updateMessage(channelId, this.ts, text, blocks);
    } else {
      this.ts = (await this.deps.slackApi.postMessage(channelId, text, { threadTs, blocks })).ts;
      this.host.keep(this.ts);
    }
    this.drawn = text;
    this.drawnAt = Date.now();
  }

  private async remove(ts: string): Promise<void> {
    try {
      await this.deps.slackApi.deleteMessage(this.at.channelId, ts);
    } catch (error) {
      // Gone already is gone. Any other failure keeps its place on the session: the next turn tries again.
      if ((error as { data?: { error?: unknown } })?.data?.error !== 'message_not_found') throw error;
    }
    if (this.ts === ts) this.ts = undefined;
    this.host.keep(undefined);
  }

  /** "3 minutes ago", as the reader's Slack counts it; the clock time where it does not. */
  private since(): string {
    const seconds = Math.floor(this.startedAt / 1000);
    return `<!date^${seconds}^{ago}|${new Date(seconds * 1000).toISOString().slice(11, 16)} UTC>`;
  }

  private call(what: string, work: () => Promise<void>): void {
    this.calling = this.calling
      .then(() => this.deps.inThread(what, work))
      .catch((error: unknown) => {
        this.deps.logger.debug('working line: Slack call failed', {
          what,
          ...this.at,
          error: (error as Error)?.message,
        });
      });
  }
}
