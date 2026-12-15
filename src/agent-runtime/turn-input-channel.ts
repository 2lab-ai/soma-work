/**
 * Streaming-input plumbing for a single agent turn (user-steering WU1).
 *
 * A turn used to be driven as `query({ prompt: '<text>' })` — single-prompt
 * mode, where the CLI takes one string, answers, and exits. That mode has two
 * costs the steering feature cannot pay: nothing can be added to the turn once
 * it started, and control requests (`interrupt`, `cancel_async_message`) are
 * "only supported when streaming input/output is used"
 * (`@anthropic-ai/claude-agent-sdk` sdk.d.ts:2522-2536).
 *
 * `TurnInputChannel` is the minimal `AsyncIterable<SDKUserMessage>` that buys
 * both: it yields the turn's opening user message, then anything the host
 * `push()`es while the turn runs (the CLI delivers those at the next tool-call
 * boundary, inside the SAME turn), and it ends only when the host `close()`s
 * it. `ClaudeHandler` closes it on the `result` that answers the turn's opening
 * message — attributed by the uuid stamped on that message, NOT the first
 * `result` to arrive (a resumed session can first drain an orphan
 * background-task notification and close it with a `result` of its own,
 * #257) — so "one turn per `query()`" is preserved: the CLI process still
 * dies with the turn.
 *
 * Backpressure: none by design. The queue is an unbounded array because the
 * producer is a human typing into Slack; a bounded queue would drop or block a
 * user message, which is the one thing steering must never do.
 *
 * Adapter zone: may import the SDK types (type-only).
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/** The wire shape pushed through the channel (the SDK's streaming-input item). */
export type SteerUserMessage = SDKUserMessage;

/** One image attachment carried by a steered message. */
export interface SteerImage {
  /** e.g. `image/png` — passed through to the Messages API `source.media_type`. */
  mediaType: string;
  /** Base64 payload without a data-URL prefix. */
  base64: string;
}

/**
 * A user message injected into a running turn.
 *
 * `uuid` is host-minted and is the join key for everything that follows: the
 * SDK stamps it back on the turn's first reply frame and on the `result`
 * (`user_message_uuid`), and it is the handle `cancel_async_message` takes.
 */
export interface SteerInput {
  uuid: string;
  text: string;
  images?: SteerImage[];
}

/**
 * The receipt of an interrupt, normalized to camelCase.
 *
 * `stillQueued` are uuids that SURVIVE the interrupt and will still run unless
 * cancelled individually; `cancelled` is populated only when the CLI supports
 * the `interrupt_cancel_queued_v1` capability (sdk.d.ts:3940-3948).
 */
export interface SteerInterruptReceipt {
  stillQueued: string[];
  cancelled: string[];
}

/**
 * Host-facing steering surface. Declared here (not on `ClaudeHandler`) so
 * consumers such as `V1QueryAdapter` can depend on the capability without
 * importing the handler or the SDK.
 */
export interface TurnSteeringPort {
  steerTurn(sessionKey: string, input: SteerInput): boolean;
  interruptTurn(sessionKey: string): Promise<SteerInterruptReceipt | undefined>;
  /**
   * Three answers, not a boolean: the message was taken back, it had already
   * left the SDK's queue (the model has it), or the request never reached an
   * SDK at all. A caller that only needs "is it gone" reads `'withdrawn'`; a
   * caller that records queue state needs the other two apart, because
   * "delivered" and "unknown" are different rows.
   */
  cancelSteeredMessage(sessionKey: string, uuid: string): Promise<'withdrawn' | 'already-dequeued' | 'unreachable'>;
}

/**
 * What a running turn tells the host the moment the CLI's frame ARRIVES — not
 * when the stream's consumer gets to it. The consumer renders every frame
 * (Slack round-trips behind a shared rate limit) and can run many seconds
 * behind the CLI; these two facts must not wait for it.
 *
 * Both are called synchronously from the turn's frame loop: do no slow work
 * inline. A throw is dropped — a listener is never part of the turn.
 */
