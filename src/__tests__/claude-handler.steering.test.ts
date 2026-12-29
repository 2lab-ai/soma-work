/**
 * `ClaudeHandler` streaming-input turn + steering controls (user-steering WU1).
 *
 * The Slack turn used to call `query({ prompt: '<text>' })`, which is
 * single-prompt mode: the CLI exits after the turn and control requests
 * (interrupt / cancel_async_message) are unavailable (sdk.d.ts:2522-2536 —
 * "only supported when streaming input/output is used"). This suite pins the
 * switch to streaming input: the prompt is a `TurnInputChannel`, mid-turn
 * pushes reach the CLI before the turn's `result`, and the channel closes on
 * the `result` that answers the turn's opening message (attributed by the uuid
 * stamped on it, not by arriving first — #257, pinned in
 * `claude-handler.turn-attribution.test.ts`) so "one turn per query()" is
 * preserved.
 *
 * The SDK is mocked at the module boundary (same style as
 * `agent-runtime/__tests__/runner.test.ts`) together with the credential /
 * option-building collaborators, so no CLI child process is spawned.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: queryMock,
}));

vi.mock('../auth/llmux-reachable', () => ({ assertLlmuxAnswers: vi.fn(async () => {}) }));
vi.mock('../auth/llmux-tenant-keys', () => ({ ensureTenantKey: vi.fn(async () => null) }));
vi.mock('../auth/query-env-builder', () => ({ buildQueryEnv: () => ({ env: {} }) }));
vi.mock('../agent-runtime/claude-code/build-stream-options', () => ({
  buildStreamOptions: vi.fn(async () => ({
    options: { model: 'claude-test' },
    getStderrBuffer: () => '',
  })),
}));

import { buildStreamOptions } from '../agent-runtime/claude-code/build-stream-options';
import { STEER_SETTLEMENT_SUBTYPE } from '../agent-runtime/steer-settlement';
import { STEER_MESSAGE_HEADER } from '../agent-runtime/turn-input-channel';
import { ClaudeHandler, STEER_SETTLEMENT_BOUND_MS } from '../claude-handler';
import { Logger } from '../logger';
import type { McpManager } from '../mcp-manager';
import { asSdkQuery } from '../test-utils/fake-sdk-query';

const SESSION_KEY = 'C123:1700000000.1';
// A turn runs only under an execution context (#597): these turns are Slack turns.
const TEST_SLACK_CONTEXT = { user: 'U_TEST', channel: 'C123', threadTs: '1700000000.1' } as never;

interface FakeQuery {
  received: unknown[];
  interrupt: ReturnType<typeof vi.fn>;
  cancelAsyncMessage: ReturnType<typeof vi.fn>;
  releaseSteerGate(): void;
  inputEnded: boolean;
}

let fake: FakeQuery;

/**
 * The uuid the host stamped on the turn's opening send (`received[0]`). The
 * real CLI echoes it as `user_message_uuid` on the result that answers that
 * send, and the handler ends the turn only on such a result (#257) — a fake
 * result without the echo would be skipped as answering something else.
 */
function openingUuidOf(received: unknown[]): unknown {
  return (received[0] as { uuid?: unknown } | undefined)?.uuid;
}

/**
 * Install a fake `query()` that behaves like a streaming-input session:
 * it reads one input message, replies, parks on a gate the test opens after
 * steering, reads the injected message, then emits the turn `result`.
 */
function installFakeQuery(): void {
  queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const received: unknown[] = [];
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const inputs = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();

    const gen = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
      received.push((await inputs.next()).value);
      yield { type: 'assistant', message: { model: 'claude-test', content: [{ type: 'text', text: 'ack' }] } };
      await gate;
      received.push((await inputs.next()).value);
      yield {
        type: 'result',
        subtype: 'success',
        result: 'done',
        duration_ms: 1,
        is_error: false,
        num_turns: 1,
        stop_reason: 'end_turn',
        user_message_uuid: openingUuidOf(received),
      };
      // The turn is over: the handler must have closed the channel, so this
      // read completes instead of hanging the CLI forever.
      fake.inputEnded = (await inputs.next()).done === true;
    })();

    fake = {
      received,
      interrupt: vi.fn(async () => ({ still_queued: ['q-1'], cancelled: [] })),
      cancelAsyncMessage: vi.fn(async () => true),
      releaseSteerGate: () => openGate(),
      inputEnded: false,
    };
    return asSdkQuery(gen, {
      interrupt: fake.interrupt,
      cancelAsyncMessage: fake.cancelAsyncMessage,
    });
  });
}

/**
 * Install a fake `query()` for the settlement path: it replies, parks on the
 * gate (the test steers here), then emits a `result` carrying the given
 * `queued_turn_count`. `interrupt` is whatever the case needs.
 *
 * `capabilities` lands on the `system`/`init` frame exactly where the CLI
 * advertises it (sdk.d.ts:5000) — that is the handler's feature-detection point
 * for `interrupt_cancel_queued_v1`. `resultOverrides` patches the result frame
 * (error subtype, `terminal_reason`), and `resultCount` replays it, which is how
 * a second `result` reaches the settlement path. `reinitWithoutCapabilities`
 * replays a bare `system`/`init` mid-turn (a session can re-announce itself),
 * which is how a frame that carries no `capabilities` reaches the read.
 */
