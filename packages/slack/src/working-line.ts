/**
 * The one line that says a turn is at work, in a thread that shows nothing of it yet (.prd/49 §5, #1721).
 *
 * Slack has its own sign for this (`agents.sessions.setStatus`, `AssistantStatusManager`), and refuses it in many
 * threads. Where it does not take it, and nothing the turn said, asked or planned is there after a few seconds, a small
 * message stands in for it: what the turn is doing and since when. It goes with the first thing the turn shows, or with
 * the turn.
 *
 * It is a message of its own and never part of the turn's stream: Slack ends a stream after ten minutes and marks what
 * was still in progress in it as failed. How long ago the turn began is a date token Slack keeps up to date itself, so
 * the message is edited only when the step changed, and at most every {@link EDIT_EVERY_MS}.
 *
 * There is never a second line: the session keeps one ts, and a line whose ts is not kept stands in the thread for good.
 * So none is posted while an earlier turn's still stands. A post is noted with the session before it is sent; when what
 * became of it is not known (no answer, the process died) the thread is looked through for it: its own turn goes on with
 * it, the end of that turn or the next turn takes it away. Until it cannot land any more, no other is posted.
 */

import type { Logger } from '@soma/common/logger';
import { readErrorCode, slackRefusal } from './assistant-status-manager';
import { escapeSlackMrkdwn } from './mrkdwn-escape';
import type { SlackApiHelper } from './slack-api-helper';

/** A turn that answers sooner needs no sign. */
export const SHOW_AFTER_MS = 3_000;
const LOOK_EVERY_MS = 5_000;
/** Slack's own sign is asked for as the turn begins; no answer to that by now is taken for none. */
export const SLACK_ANSWERS_BY_MS = 8_000;
export const EDIT_EVERY_MS = 30_000;
/** How long a call for the line may hold up what the thread is given next: the answer does not wait for this line. */
const HOLD_MS = 5_000;
/** The client sends a post again when no answer came, the first time after a second: one this slow may stand twice. */
const SENT_ONCE_MS = 1_000;
/** A post that got no answer may still land; after this long, one that is not in the thread will not. */
export const LANDED_BY_MS = 60_000;
/** Message ts are Slack's clock, the turn's start is this host's. */
const CLOCK_SLACK_S = 120;

/** A post that was sent and may stand in the thread under a ts nobody knows. */
export interface PendingLine {
  /** Its turn's start (epoch seconds), which its text carries. */
  since: number;
  sentAt: number;
}

/** What the turn's owner brings for it (`TurnContext.workingLine`). */
export interface WorkingLineHost {
  /** The step the turn is at ('🔧 Bash', '생각 중'); nothing when none is known. */
  step(): string | undefined;
  /** The line the session knows of: this turn's, or one an earlier turn could not take away (its process died). */
  standing(): string | undefined;
  /** Where the line is now, and what may still stand beside it: kept with the session, in one write. */
  keep(ts: string, pending?: PendingLine): void;
  /** Noted before a post is sent, until what became of it is known. */
  pending(): PendingLine | undefined;
  setPending(pending: PendingLine | undefined): void;
  /** The line at `ts` is gone — another one kept meanwhile is not. */
  forget(ts: string): void;
}

