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
 *
 * There is never a second line: the session keeps one ts, and a line whose ts is not kept stands in the thread for good.
 * So none is posted while an earlier turn's still stands. A post is noted with the session before it is sent; when its
 * outcome is not known (no answer, the process died) the thread is looked through for it first, and what is there goes.
 */

import type { Logger } from '@soma/common/logger';
import { readErrorCode, slackRefusal } from './assistant-status-manager';
import { escapeSlackMrkdwn } from './mrkdwn-escape';
import type { SlackApiHelper } from './slack-api-helper';

/** A turn that answers sooner needs no sign. */
export const SHOW_AFTER_MS = 3_000;
const LOOK_EVERY_MS = 5_000;
export const EDIT_EVERY_MS = 30_000;
/** How long an edit or a deletion of the line may hold up what the thread is given next. */
const HOLD_MS = 5_000;
const POST_HOLD_MS = 30_000;
/** The client sends a post again when no answer came, the first time after a second: one this slow may stand twice. */
const SENT_ONCE_MS = 1_000;
/** Message ts are Slack's clock, the turn's start is this host's. */
const CLOCK_SLACK_S = 120;

/** What the turn's owner brings for it (`TurnContext.workingLine`). */
export interface WorkingLineHost {
  /** The step the turn is at ('🔧 Bash', '생각 중'); nothing when none is known. */
  step(): string | undefined;
  /** The line the session knows of: this turn's, or one an earlier turn could not take away (its process died). */
  standing(): string | undefined;
  /** Where the line is now, to be kept with the session; nothing is on its way there any more. */
  keep(ts: string): void;
  /** A post that was sent, by its turn's start (epoch seconds, which its text carries), until its outcome is known. */
  pending(): number | undefined;
  setPending(since: number | undefined): void;
  /** The line at `ts` is gone — another one kept meanwhile is not. */
  forget(ts: string): void;
}

export interface WorkingLineDeps {
  slackApi: Pick<SlackApiHelper, 'postMessage' | 'updateMessage' | 'deleteMessage' | 'findReplies'>;
  /**
   * Does `work` when its place in the thread's line comes: by then the turn may have shown something. After `holdMs`
   * what comes next no longer waits for it.
   */
  inThread: (what: string, work: () => Promise<void>, holdMs?: number) => Promise<void>;
  /** Slack took its own sign for this thread: no line is needed. */
  slackShowsIt: () => boolean;
  logger: Pick<Logger, 'debug'>;
}