function installSettlementQuery(opts: {
  queuedTurnCount?: number;
  interrupt: ReturnType<typeof vi.fn>;
  capabilities?: string[];
  resultOverrides?: Record<string, unknown>;
  resultCount?: number;
  reinitWithoutCapabilities?: boolean;
}): void {
  queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const received: unknown[] = [];
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const inputs = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();

    const gen = (async function* () {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        model: 'claude-test',
        tools: [],
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
      };
      received.push((await inputs.next()).value);
      yield { type: 'assistant', message: { model: 'claude-test', content: [{ type: 'text', text: 'ack' }] } };
      if (opts.reinitWithoutCapabilities) {
        yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
      }
      await gate;
      for (let emitted = 0; emitted < (opts.resultCount ?? 1); emitted++) {
        yield {
          type: 'result',
          subtype: 'success',
          result: 'done',
          duration_ms: 1,
          is_error: false,
          num_turns: 1,
          stop_reason: 'end_turn',
          queued_turn_count: opts.queuedTurnCount,
          session_id: 'sess-1',
          uuid: 'result-frame-uuid',
          user_message_uuid: openingUuidOf(received),
          ...opts.resultOverrides,
        };
      }
    })();

    fake = {
      received,
      interrupt: opts.interrupt,
      cancelAsyncMessage: vi.fn(async () => true),
      releaseSteerGate: () => openGate(),
      inputEnded: false,
    };
    return asSdkQuery(gen, {
      interrupt: fake.interrupt,
      cancelAsyncMessage: fake.cancelAsyncMessage,
    });
  });
}

function newHandler(): ClaudeHandler {
  return new ClaudeHandler({ getPluginManager: () => null } as unknown as McpManager);
}

/** Drive a turn to its result, steering `uuids` in while it runs. */
async function runSteeredTurn(uuids: string[]): Promise<unknown[]> {
  const handler = newHandler();
  const it = handler
    .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
    [Symbol.asyncIterator]();

  const frames: unknown[] = [];
  frames.push((await it.next()).value); // init
  frames.push((await it.next()).value); // assistant
  for (const uuid of uuids) {
    expect(handler.steerTurn(SESSION_KEY, { uuid, text: `steer ${uuid}` })).toBe(true);
  }
  fake.releaseSteerGate();

  for (;;) {
    const next = await it.next();
    if (next.done) break;
    frames.push(next.value);
  }
  return frames;
}