export interface WorkingLineDeps {
  slackApi: Pick<SlackApiHelper, 'postMessage' | 'updateMessage' | 'deleteMessage' | 'findOwnReplies'>;
  /**
   * Does `work` when its place in the thread's line comes: by then the turn may have shown something. After `holdMs`
   * what comes next no longer waits for it.
   */
  inThread: (what: string, work: () => Promise<void>, holdMs: number) => Promise<void>;
  /** Slack took its own sign for this thread: no line is needed. `undefined`: it has not answered yet. */
  slackShowsIt: () => boolean | undefined;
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
  /** When Slack was last asked to post or edit, and to take away or look for what is left. */
  private drawnAt = 0;
  private tidiedAt = 0;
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
    this.call('take away what was left', () => this.tidy());
    this.look(SHOW_AFTER_MS);
  }

  /**
   * The turn showed something, or (`turnOver`) has ended: the line goes, and does not come back this turn. What could not
   * be taken away with the first thing shown is tried once more at the turn's end. Never throws.
   */
  end(turnOver = false): void {
    if (this.over && !(turnOver && (this.ts || this.left || this.host.pending()))) return;
    this.over = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // Behind a post still on its way: only then is it known what to take away.
    this.call('take the line away', async () => {
      if (!this.ts) return;
      await this.remove(this.ts);
      this.ts = undefined;
    });
    this.call('take away what was left', () => this.tidy());
  }

  private look(after: number): void {
    this.timer = setTimeout(() => {
      if (Date.now() - this.tidiedAt >= EDIT_EVERY_MS) this.call('take away what was left', () => this.tidy());
      this.call('draw the line', () => this.draw());
      this.look(LOOK_EVERY_MS);
    }, after);
    this.timer.unref?.();
  }

  private async draw(): Promise<void> {
    if (this.over) return;
    if (!this.ts) {
      const shown = this.deps.slackShowsIt();
      if (shown || (shown === undefined && Date.now() - this.startedAt < SLACK_ANSWERS_BY_MS)) return;
      // One line at a time: while another stands, or may, there is none to post.
      if (this.refused || this.host.standing() || this.host.pending()) return;
    }
    if (this.ts && Date.now() - this.drawnAt < EDIT_EVERY_MS) return;
    const step = this.host.step();
    const since = this.since();
    const text = step ? `⏳ *작업 중* · ${escapeSlackMrkdwn(step)} · ${since} 시작` : `⏳ *작업 중* · ${since} 시작`;
    if (this.ts && text === this.drawn) return;
    const blocks = [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }];
    const { channelId, threadTs } = this.at;
    this.drawnAt = Date.now();
    if (this.ts) {
      try {
        await this.deps.slackApi.updateMessage(channelId, this.ts, text, blocks);
        this.drawn = text;
        return;
      } catch (error) {
        if (!isGone(error)) throw error;
        // Someone cleared the thread: it is empty again, and the next look posts there as for the first time.
        this.host.forget(this.ts);
        this.ts = undefined;
        return;
      }
    }
    this.drawn = text;
    const sent: PendingLine = { since: this.sinceS, sentAt: Date.now() };
    this.host.setPending(sent);
    try {
      this.ts = (await this.deps.slackApi.postMessage(channelId, text, { threadTs, blocks })).ts;
    } catch (error) {
      this.refused = slackRefusal(error) !== undefined;
      if (this.refused) this.settle(sent);
      throw error;
    }
    // (Not when a later turn has posted meanwhile: the place is its. This turn is over then, and takes its line away.)
    if (!this.ts || !this.isStill(sent)) return;
    this.host.keep(this.ts, Date.now() - sent.sentAt > SENT_ONCE_MS ? sent : undefined);
  }

  private isStill(sent: PendingLine): boolean {
    const now = this.host.pending();
    return now?.since === sent.since && now.sentAt === sent.sentAt;
  }

  /** What became of that post is known. One sent since is another matter. */
  private settle(sent: PendingLine): void {
    if (this.isStill(sent)) this.host.setPending(undefined);
  }

  /** What an earlier turn left goes, and what a post without a known outcome left; this turn's line stays. */
  private async tidy(): Promise<void> {
    // Read now, in the thread's line: an earlier turn's post may have landed only after this turn began.
    const standing = this.host.standing();
    if (!this.over && standing !== this.ts) this.left = standing;
    const noted = this.host.pending();
    // A later turn's post is not this turn's to look for: it stands there for that turn.
    const pending = noted && noted.since <= this.sinceS ? noted : undefined;
    if (!this.left && !pending) return;
    this.tidiedAt = Date.now();
    if (this.left) await this.remove(this.left);
    this.left = undefined;
    if (!pending) return;
    const { channelId, threadTs } = this.at;
    const isLine = isLineOf(pending.since);
    for (const ts of await this.deps.slackApi.findOwnReplies(
      channelId,
      threadTs,
      pending.since - CLOCK_SLACK_S,
      isLine,
    )) {
      if (!this.ts && !this.over && pending.since === this.sinceS) {
        // This turn's own, there after all.
        this.ts = ts;
        this.host.keep(ts, pending);
      } else if (ts !== this.ts) await this.remove(ts);
    }
    // Not there yet is not the same as not coming.
    if (Date.now() - pending.sentAt >= LANDED_BY_MS) this.settle(pending);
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

  private call(what: string, work: () => Promise<void>): void {
    this.calling = this.calling
      .then(() => this.deps.inThread(what, work, HOLD_MS))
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
