import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { endServerChildren, endWithBot } from './server-children.js';

/** A child that never ends by itself, as `ssh -N` does not. */
const forever = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });

describe('children of the in-process servers', () => {
  it("a child that is still running ends with the bot's exit hook", async () => {
    const child = endWithBot(forever());
    const exit = once(child, 'exit');
    endServerChildren();
    expect(await exit).toEqual([null, 'SIGTERM']);
  });

  it('a child that ended, or never started, is not signalled again', async () => {
    const signalled: unknown[] = [];
    const watch = (child: ReturnType<typeof spawn>) => {
      const kill = child.kill.bind(child);
      child.kill = (signal) => {
        signalled.push(signal);
        return kill(signal);
      };
      return endWithBot(child);
    };
    const ended = watch(spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }));
    await once(ended, 'exit');
    const missing = watch(spawn('/nonexistent/program', [], { stdio: 'ignore' }));
    await once(missing, 'error');
    endServerChildren();
    expect(signalled).toEqual([]);
  });
});