export class WorkingLine {
  private timer: NodeJS.Timeout | undefined;
  private ts: string | undefined;
  /** Slack said no to the post: it would again. */
  private refused = false;
  private drawn = '';
  /** An earlier turn's line that still stands. */
  private left: string | undefined;
  /** When Slack was last asked to post, edit or take away. */
  private askedAt = 0;
  private over = false;
  /** The call to Slack under way: one at a time, and the end waits for it. */
  private calling: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: WorkingLineDeps,
    private readonly at: { channelId: string; threadTs: string },
    private readonly host: WorkingLineHost,
    private readonly startedAt: number,
  ) {
    this.left = host.standing();
  }

  start(): void {
    this.tidy();
    this.look(SHOW_AFTER_MS);
  }

  private tidy(): void {
    if (this.left) this.call('take away the last turn’s line', () => this.removeLeft());
    this.call('look for a lost line', () => this.removeLost());
  }

  /** The turn showed something, or is over: the line goes, and does not come back this turn. Never throws. */
  end(): void {
    if (this.over) return;
    this.over = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // Behind a post still on its way: only then is it known what to take away.
    this.call('take the line away', async () => {
      if (!this.ts) return;
      await this.remove(this.ts);
      this.ts = undefined;
    });
    this.tidy();
  }

  private look(after: number): void {
    this.timer = setTimeout(() => {
      // A post keeps its place until its ts is known: the next turn must find it.
      this.call('draw the line', () => this.draw(), this.ts ? HOLD_MS : POST_HOLD_MS);
      this.look(LOOK_EVERY_MS);
    }, after);
    this.timer.unref?.();
  }

  private async draw(): Promise<void> {
    if (this.over) return;
    // Read now, in the thread's line: an earlier turn's post may have landed only after this turn began.
    const standing = this.host.standing();
    if (standing !== this.ts) this.left = standing;
    const unsettled = this.ts || this.left || this.host.pending() !== undefined;
    if (Date.now() - this.askedAt < (unsettled ? EDIT_EVERY_MS : 0)) return;
    if (this.left) await this.removeLeft();
    await this.removeLost();
    if (this.over || this.deps.slackShowsIt() || (this.refused && !this.ts)) return;
    const step = this.host.step();
    const since = this.since();
    const text = step ? `⏳ *작업 중* · ${escapeSlackMrkdwn(step)} · ${since} 시작` : `⏳ *작업 중* · ${since} 시작`;
    if (text === this.drawn) return;
    const blocks = [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }];
    const { channelId, threadTs } = this.at;
    this.askedAt = Date.now();
    if (this.ts) {
      try {
        await this.deps.slackApi.updateMessage(channelId, this.ts, text, blocks);
        this.drawn = text;
        return;
      } catch (error) {
        if (!isGone(error)) throw error;
        // Someone cleared the thread: it is empty again.
        this.host.forget(this.ts);
        this.ts = undefined;
        if (this.over) return;
      }
    }
    const sentAt = Date.now();
    this.host.setPending(this.sinceS);
    try {
      this.ts = (await this.deps.slackApi.postMessage(channelId, text, { threadTs, blocks })).ts;
    } catch (error) {
      this.refused = slackRefusal(error) !== undefined;
      if (this.refused) this.host.setPending(undefined);
      throw error;
    }
    if (!this.ts) return;
    this.drawn = text;
    this.host.keep(this.ts);
    if (Date.now() - sentAt > SENT_ONCE_MS) this.host.setPending(this.sinceS);
  }

  /** What a post without a known outcome left in the thread goes, but this turn's line. Throws while Slack does not say. */
  private async removeLost(): Promise<void> {
    const since = this.host.pending();
    if (since === undefined) return;
    this.askedAt = Date.now();
    const { channelId, threadTs } = this.at;
    const found = await this.deps.slackApi.findReplies(channelId, threadTs, since - CLOCK_SLACK_S, isLineOf(since));
    for (const ts of found) if (ts !== this.ts) await this.remove(ts);
    this.host.setPending(undefined);
  }

  private async removeLeft(): Promise<void> {
    if (!this.left) return;
    this.askedAt = Date.now();
    await this.remove(this.left);
    this.left = undefined;
  }

  /** Any failure but "not there" keeps the line's place on the session: it is tried again, by the next turn at the latest. */
  private async remove(ts: string): Promise<void> {
    try {
      await this.deps.slackApi.deleteMessage(this.at.channelId, ts);
    } catch (error) {
      if (!isGone(error)) throw error;
    }
    this.host.forget(ts);
  }

  /** "3 minutes ago", as the reader's Slack counts it; the clock time where it does not. */
  private since(): string {
    const clock = new Date(this.startedAt).toISOString().slice(11, 16);
    return `${sinceToken(this.sinceS)}|${clock} UTC>`;
  }

  private get sinceS(): number {
    return Math.floor(this.startedAt / 1000);
  }

  private call(what: string, work: () => Promise<void>, holdMs = HOLD_MS): void {
    this.calling = this.calling
      .then(() => this.deps.inThread(what, work, holdMs))
      .catch((error: unknown) => {
        this.deps.logger.debug('working line: Slack call failed', {
          what,
          ...this.at,
          error: (error as Error)?.message,
        });
      });
  }
}

const isGone = (error: unknown): boolean => readErrorCode(error) === 'message_not_found';

const sinceToken = (since: number): string => `<!date^${since}^{ago}`;

/**
 * Whether a message is the line of the turn that began at `since`: one small block that carries that moment. (Not by its
 * words: they are the reader's language, and Slack gives the emoji back by its name.)
 */
const isLineOf =
  (since: number) =>
  ({ blocks }: { blocks?: Array<{ type?: string; elements?: Array<{ text?: unknown }> }> }): boolean =>
    blocks?.length === 1 &&
    blocks[0].type === 'context' &&
    !!blocks[0].elements?.some(({ text }) => typeof text === 'string' && text.includes(sinceToken(since)));
