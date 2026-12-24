import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentTurnTiming, slackWait, TurnTiming, timedStream } from '../turn-timing';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('TurnTiming', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function* stream() {
    await sleep(700);
    yield { type: 'session_start' };
    await sleep(20);
    yield { type: 'usage' };
    await sleep(80);
    yield { type: 'assistant_delta' };
    await sleep(1000);
    yield { type: 'result' };
    await sleep(500);
    yield { type: 'result' };
  }

  async function turn(timing: TurnTiming, asks: boolean): Promise<void> {
    await timing.follow(async () => {
      await slackWait('users.info', sleep(100));
      await slackWait('auth.test', Promise.resolve('from memory'));
      await sleep(50);
      for await (const event of timedStream(stream())) {
        if (asks && event.type === 'usage') currentTurnTiming()?.asked();
      }
      await slackWait('chat.postMessage', sleep(10));
    });
  }

  it('says where the time of one turn went', async () => {
    const timing = new TurnTiming();
    const done = turn(timing, false);
    await vi.runAllTimersAsync();
    await done;
    await vi.advanceTimersByTimeAsync(90);
    expect(timing.line()).toEqual({
      receivedToQueryMs: 150,
      queryToInitMs: 700,
      initToFirstEventMs: 100,
      // Of the last result: a steered message's own result came first.
      lastResultToSettledMs: 100,
      // Waited for before the model was asked, and really waited for.
      slackWaits: 1,
      slackWaitCalls: ['users.info'],
    });
  });

  it('counts from the CLI’s start when the runtime says when that was', async () => {
    const timing = new TurnTiming();
    timing.follow(() => {
      timedStream(stream());
    });
    await vi.advanceTimersByTimeAsync(40);
    timing.asked();
    await vi.advanceTimersByTimeAsync(40);
    timing.asked();
    expect(timing.line()).toMatchObject({ receivedToQueryMs: 40, queryToInitMs: undefined });
  });

  it('a run that never asked the model has no line', () => {
    expect(new TurnTiming().line()).toBeUndefined();
  });

  it('outside a turn nothing changes: the stream and the answer pass through', async () => {
    const source = stream();
    expect(timedStream(source)).toBe(source);
    await expect(slackWait('users.info', Promise.resolve(7))).resolves.toBe(7);
  });

  it('ending the reader ends the stream', async () => {
    const ended = vi.fn();
    async function* endless() {
      try {
        for (;;) yield { type: 'usage' };
      } finally {
        ended();
      }
    }
    await new TurnTiming().follow(async () => {
      for await (const _ of timedStream(endless())) break;
    });
    expect(ended).toHaveBeenCalledTimes(1);
  });
});
