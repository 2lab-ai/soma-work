/**
 * Children of the in-process MCP servers that never end by themselves (an `ssh -N` tunnel).
 *
 * The servers run inside the bot, and the bot has one exit hook, in its entry point. A server that added one of its
 * own would leave a listener on the process for every call, so it hands its child over here instead and the bot's hook
 * ends whatever is still running. A child that has ended leaves by itself.
 */
import type { ChildProcess } from 'node:child_process';

const running = new Set<ChildProcess>();

/** The bot ends `child` when it exits. Returns the child. */
export function endWithBot<T extends ChildProcess>(child: T): T {
  running.add(child);
  const forget = () => running.delete(child);
  child.once('exit', forget);
  // An `error` without a pid is a child that never started: it has no `exit`.
  child.once('error', () => {
    if (child.pid === undefined) forget();
  });
  return child;
}

/** For the bot's exit hook, so synchronous: SIGTERM to every child still running. */
export function endServerChildren(): void {
  for (const child of running) child.kill('SIGTERM');
  running.clear();
}