describe('ClaudeHandler streaming-input turn (user-steering WU1)', () => {
  beforeEach(() => {
    queryMock.mockReset();
    installFakeQuery();
  });

  it('passes an AsyncIterable prompt whose first message is the user text', async () => {
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    await it.next(); // init
    await it.next(); // assistant

    const arg = queryMock.mock.calls[0][0];
    expect(typeof arg.prompt).not.toBe('string');
    expect(typeof (arg.prompt as any)[Symbol.asyncIterator]).toBe('function');
    expect(fake.received[0]).toMatchObject({
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'hello there' },
    });

    fake.releaseSteerGate();
    await it.return?.(undefined);
  });

  it('steerTurn injects a uuid-stamped user message the CLI receives before the result', async () => {
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    await it.next();
    await it.next();

    expect(
      handler.steerTurn(SESSION_KEY, {
        uuid: 'u-steer-1',
        text: 'actually, do X',
        images: [{ mediaType: 'image/png', base64: 'AAAA' }],
      }),
    ).toBe(true);
    fake.releaseSteerGate();

    // A turn with pushed sends settles them first: one synthetic frame, then
    // the result (see the settlement suite below).
    const settlement = await it.next();
    expect((settlement.value as { subtype: string }).subtype).toBe('steer_settlement');
    const result = await it.next();
    expect((result.value as { type: string }).type).toBe('result');
    expect(fake.received[1]).toMatchObject({
      type: 'user',
      uuid: 'u-steer-1',
      parent_tool_use_id: null,
    });
    const content = (fake.received[1] as any).message.content;
    expect(content).toEqual([
      { type: 'text', text: `\n\n${STEER_MESSAGE_HEADER}\nactually, do X\n\n` },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ]);
    // `shouldQuery` unset means "run a turn for this message".
    expect((fake.received[1] as any).shouldQuery).toBeUndefined();

    await it.next();
  });

  it('closes the input channel on the result frame and forgets the turn afterwards', async () => {
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    await it.next();
    await it.next();
    handler.steerTurn(SESSION_KEY, { uuid: 'u-1', text: 'more' });
    fake.releaseSteerGate();
    await it.next(); // steer_settlement
    await it.next(); // result
    expect((await it.next()).done).toBe(true);

    expect(fake.inputEnded).toBe(true);
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-2', text: 'too late' })).toBe(false);
    // #881 B1 — the push time of a send outlives its turn (the turn end reads it after the stream closes); a refused
    // push records nothing.
    expect(typeof handler.steerPushedAt('u-1')).toBe('number');
    expect(handler.steerPushedAt('u-2')).toBeUndefined();
    expect(await handler.interruptTurn(SESSION_KEY)).toBeUndefined();
  });

  it('interruptTurn calls Query.interrupt() and returns the receipt without aborting', async () => {
    const handler = newHandler();
    const abortController = new AbortController();
    const it = handler
      .streamQuery('hello there', undefined, abortController, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    await it.next();
    await it.next();

    const receipt = await handler.interruptTurn(SESSION_KEY);
    expect(fake.interrupt).toHaveBeenCalledTimes(1);
    expect(receipt).toEqual({ stillQueued: ['q-1'], cancelled: [] });
    expect(abortController.signal.aborted).toBe(false);

    fake.releaseSteerGate();
    await it.return?.(undefined);
  });

  it('cancelSteeredMessage reports `withdrawn` when the SDK took the message back', async () => {
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    await it.next();
    await it.next();

    expect(await handler.cancelSteeredMessage(SESSION_KEY, 'u-1')).toBe('withdrawn');
    expect(fake.cancelAsyncMessage).toHaveBeenCalledWith('u-1');

    fake.releaseSteerGate();
    await it.return?.(undefined);
  });

  /**
   * The SDK's `false` is a FACT about the message ("it already left my queue"),
   * not a failure — the caller has to record consumption, not a failed cancel.
   */
  it('cancelSteeredMessage reports `already-dequeued` when the SDK refused to withdraw', async () => {
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    await it.next();
    await it.next();
    fake.cancelAsyncMessage.mockResolvedValueOnce(false);

    expect(await handler.cancelSteeredMessage(SESSION_KEY, 'u-1')).toBe('already-dequeued');

    fake.releaseSteerGate();
    await it.return?.(undefined);
  });

  it('cancelSteeredMessage reports `unreachable` when no turn is running for the key', async () => {
    const handler = newHandler();

    expect(await handler.cancelSteeredMessage('no-such-key', 'u-1')).toBe('unreachable');
  });

  /**
   * A runtime without `cancelAsyncMessage` never SAW the request, so the caller
   * must not read it as "the model has it" — that would resolve an item nobody
   * delivered.
   */
  it('cancelSteeredMessage reports `unreachable` when the runtime has no cancelAsyncMessage', async () => {
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const inputs = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
        await inputs.next();
        yield { type: 'assistant', message: { model: 'claude-test', content: [{ type: 'text', text: 'ack' }] } };
        await new Promise<void>(() => {});
      })();
      return asSdkQuery(gen, { interrupt: vi.fn(async () => undefined) });
    });

    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    await it.next();
    await it.next();

    expect(await handler.cancelSteeredMessage(SESSION_KEY, 'u-1')).toBe('unreachable');

    await it.return?.(undefined);
  });

  /**
   * #962 — the timing the host's refused-steer retry (#956) depends on, through
   * the real handler and the neutral stream the executor consumes: a push is
   * refused while the turn's query has not started (the host's dispatch slot is
   * already held then), and it is accepted by the time the stream yields its
   * first event — the event `StreamExecutor` reports as `onTurnReachedModel`.
   */
  it('refuses a push until the turn’s query starts, and takes one at the first event of the stream', async () => {
    const handler = newHandler();
    const events = handler
      .streamAgentEvents('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    // Nothing has run: no query, so no input channel to push into.
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-early', text: 'too early' })).toBe(false);

    const first = await events.next();
    expect(first.done).toBe(false);
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-open', text: 'now' })).toBe(true);

    fake.releaseSteerGate();
    for (;;) if ((await events.next()).done) break;
    expect(fake.received.map((m) => (m as { uuid?: unknown }).uuid)).toContain('u-open');
    expect(fake.received.map((m) => (m as { uuid?: unknown }).uuid)).not.toContain('u-early');
  });

  it('liveTurnProject: the project the running turn was started for; null for an ordinary one; undefined with none', async () => {
    const handler = newHandler();
    expect(handler.liveTurnProject(SESSION_KEY)).toBeUndefined();
    for (const projectId of [undefined, 'p-1']) {
      vi.mocked(buildStreamOptions).mockResolvedValueOnce({
        options: { model: 'claude-test' },
        getStderrBuffer: () => '',
        projectId,
      });
      const events = handler
        .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
        [Symbol.asyncIterator]();
      await events.next();
      expect(handler.liveTurnProject(SESSION_KEY)).toBe(projectId ?? null);
      handler.steerTurn(SESSION_KEY, { uuid: 'u-more', text: 'more' });
      fake.releaseSteerGate();
      for (;;) if ((await events.next()).done) break;
      expect(handler.liveTurnProject(SESSION_KEY)).toBeUndefined();
    }
  });

  /**
   * #1533 (review R4 of #1553) — who the running turn runs as: the person its options were built for (the main MCP
   * policy's user, a node card's speaker), or null when nobody known said it (`slackContext.actorUnknown`, set on node
   * cards only); undefined while no turn runs. The host lets only that same person's words join a node card's turn.
   */
  it('liveTurnSpeaker: the person the running turn runs as; null when nobody known said it; undefined with none', async () => {
    const handler = newHandler();
    expect(handler.liveTurnSpeaker(SESSION_KEY)).toBeUndefined();
    const known = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    await known.next();
    expect(handler.liveTurnSpeaker(SESSION_KEY)).toBe('U_TEST');
    // The fake CLI reads one steered message before it ends its turn.
    handler.steerTurn(SESSION_KEY, { uuid: 'u-known', text: 'more' });
    fake.releaseSteerGate();
    for (;;) if ((await known.next()).done) break;
    expect(handler.liveTurnSpeaker(SESSION_KEY)).toBeUndefined();

    const unknown = handler
      .streamQuery(
        'hello there',
        undefined,
        undefined,
        undefined,
        { ...(TEST_SLACK_CONTEXT as object), actorUnknown: true } as never,
        SESSION_KEY,
      )
      [Symbol.asyncIterator]();
    await unknown.next();
    expect(handler.liveTurnSpeaker(SESSION_KEY)).toBeNull();
    handler.steerTurn(SESSION_KEY, { uuid: 'u-unknown', text: 'more' });
    fake.releaseSteerGate();
    for (;;) if ((await unknown.next()).done) break;
  });

  it('steerTurn is false for an unknown session key', () => {
    const handler = newHandler();
    expect(handler.steerTurn('nobody', { uuid: 'u-1', text: 'x' })).toBe(false);
  });

  /**
   * A turn is registered for steering ONLY under the key the host passed. The
   * old `channel:threadTs` fallback minted a key in a format no host caller can
   * address (host keys are `work:<channel>:<thread>`, `src/session-identity.ts`)
   * — it could never be steered, but it did keep an entry alive under a key
   * nobody would ever delete by. No key, no registration.
   */
  it('does not register a turn for steering when the caller passes no session key', async () => {
    const handler = newHandler();
    const slackContext = { channel: 'C123', threadTs: '1700000000.1', user: 'U1' };
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, slackContext as never)
      [Symbol.asyncIterator]();

    await it.next();
    await it.next();

    expect(handler.steerTurn('C123:1700000000.1', { uuid: 'u-1', text: 'x' })).toBe(false);
    expect(await handler.interruptTurn('C123:1700000000.1')).toBeUndefined();
    expect(fake.interrupt).not.toHaveBeenCalled();

    fake.releaseSteerGate();
    await it.return?.(undefined);
  });

  it('streamAgentEvents surfaces steer_lifecycle through the neutral stream', async () => {
    // The CLI echoes the uuid the host stamped on the opening send — on the
    // turn's first reply frame and on its result — so the fake reads that uuid
    // off the prompt channel instead of inventing one.
    let openingUuid: unknown;
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const inputs = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      const gen = (async function* () {
        openingUuid = ((await inputs.next()).value as { uuid?: unknown }).uuid;
        yield { type: 'system', subtype: 'init', session_id: 'sess-2', model: 'claude-test', tools: [] };
        yield {
          type: 'assistant',
          user_message_uuid: openingUuid,
          message: { model: 'claude-test', content: [{ type: 'text', text: 'on it' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'done',
          user_message_uuid: openingUuid,
          duration_ms: 1,
          is_error: false,
          num_turns: 1,
          stop_reason: 'end_turn',
        };
      })();
      return asSdkQuery(gen, { interrupt: vi.fn(), cancelAsyncMessage: vi.fn() });
    });

    const info = vi.spyOn(Logger.prototype, 'info').mockImplementation(() => {});
    try {
      const handler = newHandler();
      const events = [];
      for await (const e of handler.streamAgentEvents(
        'hello',
        undefined,
        undefined,
        undefined,
        TEST_SLACK_CONTEXT,
        SESSION_KEY,
      )) {
        events.push(e);
      }

      // Only `started`: nothing was pushed into this turn, so there is no
      // settlement frame — and the result's echoed uuid no longer fabricates a
      // `completed` (it names the send that started the turn, not a steered one).
      expect(typeof openingUuid).toBe('string');
      expect(events.filter((e) => e.type === 'steer_lifecycle')).toEqual([
        { type: 'steer_lifecycle', uuid: openingUuid, phase: 'started' },
      ]);
      // The echoed opening uuid attributes the result to this turn: it ends the
      // turn exactly once and is never skipped as someone else's.
      expect(events.filter((e) => e.type === 'result')).toHaveLength(1);
      expect(info).not.toHaveBeenCalledWith('Skipping a result that does not answer this turn', expect.anything());
    } finally {
      info.mockRestore();
    }
  });
});

