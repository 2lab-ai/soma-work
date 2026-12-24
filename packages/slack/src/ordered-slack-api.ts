import { DisplayLane } from '@soma/common/display-lane';
import { type EnqueueOptions, type MessageOptions, SlackApiHelper } from './slack-api-helper';

/**
 * What a person sees of one thread, or of one message, in the order it was issued.
 *
 * `SlackApiHelper` keeps the issue order of its own calls. That is not enough once nobody waits for them: a reaction
 * change is two calls with a decision between them, and a turn's stream is opened and closed through the raw client,
 * which never passes the helper. So every post to a thread and every reaction takes its place in one {@link DisplayLane}
 * per Slack connection — the single calls through {@link OrderedSlackApi}, the longer pieces (`TurnSurface`,
 * `ReactionManager`) as one piece of work under the same key.
 */
const lanes = new WeakMap<object, DisplayLane>();

/** The display lane everything that writes through `slackApi` shares. */
export function displayLaneOf(slackApi: unknown): DisplayLane {
  if (typeof slackApi !== 'object' || slackApi === null) return new DisplayLane();
  let lane = lanes.get(slackApi);
  if (!lane) {
    lane = new DisplayLane();
    lanes.set(slackApi, lane);
  }
  return lane;
}

/** Posts into one thread. */
export const threadLane = (channel: string, threadTs: string | undefined): string =>
  `thread:${channel}:${threadTs ?? ''}`;
/** The reactions on one message. */
export const messageLane = (channel: string, ts: string): string => `message:${channel}:${ts}`;

/**
 * {@link SlackApiHelper} with posts and reactions in their lanes. A post outside a thread has no order to keep. Edits
 * and deletions go straight to the helper: its queue keeps their order and sends only the newest of the edits that wait.
 */
export class OrderedSlackApi extends SlackApiHelper {
  private readonly lane = displayLaneOf(this);

  override postMessage(
    channel: string,
    text: string,
    options?: MessageOptions,
  ): ReturnType<SlackApiHelper['postMessage']> {
    const post = () => super.postMessage(channel, text, options);
    return options?.threadTs ? this.lane.run(threadLane(channel, options.threadTs), 'chat.postMessage', post) : post();
  }

  override postEphemeral(
    channel: string,
    user: string,
    text: string,
    threadTs?: string,
    blocks?: any[],
  ): ReturnType<SlackApiHelper['postEphemeral']> {
    const post = () => super.postEphemeral(channel, user, text, threadTs, blocks);
    return threadTs ? this.lane.run(threadLane(channel, threadTs), 'chat.postEphemeral', post) : post();
  }

  override addReactionResult(
    channel: string,
    ts: string,
    emoji: string,
    options?: EnqueueOptions,
  ): ReturnType<SlackApiHelper['addReactionResult']> {
    return this.lane.run(messageLane(channel, ts), `reactions.add ${emoji}`, () =>
      super.addReactionResult(channel, ts, emoji, options),
    );
  }

  override removeReactionResult(
    channel: string,
    ts: string,
    emoji: string,
    options?: EnqueueOptions,
  ): ReturnType<SlackApiHelper['removeReactionResult']> {
    return this.lane.run(messageLane(channel, ts), `reactions.remove ${emoji}`, () =>
      super.removeReactionResult(channel, ts, emoji, options),
    );
  }
}
