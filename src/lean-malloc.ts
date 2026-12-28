/**
 * macOS's allocator keeps the memory a program frees, so a daemon that works in bursts holds its largest burst for good:
 * one bot held 180 MB of native memory with 26 MB in use. With this variable the allocator hands free pages back. It
 * reads the variable once, when a process starts.
 */
const LEAN_MALLOC = 'MallocSpaceEfficient';

/** `env` with the setting; `env` itself where the setting means nothing or the operator already chose. */
export function leanMallocEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return platform === 'darwin' && env[LEAN_MALLOC] === undefined ? { ...env, [LEAN_MALLOC]: '1' } : env;
}

/**
 * Starts this program again under the setting, in the same process: launchd watches the pid. Returns if it has the
 * setting, or on a Node without `execve` (before 22.15), where only the programs it starts can have it.
 */
export function restartWithLeanMalloc(): void {
  const env = leanMallocEnv(process.env);
  if (env === process.env || typeof process.execve !== 'function') return;
  process.execve(process.execPath, [process.argv0, ...process.execArgv, ...process.argv.slice(1)], env);
}

/** Keeps the setting out of the programs this process starts: it trades speed under many threads, as in a build. */
export function dropLeanMallocEnv(env: NodeJS.ProcessEnv = process.env): void {
  delete env[LEAN_MALLOC];
}