/**
 * Settlement of steered sends (spec §6 item 6).
 *
 * SDK 0.3.251 reports no per-frame consumption signal for a mid-turn send, so
 * "did the turn actually eat it?" is decided at the `result` frame:
 * `queued_turn_count` (sdk.d.ts:4795/4849) counts pushed sends the CLI has NOT
 * folded into this turn. >0 → interrupt and read the receipt; the survivors
 * (`still_queued` ∪ `cancelled`) are the unconsumed ones. The handler publishes
 * the verdict as ONE synthetic `system/steer_settlement` frame emitted just
 * before the result, so the mapper stays a pure function of the stream.
 */
/**
 * A scripted CLI for the arrival tests: the test says when each frame is sent
 * (`send`), reads what the host pushed (`inputs`), and ends the stream (`end`).
 * Unlike the gated fakes above, nothing here depends on when the consumer asks
 * for a frame — which is the point: the host must act on some frames when they
 * ARRIVE, however far behind the consumer is.
 */
interface ScriptedCli {
  send(frame: Record<string, unknown>): void;
  /**
   * Run `act` when the host reads past the frame sent before it: synchronously, inside the read-ahead's next read —
   * after that frame's arrival (a `result` is in transit from there), before the turn loop has handled it.
   */
  during(act: () => void): void;
  end(): void;
  /** The next message the host put on the turn's input (the opening one first). */
  nextInput(): Promise<{ uuid?: string } | undefined>;
}

function installScriptedCli(): ScriptedCli {
  const outbox: Array<Record<string, unknown> | (() => void) | null> = [];
  let wake: (() => void) | undefined;
  let inputs: AsyncIterator<unknown> | undefined;
  queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    inputs = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      for (;;) {
        while (outbox.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const frame = outbox.shift();
        if (frame === null || frame === undefined) return;
        if (typeof frame === 'function') {
          frame();
          continue;
        }
        yield frame;
      }
    })();
    return asSdkQuery(gen, {
      interrupt: vi.fn(async () => ({ still_queued: [], cancelled: [] })),
      cancelAsyncMessage: vi.fn(async () => false),
    });
  });
  const put = (frame: Record<string, unknown> | (() => void) | null) => {
    outbox.push(frame);
    const w = wake;
    wake = undefined;
    w?.();
  };
  return {
    send: (frame) => put(frame),
    during: (act) => put(act),
    end: () => put(null),
    nextInput: async () => (await inputs?.next())?.value as { uuid?: string } | undefined,
  };
}

/** Let everything already scheduled run: the read-ahead takes what the CLI has sent. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const INIT = { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-test', tools: [] };
const REPLY = { type: 'assistant', message: { model: 'claude-test', content: [{ type: 'text', text: 'ack' }] } };
const resultFor = (uuid: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  result: 'done',
  duration_ms: 1,
  is_error: false,
  num_turns: 1,
  stop_reason: 'end_turn',
  session_id: 'sess-1',
  user_message_uuid: uuid,
  ...extra,
});

/**
 * What must not wait for the consumer (2026-11-12). The consumer of a turn's
 * stream renders every frame — Slack round-trips behind a rate limit all
 * sessions share — and ran 12 s behind the CLI. In that gap a steered row said
 * "waiting" while the model was answering it, `Send now` killed the turn that
 * was running that very message, and a message pushed after the CLI had
 * already ended the turn opened one the host then cut.
 */