export interface SteerSignals {
  /** The CLI handed the steered message `uuid` to the model (its `command_lifecycle` `started`). */
  read(sessionKey: string, uuid: string): void;
  /**
   * A steer was refused while a `result` was in transit ({@link TurnInputChannel.holdPushes}),
   * that result did not end the turn, and the input takes messages again:
   * offer the refused ones once more.
   */
  inputReopened(sessionKey: string): void;
  /**
   * #1473 — the turn's verdict on the messages steered into it, the moment the control loop decides it: `consumed`
   * ran in the turn, `discarded` did not and goes back to the queue. The same verdict also travels down the stream
   * as the settlement frame, which the renderer may reach long after (or never, when it is stopped first): applying
   * both must come to the same as applying one.
   */
  settled?(sessionKey: string, verdict: { consumed: string[]; discarded: string[] }): void;
}

/**
 * Build the opening message of a streaming-input turn from the prompt text.
 *
 * `uuid` is the turn's attribution key: the CLI echoes it as the
 * `user_message_uuid` of the `result` that answers this message, which is how
 * the host tells that result apart from one the CLI emits for something else
 * (an orphan background-task notification drained on resume, #257).
 * Omitted → the message carries no uuid, as before.
 */
export function buildInitialUserMessage(
  prompt: string,
  uuid?: string,
  /** `.prd/47` — content blocks after the text (the turn's `audio` clips); none → the text alone, as before. */
  attachments?: ReadonlyArray<Record<string, unknown>>,
): SteerUserMessage {
  const content = attachments && attachments.length > 0 ? [{ type: 'text', text: prompt }, ...attachments] : prompt;
  const message: SteerUserMessage = {
    type: 'user',
    message: { role: 'user', content: content as never },
    parent_tool_use_id: null,
  };
  if (uuid) message.uuid = uuid as SteerUserMessage['uuid'];
  return message;
}

/**
 * The line every steered message opens with (SSOT 2026-11-06). The CLI hands
 * the messages queued between two tool calls to the model run together: "1234"
 * and "123435676" arrived as "1234123435676", and the agent read it as noise and
 * ignored both. With the header and the blank lines around it, each message
 * stands apart however they are joined, and reads as the user's instruction.
 */
export const STEER_MESSAGE_HEADER = '[User message sent while you were working — a separate instruction from the user]';

/** The user's words of a steered text — what {@link buildSteerUserMessage} framed, unframed; other text trimmed. */
export function unframeSteerText(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith(`${STEER_MESSAGE_HEADER}\n`)
    ? trimmed.slice(STEER_MESSAGE_HEADER.length + 1).trim()
    : trimmed;
}

/**
 * Build a steered user message.
 *
 * `shouldQuery` is deliberately left UNSET: absent means "this message drives a
 * turn" (sdk.d.ts:5176 — `false` would only append it to the transcript and
 * defer it to the next querying message, which is not what a user pressing
 * enter mid-turn means).
 *
 * The text is framed ({@link STEER_MESSAGE_HEADER}) for the model only: the
 * host records the user's own words (`followupSteerInstructions`).
 */
export function buildSteerUserMessage(input: SteerInput): SteerUserMessage {
  const content: Array<Record<string, unknown>> = [
    { type: 'text', text: `\n\n${STEER_MESSAGE_HEADER}\n${input.text}\n\n` },
  ];
  for (const image of input.images ?? []) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: image.mediaType, data: image.base64 },
    });
  }
  return {
    type: 'user',
    message: { role: 'user', content: content as never },
    parent_tool_use_id: null,
    uuid: input.uuid as SteerUserMessage['uuid'],
  };
}

/**
 * Single-consumer async queue handed to `query()` as its `prompt`.
 *
 * Single-consumer is not a limitation to work around: the only consumer is the
 * SDK transport for one turn. A second iterator would steal messages from the
 * CLI, so the class is used exactly once per turn and discarded with it.
 */
export class TurnInputChannel implements AsyncIterable<SteerUserMessage> {
  private readonly queue: SteerUserMessage[] = [];
  /**
   * Uuids of the messages pushed into this turn, in push order — the ledger the
   * host settles against on the turn's `result` (spec §6 item 6). The initial
   * message is never listed: it opened the turn rather than being steered into
   * it, so it has no queue item to settle.
   */
  private readonly pushed: string[] = [];
  private closed = false;
  private sealed = false;
  /** `result` frames the CLI has sent that the host has not processed yet ({@link holdPushes}). */
  private resultsInTransit = 0;
  /** A push was refused because of {@link resultsInTransit}, and {@link takeReopened} has not said so yet. */
  private refusedInTransit = false;
  /** Resolver of the promise a parked consumer is waiting on, if any. */
  private wake?: () => void;

