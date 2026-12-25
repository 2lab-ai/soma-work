/**
 * The dashboard's command route answers once the instruction is taken, not once its turn has ended; a send that ends
 * without being taken (a command that only answers, words held for the owner) answers too, and one that fails before it
 * was taken is still a failure.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { acceptedOrSettled } from '../accepted-or-settled';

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
    const turn = held();
    let done = false;
    const answer = acceptedOrSettled(() => turn.run, vi.fn()).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    turn.end();
    await answer;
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

// Importing index.ts would boot the bot.
it('index.ts: the dashboard’s command handler answers this way', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
  const start = source.indexOf('setDashboardCommandHandler((');
  const handler = source.slice(start, source.indexOf('setDashboardCommandClassifier(', start));
  expect(start).toBeGreaterThan(-1);
  expect(handler).toMatch(/acceptedOrSettled\(\s*\(onAccepted\) =>\s*injectDashboardMessage\([\s\S]*\bonAccepted,/);
});