describe('ClaudeHandler acts on a frame when it arrives, not when the consumer reads it', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it('reports a steered message as read the moment the CLI hands it to the model', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    const read = vi.fn();
    handler.setSteerSignals({ read, inputReopened: vi.fn() });
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    cli.send(INIT);
    await it.next(); // init — the consumer reads nothing more until the end of this test
    const opening = await cli.nextInput();
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-steer-1', text: 'also do Y' })).toBe(true);

    // The CLI reports its own opening message the same way: that is no steer.
    cli.send({ type: 'command_lifecycle', command_uuid: opening?.uuid, state: 'started' });
    cli.send(REPLY);
    cli.send({ type: 'command_lifecycle', command_uuid: 'u-steer-1', state: 'queued' });
    await settle();
    expect(read).not.toHaveBeenCalled();

    cli.send({ type: 'command_lifecycle', command_uuid: 'u-steer-1', state: 'started' });
    await settle();
    // Four frames are waiting for the consumer; the read is already reported.
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(SESSION_KEY, 'u-steer-1');

    cli.send(resultFor(opening?.uuid));
    cli.end();
    const rest: unknown[] = [];
    for (let next = await it.next(); !next.done; next = await it.next()) rest.push(next.value);
    // The consumer still gets every frame, in order — the lifecycle frames too.
    expect(rest.map((frame) => (frame as { type: string }).type)).toEqual([
      'command_lifecycle',
      'assistant',
      'command_lifecycle',
      'command_lifecycle',
      'system', // the steer settlement
      'result',
    ]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a listener that throws does not break the turn', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    handler.setSteerSignals({
      read: () => {
        throw new Error('listener fault');
      },
      inputReopened: vi.fn(),
    });
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    cli.send(INIT);
    await it.next();
    const opening = await cli.nextInput();
    handler.steerTurn(SESSION_KEY, { uuid: 'u-steer-1', text: 'also do Y' });
    cli.send({ type: 'command_lifecycle', command_uuid: 'u-steer-1', state: 'started' });
    cli.send(resultFor(opening?.uuid));
    cli.end();
    const types: string[] = [];
    for (let next = await it.next(); !next.done; next = await it.next()) {
      types.push((next.value as { type: string }).type);
    }
    expect(types).toEqual(['command_lifecycle', 'system', 'result']);
  });

  it('refuses a steer once the result of the turn has arrived, though the consumer has not read it', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    const inputReopened = vi.fn();
    handler.setSteerSignals({ read: vi.fn(), inputReopened });
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    cli.send(INIT);
    await it.next(); // init
    const opening = await cli.nextInput();
    cli.send(REPLY);
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-early', text: 'in time' })).toBe(true);

    cli.send(resultFor(opening?.uuid));
    await settle();
    // The CLI ended the turn; the consumer is still on the reply.
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-late', text: 'too late for this turn' })).toBe(false);
    expect(handler.steerPushedAt('u-late')).toBeUndefined();

    cli.end();
    const rest: Array<Record<string, unknown>> = [];
    for (let next = await it.next(); !next.done; next = await it.next()) {
      rest.push(next.value as Record<string, unknown>);
    }
    // The refused message is in no verdict: it was never this turn's.
    const settlement = rest.find((frame) => frame.subtype === STEER_SETTLEMENT_SUBTYPE);
    expect(settlement).toMatchObject({ consumed: ['u-early'], discarded: [] });
    // The turn ended: nothing reopened.
    expect(inputReopened).not.toHaveBeenCalled();
  });

  // #1473 — the verdict on the steered messages is the host's the moment the loop decides it, not when the consumer
  // reads the settlement frame (it can sit behind Slack's line for as long as the renderer is behind).
  it('tells the host its verdict on the steered messages when the loop settles them, before the consumer reads it', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    const settled = vi.fn();
    handler.setSteerSignals({ read: vi.fn(), inputReopened: vi.fn(), settled });
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    cli.send(INIT);
    await it.next(); // init — and nothing more until the end
    const opening = await cli.nextInput();
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-early', text: 'in time' })).toBe(true);

    cli.send(resultFor(opening?.uuid));
    cli.end();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(settled).toHaveBeenCalledWith(SESSION_KEY, { consumed: ['u-early'], discarded: [] });

    const rest: Array<Record<string, unknown>> = [];
    for (let next = await it.next(); !next.done; next = await it.next())
      rest.push(next.value as Record<string, unknown>);
    expect(rest.find((frame) => frame.subtype === STEER_SETTLEMENT_SUBTYPE)).toMatchObject({ consumed: ['u-early'] });
    expect(settled).toHaveBeenCalledTimes(1); // told once
  });

  // #1473 round 1 (astra): a reader that stops while the turn is still being prepared (auth, options) starts no CLI.
  it('starts no query when the consumer stops before the turn was prepared', async () => {
    installScriptedCli();
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    const first = it.next(); // the loop starts preparing
    await it.return(undefined);
    expect((await first).done).toBe(true);
    expect(queryMock).not.toHaveBeenCalled();
  });

  // #1473 — a consumer that stops reading (the turn aborted, the renderer gone) does not leave the loop waiting on a
  // silent CLI: the run is abandoned — the input closes and the query ends — and the stop returns now.
  it('ends the loop at once when the consumer stops while the CLI is silent', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    cli.send(INIT);
    await it.next();
    await cli.nextInput();
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-1', text: 'while it runs' })).toBe(true);

    const stopped = await Promise.race([
      it.return(undefined).then(() => 'stopped'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 2_000)),
    ]);

    expect(stopped).toBe('stopped');
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-2', text: 'after the stop' })).toBe(false);
    expect((await it.next()).done).toBe(true);
  });

  // #1473 — the loop runs ahead of the renderer: a result that does not end the turn is handled when it arrives, not
  // when the consumer reads it. The consumer here reads nothing past `init` until the turn is over.
  it('takes steers again after a result that does not end the turn, and says the input reopened — the consumer reading nothing', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    const inputReopened = vi.fn();
    handler.setSteerSignals({ read: vi.fn(), inputReopened });
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    cli.send(INIT);
    await it.next(); // init
    const opening = await cli.nextInput();
    // A result for something else (an orphan notification drained on resume,
    // #257): it does not answer this turn, so the turn goes on.
    let inTransit: boolean | undefined;
    cli.send(resultFor('someone-elses-uuid'));
    cli.during(() => {
      // The result arrived; the loop has not handled it: a steer now is refused (PR #1227).
      inTransit = handler.steerTurn(SESSION_KEY, { uuid: 'u-1', text: 'do Y' });
    });
    await settle();
    expect(inTransit).toBe(false);
    // The loop handled it with no `next()` from the consumer: the input took messages again, and said so.
    expect(inputReopened).toHaveBeenCalledTimes(1);
    expect(inputReopened).toHaveBeenCalledWith(SESSION_KEY);
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-1', text: 'do Y' })).toBe(true);

    cli.send(resultFor(opening?.uuid));
    cli.end();
    // The skipped result never reaches the consumer; the settlement and the turn's result do.
    expect(((await it.next()).value as { subtype: string }).subtype).toBe(STEER_SETTLEMENT_SUBTYPE);
    expect(((await it.next()).value as { type: string }).type).toBe('result');
    expect((await it.next()).done).toBe(true);
  });

  // PR #1227 review: two results in a row that both leave the turn open (a held turn's tail). Whichever way the second
  // one's arrival and the first one's handling interleave, the steer refused while the first was in transit is offered
  // again exactly once — and, #1473, with no consumer reading.
  it('still says the input reopened, once, when a second result follows the first', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    const inputReopened = vi.fn();
    handler.setSteerSignals({ read: vi.fn(), inputReopened });
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    cli.send(INIT);
    await it.next();
    const opening = await cli.nextInput();
    let inTransit: boolean | undefined;
    cli.send(resultFor('someone-elses-uuid'));
    cli.during(() => {
      inTransit = handler.steerTurn(SESSION_KEY, { uuid: 'u-1', text: 'do Y' });
    });
    cli.send(resultFor('another-uuid'));
    await settle();
    expect(inTransit).toBe(false);
    expect(inputReopened).toHaveBeenCalledTimes(1);
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-1', text: 'do Y' })).toBe(true);

    cli.send(resultFor(opening?.uuid));
    cli.end();
    expect(((await it.next()).value as { subtype: string }).subtype).toBe(STEER_SETTLEMENT_SUBTYPE);
    await it.next();
    expect((await it.next()).done).toBe(true);
  });

  // PR #1227 review: the SDK's `Query` is not its own iterator. `for await` over it reads an inner generator, and
  // ending THAT one waits for the read it is parked in; only the query's own `return()` closes the CLI first. The
  // fakes above cannot tell the two apart (a generator is its own iterator), so this one keeps them apart.
  it('ends the turn through the query’s own return(), which answers while a read is parked', async () => {
    let endRead: (r: IteratorResult<unknown>) => void = () => {};
    const frames: unknown[] = [INIT];
    const innerReturn = vi.fn(() => new Promise<IteratorResult<unknown>>(() => {})); // waits for the read: never
    const inner = {
      next: () =>
        frames.length > 0
          ? Promise.resolve({ done: false as const, value: frames.shift() })
          : new Promise<IteratorResult<unknown>>((resolve) => {
              endRead = resolve;
            }),
      return: innerReturn,
    };
    let cleanedUp = false;
    const queryReturn = vi.fn(async () => {
      await settle(); // the SDK's cleanup: the CLI is closed and its exit awaited
      cleanedUp = true;
      endRead({ done: true, value: undefined });
      return { done: true as const, value: undefined };
    });
    queryMock.mockImplementation(() => ({
      [Symbol.asyncIterator]: () => inner,
      next: inner.next,
      return: queryReturn,
      interrupt: vi.fn(),
      cancelAsyncMessage: vi.fn(),
    }));
    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    await it.next(); // init; the read-ahead is parked in the next read

    await it.return?.(undefined); // the consumer leaves
    expect(queryReturn).toHaveBeenCalledTimes(1);
    expect(innerReturn).not.toHaveBeenCalled();
    // Leaving waited for the query's cleanup.
    expect(cleanedUp).toBe(true);
    expect(handler.steerTurn(SESSION_KEY, { uuid: 'u-late', text: 'too late' })).toBe(false);
  });

  it('says nothing about the input when no steer was refused in the gap', async () => {
    const cli = installScriptedCli();
    const handler = newHandler();
    const inputReopened = vi.fn();
    handler.setSteerSignals({ read: vi.fn(), inputReopened });
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    cli.send(INIT);
    await it.next();
    const opening = await cli.nextInput();
    cli.send(resultFor('someone-elses-uuid'));
    const parked = it.next();
    await settle();
    expect(inputReopened).not.toHaveBeenCalled();
    cli.send(resultFor(opening?.uuid));
    cli.end();
    expect(((await parked).value as { type: string }).type).toBe('result');
  });
});

