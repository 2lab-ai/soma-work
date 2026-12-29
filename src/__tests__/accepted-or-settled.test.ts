/**
 * The dashboard's command route answers once the instruction is taken, not once its turn has ended; a send that ends
 * without being taken (a command that only answers, words held for the owner) answers too, and one that fails before it
 * was taken is still a failure.
 */
import { describe, expect, it, vi } from 'vitest';
import { acceptedOrSettled, type DashboardInject, dashboardCommand } from '../accepted-or-settled';

function held() {
  let end!: () => void;
  let fail!: (error: Error) => void;
  const run = new Promise<void>((resolve, reject) => {
    end = resolve;
    fail = reject;
  });
  return { run, end, fail };
}

describe('acceptedOrSettled', () => {
  it('a message taken: done while its turn still runs', async () => {
    const turn = held();
    const late = vi.fn();
    let ended = false;
    const send = vi.fn((onAccepted: () => void) => {
      onAccepted();
      return turn.run.then(() => {
        ended = true;
      });
    });
    await acceptedOrSettled(send, late);
    expect(send).toHaveBeenCalledTimes(1);
    expect(ended).toBe(false);
    turn.end();
    await vi.waitFor(() => expect(ended).toBe(true));
    expect(late).not.toHaveBeenCalled();
  });

  it('a message that is not taken: done when the send ends, not before', async () => {
    vi.useFakeTimers();
    try {
      const turn = held();
      const done = vi.fn();
      const answer = acceptedOrSettled(() => turn.run, vi.fn()).then(done);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(done).not.toHaveBeenCalled();
      turn.end();
      await answer;
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failure before it was taken is the caller’s', async () => {
    const late = vi.fn();
    await expect(acceptedOrSettled(async () => Promise.reject(new Error('Slack is down')), late)).rejects.toThrow(
      'Slack is down',
    );
    expect(late).not.toHaveBeenCalled();
  });

  it('a failure after it was taken is only reported: the message went in', async () => {
    const turn = held();
    const late = vi.fn();
    await acceptedOrSettled((onAccepted) => {
      onAccepted();
      return turn.run;
    }, late);
    const error = new Error('the turn broke');
    turn.fail(error);
    await vi.waitFor(() => expect(late).toHaveBeenCalledWith(error));
  });
});

describe('dashboardCommand — what the dashboard’s command route calls', () => {
  const files = [{ name: 'a.txt' }] as never;

  it('sends what the page sent, as its sender, and answers while the turn it became still runs', async () => {
    const turn = held();
    const inject = vi.fn((...args: Parameters<DashboardInject>) => {
      args[6].onAccepted();
      return turn.run;
    });
    const late = vi.fn();
    const command = dashboardCommand(inject, late);
    await command('C1:1.1', 'go on', files, 'U0SENDER', 'ref-1', { adminMode: true });
    await command('C1:1.1', 'and this', []);
    expect(inject.mock.calls).toEqual([
      ['C1:1.1', 'go on', undefined, files, 'U0SENDER', 'ref-1', { onAccepted: expect.any(Function), adminMode: true }],
      ['C1:1.1', 'and this', undefined, [], undefined, undefined, { onAccepted: expect.any(Function) }],
    ]);
    const error = new Error('the turn broke');
    turn.fail(error);
    await vi.waitFor(() =>
      expect(late.mock.calls).toEqual([
        ['C1:1.1', error],
        ['C1:1.1', error],
      ]),
    );
  });

  it('fails when the message could not be sent', async () => {
    const command = dashboardCommand(async () => Promise.reject(new Error('Slack is down')), vi.fn());
    await expect(command('C1:1.1', 'go on', [])).rejects.toThrow('Slack is down');
  });
});