  constructor(initial: SteerUserMessage) {
    this.queue.push(initial);
  }

  /** `true` once `close()` ran — pushes are refused from that point on. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Would {@link push} take a message right now? */
  get acceptsPushes(): boolean {
    return !this.closed && !this.sealed && this.resultsInTransit === 0;
  }

  /**
   * Enqueue a message for the running turn. Returns `false` when the channel is
   * already sealed or closed (the turn is settling / ended), or while a
   * `result` is in transit ({@link holdPushes}); the caller must then treat the
   * message as undelivered rather than assume the agent saw it.
   */
  push(message: SteerUserMessage): boolean {
    if (this.closed || this.sealed) return false;
    if (this.resultsInTransit > 0) {
      this.refusedInTransit = true;
      return false;
    }
    this.queue.push(message);
    const uuid = (message as { uuid?: unknown }).uuid;
    if (typeof uuid === 'string' && uuid.length > 0) {
      this.pushed.push(uuid);
    }
    this.release();
    return true;
  }

  /**
   * Enqueue a host-authored message that is NOT a steer (#1041): it is never
   * listed in {@link pushedUuids}, so steer settlement neither consumes nor
   * discards it. The caller owns its uuid and must not end the turn while it
   * is still queued. Same refusal rules as {@link push}.
   */
  pushUntracked(message: SteerUserMessage): boolean {
    if (this.closed || this.sealed) return false;
    this.queue.push(message);
    this.release();
    return true;
  }

  /**
   * The uuids accepted by {@link push}, in order. A copy: the caller settles
   * against this list (and may reorder/filter it) without editing the ledger.
   */
  pushedUuids(): string[] {
    return [...this.pushed];
  }

  /**
   * A `result` frame arrived from the CLI and the host has not processed it
   * yet: refuse pushes until it has ({@link releasePushes}).
   *
   * WHY: the CLI ended a turn with that frame. A message pushed now is not
   * folded into anything — the CLI starts a turn of its own for it — while the
   * host, when it gets to the result, settles against a `queued_turn_count`
   * written before the push existed: it reads the message as consumed, ends
   * the turn and closes the input, and the CLI is cut in the middle of the
   * answer nobody will read (incident 2026-11-12: the host ran 12 s behind
   * the CLI). Refused, the message stays queued and runs when the host has
   * caught up: as the next turn, or pushed again if this result does not end
   * the turn.
   *
   * Counted, not flagged: several results can be in transit at once.
   * Host-authored messages ({@link pushUntracked}) are not held — the host
   * sends them from the frame loop, which is not behind itself.
   */
  holdPushes(): void {
    this.resultsInTransit += 1;
  }

  /** The host processed one `result` ({@link holdPushes}). */
  releasePushes(): void {
    if (this.resultsInTransit > 0) this.resultsInTransit -= 1;
  }

  /**
   * Was a push refused in a gap that is over — the input takes messages again
   * ({@link acceptsPushes})? Answers `true` once per refusal; the caller then
   * says the input reopened. While another `result` is in transit, or once the
   * turn sealed or closed its input, the answer is `false` and the refusal is
   * kept: asked again after the next {@link releasePushes}, it is still there.
   */
  takeReopened(): boolean {
    if (!this.refusedInTransit || !this.acceptsPushes) return false;
    this.refusedInTransit = false;
    return true;
  }

  /**
   * Stop accepting new messages WITHOUT ending the stream.
   *
   * The host seals the channel at the turn's `result`, before it snapshots
   * {@link pushedUuids} for settlement: a push accepted while the settlement's
   * interrupt round-trip is in flight would never appear in that snapshot and
   * would be silently lost. A sealed push answers `false`, which the host
   * already handles as "not delivered — keep it queued".
   *
   * Sealing deliberately does NOT end the iterator (that is {@link close}'s
   * job): the CLI must still drain what is queued and must not see stdin close
   * before the settlement decides what to withdraw. Idempotent.
   */
  seal(): void {
    this.sealed = true;
  }

  /**
   * End the input stream. Already-queued messages are still delivered; the
   * iterator then completes, which is what lets the CLI child exit.
   * Idempotent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.release();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SteerUserMessage, void, unknown> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift() as SteerUserMessage;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  private release(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}