describe('ClaudeHandler steer settlement (spec §6 item 6)', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it('interrupts on queued_turn_count > 0 and settles survivors as discarded', async () => {
    // The receipt accounts for the whole backlog here (1 leftover = 1 survivor
    // listed), which is what lets the other pushed send be called consumed. The
    // under-accounted case is its own test below.
    const interrupt = vi.fn(async () => ({ still_queued: ['u2'], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(4); // init, assistant, settlement, result
    expect(frames[2]).toMatchObject({
      type: 'system',
      subtype: 'steer_settlement',
      consumed: ['u1'],
      discarded: ['u2'],
      session_id: 'sess-1',
      uuid: 'result-frame-uuid',
    });
    expect(frames[3]).toMatchObject({ type: 'result', subtype: 'success' });
  });

  it('counts cancelled uuids as unconsumed too', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: ['u1'] }));
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(frames[2]).toMatchObject({ consumed: ['u2'], discarded: ['u1'] });
  });

  it('cancels every survivor the interrupt did not already cancel, and still discards all of them', async () => {
    // Without the `interrupt_cancel_queued_v1` capability the interrupt cannot
    // sweep the queue, so survivors listed under `still_queued` WILL run as
    // extra turns unless withdrawn one by one. Withdrawal is best-effort: the
    // verdict stays `discarded` either way, because the host requeues a
    // discarded item while a failed cancel only risks a double-run bounded by
    // the process teardown after `result`.
    const interrupt = vi.fn(async () => ({ still_queued: ['u1', 'u2'], cancelled: ['u2'] }));
    installSettlementQuery({ queuedTurnCount: 2, interrupt });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(fake.cancelAsyncMessage).toHaveBeenCalledTimes(1);
    expect(fake.cancelAsyncMessage).toHaveBeenCalledWith('u1');
    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1', 'u2'] });
  });

  it('keeps a survivor discarded when its cancel attempt throws', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: ['u1'], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const handler = newHandler();
    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    await it.next();
    await it.next();
    fake.cancelAsyncMessage.mockImplementation(async () => {
      throw new Error('control request failed');
    });
    handler.steerTurn(SESSION_KEY, { uuid: 'u1', text: 'a' });
    handler.steerTurn(SESSION_KEY, { uuid: 'u2', text: 'b' });
    fake.releaseSteerGate();
    const settlement = await it.next();

    expect(fake.cancelAsyncMessage).toHaveBeenCalledWith('u1');
    expect(settlement.value).toMatchObject({ consumed: ['u2'], discarded: ['u1'] });
    await it.next();
  });

  it('settles every pushed send as consumed without interrupting when queued_turn_count is 0', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 0, interrupt });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(interrupt).not.toHaveBeenCalled();
    expect(frames[2]).toMatchObject({ consumed: ['u1', 'u2'], discarded: [] });
  });

  it('treats an absent queued_turn_count on a HEALTHY result as "nothing left queued"', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: undefined, interrupt });

    const frames = await runSteeredTurn(['u1']);

    expect(interrupt).not.toHaveBeenCalled();
    expect(frames[2]).toMatchObject({ consumed: ['u1'], discarded: [] });
  });

  /**
   * M3 — `queued_turn_count` 0/absent is only evidence of consumption on a turn
   * that ENDED WELL. sdk.d.ts:4793/4847: 0 also means "the session is ending
   * (end_session or a shutdown latched mid-turn discards the backlog)" and the
   * field is "absent on fatal startup results". Reading either as consumption
   * resolves a user message that never ran — the one loss this feature may not
   * have — so anything but a clean success discards.
   */
  it('discards every pushed send when the result is an error, absent count or not', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: [] }));
    installSettlementQuery({
      queuedTurnCount: undefined,
      interrupt,
      resultOverrides: { subtype: 'error_during_execution', is_error: true },
    });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1', 'u2'] });
  });

  /**
   * M3 (cont.) — the health gate outranks the count. `queued_turn_count > 0` is
   * a leftover count, NOT a certificate that the rest ran: an errored result can
   * carry one too, and reading it as "backlog minus survivors = consumed" would
   * mark folded sends consumed on a turn that produced nothing. The receipt that
   * would name the survivors is worthless on a dead turn (the interrupt targets
   * a CLI that is already tearing down), so an unhealthy result short-circuits
   * to "discard everything" without spending a control round-trip.
   */
  it('discards every pushed send when an ERRORED result still reports queued_turn_count > 0', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: ['u2'], cancelled: [] }));
    installSettlementQuery({
      queuedTurnCount: 1,
      interrupt,
      resultOverrides: { subtype: 'error_during_execution', is_error: true },
    });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(interrupt).not.toHaveBeenCalled();
    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1', 'u2'] });
  });

  it('discards every pushed send when a terminated result still reports queued_turn_count > 0', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: ['u2'], cancelled: [] }));
    installSettlementQuery({
      queuedTurnCount: 1,
      interrupt,
      resultOverrides: { terminal_reason: 'api_error' },
    });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(interrupt).not.toHaveBeenCalled();
    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1', 'u2'] });
  });

  it('discards every pushed send when queued_turn_count is 0 but the session is shutting down', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: [] }));
    installSettlementQuery({
      queuedTurnCount: 0,
      interrupt,
      resultOverrides: { terminal_reason: 'blocking_limit' },
    });

    const frames = await runSteeredTurn(['u1']);

    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1'] });
  });

  /**
   * M1 — after the result, a plain interrupt loses the drain race: a send already
   * promoted to the imminent turn is NOT listed under `still_queued`
   * (sdk.d.ts:3942). `queued_turn_count` counted the backlog at result time, so
   * when the receipt accounts for fewer survivors than that count, the missing
   * ones are unaccounted — not proven consumed.
   */
  it('treats queued_turn_count as the authority when the receipt accounts for fewer survivors', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const frames = await runSteeredTurn(['u1']);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1'] });
  });

  /**
   * M2 — the "0.3.284 interrupt takes no argument" premise holds for the TYPE
   * only. `sdk.mjs` forwards `cancel_queued:true` when the caller passes
   * `{cancelQueued:true}`, and sdk.d.ts:4547/4561 describe it sweeping every
   * uuid-stamped survivor SYNCHRONOUSLY with the abort (listed under
   * `cancelled`, `still_queued` then empty). A CLI that advertises
   * `interrupt_cancel_queued_v1` on `system`/`init` therefore needs no per-uuid
   * withdrawal loop at all.
   */
  it('sweeps the queue with cancel_queued when the CLI advertises the capability', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: ['u2'] }));
    installSettlementQuery({
      queuedTurnCount: 1,
      interrupt,
      capabilities: ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1'],
    });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(interrupt).toHaveBeenCalledWith({ cancelQueued: true });
    expect(fake.cancelAsyncMessage).not.toHaveBeenCalled();
    expect(frames[2]).toMatchObject({ consumed: ['u1'], discarded: ['u2'] });
  });

  /**
   * `capabilities` is an announcement, not a level that every later frame
   * re-asserts. A session that re-emits `system`/`init` without the field (the
   * type marks it optional, sdk.d.ts:5000) says nothing about what the CLI can
   * do — overwriting the stored list with the empty read would silently demote a
   * capable CLI back to the per-uuid withdrawal loop mid-turn.
   */
  it('keeps the advertised capabilities when a later init frame omits them', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: ['u1'] }));
    installSettlementQuery({
      queuedTurnCount: 1,
      interrupt,
      capabilities: ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1'],
      reinitWithoutCapabilities: true,
    });

    const frames = await runSteeredTurn(['u1']);

    expect(interrupt).toHaveBeenCalledWith({ cancelQueued: true });
    expect(frames.find((f) => (f as { subtype?: string }).subtype === STEER_SETTLEMENT_SUBTYPE)).toMatchObject({
      consumed: [],
      discarded: ['u1'],
    });
  });

  it('keeps the per-uuid withdrawal path when the capability is absent', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: ['u1'], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 1, interrupt, capabilities: ['interrupt_receipt_v1'] });

    await runSteeredTurn(['u1']);

    expect(interrupt).toHaveBeenCalledWith();
    expect(fake.cancelAsyncMessage).toHaveBeenCalledWith('u1');
  });

  /**
   * S2 — a streaming-input session can emit more than one `result`. Settling
   * twice would interrupt an already-settled turn and emit a second verdict for
   * uuids the host has already resolved.
   */
  it('settles exactly once even when the turn emits two result frames', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: ['u1'], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 1, interrupt, resultCount: 2 });

    const frames = await runSteeredTurn(['u1']);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(frames.filter((f) => (f as { subtype?: string }).subtype === STEER_SETTLEMENT_SUBTYPE)).toHaveLength(1);
    // #1473 — the turn ends at its first result: the loop reads nothing past it (the renderer stopped there before
    // the loop ran ahead — its bounded iterator-return after `result`), so the second one is never read.
    expect(frames.filter((f) => (f as { type: string }).type === 'result')).toHaveLength(1);
  });

  /**
   * M4 — the settlement snapshots the pushed uuids and then awaits an interrupt
   * round-trip. A push accepted during that await would be settled by nobody, so
   * the channel is sealed BEFORE the snapshot: the push is refused and the host
   * keeps the item queued.
   */
  it('refuses a steer that arrives while the settlement is in flight', async () => {
    let lateSteer: boolean | undefined;
    const handler = newHandler();
    const interrupt = vi.fn(async () => {
      lateSteer = handler.steerTurn(SESSION_KEY, { uuid: 'u-late', text: 'too late' });
      return { still_queued: ['u1'], cancelled: [] };
    });
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const it = handler
      .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();
    await it.next();
    await it.next();
    handler.steerTurn(SESSION_KEY, { uuid: 'u1', text: 'a' });
    fake.releaseSteerGate();
    const settlement = await it.next();

    expect(lateSteer).toBe(false);
    expect(settlement.value).toMatchObject({ consumed: [], discarded: ['u1'] });
    await it.next();
  });

  /**
   * M5 — the settlement sits on the teardown path of every steered turn. An
   * interrupt that never answers (a wedged CLI) would hang the generator, and
   * with it the channel close and the Slack turn. The bound converts that into
   * the safe verdict (discard everything = requeue) and lets teardown continue.
   */
  it('bounds the settlement and discards everything when the interrupt never answers', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    try {
      const interrupt = vi.fn(() => new Promise<never>(() => {}));
      installSettlementQuery({ queuedTurnCount: 1, interrupt });

      const framesPromise = runSteeredTurn(['u1', 'u2']);
      await vi.advanceTimersByTimeAsync(STEER_SETTLEMENT_BOUND_MS);
      const frames = await framesPromise;

      expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1', 'u2'] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out'), expect.objectContaining({ pushed: 2 }));
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('discards everything when interrupt() throws (no receipt = no proof of consumption)', async () => {
    const interrupt = vi.fn(async () => {
      throw new Error('control request failed');
    });
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1', 'u2'] });
  });

  it('discards everything when the CLI answers the interrupt with no receipt', async () => {
    const interrupt = vi.fn(async () => undefined);
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const frames = await runSteeredTurn(['u1', 'u2']);

    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(frames[2]).toMatchObject({ consumed: [], discarded: ['u1', 'u2'] });
  });

  it('emits no settlement frame for a turn with nothing pushed', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 3, interrupt });

    const frames = await runSteeredTurn([]);

    expect(interrupt).not.toHaveBeenCalled();
    expect(frames.map((f) => (f as { type: string }).type)).toEqual(['system', 'assistant', 'result']);
  });

  it('warns instead of settling when the consumer abandons the turn before its result', async () => {
    // No result frame ever arrives, so no settlement frame can be yielded —
    // the pushed sends are orphaned and the host has to reconcile them.
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    try {
      installSettlementQuery({ queuedTurnCount: 0, interrupt: vi.fn() });
      const handler = newHandler();
      const it = handler
        .streamQuery('hello there', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
        [Symbol.asyncIterator]();

      await it.next();
      await it.next();
      handler.steerTurn(SESSION_KEY, { uuid: 'u1', text: 'a' });
      await it.return?.(undefined);

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('unsettled'),
        expect.objectContaining({ count: 1, sessionKey: SESSION_KEY }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('surfaces settlement through the neutral stream as completed/discarded events', async () => {
    const interrupt = vi.fn(async () => ({ still_queued: ['u2'], cancelled: [] }));
    installSettlementQuery({ queuedTurnCount: 1, interrupt });

    const handler = newHandler();
    const events = [];
    const stream = handler
      .streamAgentEvents('hello', undefined, undefined, undefined, TEST_SLACK_CONTEXT, SESSION_KEY)
      [Symbol.asyncIterator]();

    events.push((await stream.next()).value); // session_start
    events.push((await stream.next()).value); // assistant_delta
    handler.steerTurn(SESSION_KEY, { uuid: 'u1', text: 'a' });
    handler.steerTurn(SESSION_KEY, { uuid: 'u2', text: 'b' });
    fake.releaseSteerGate();
    for (;;) {
      const next = await stream.next();
      if (next.done) break;
      events.push(next.value);
    }

    expect(events.filter((e) => (e as { type: string }).type === 'steer_lifecycle')).toEqual([
      { type: 'steer_lifecycle', uuid: 'u1', phase: 'completed' },
      { type: 'steer_lifecycle', uuid: 'u2', phase: 'discarded' },
    ]);
  });
});
