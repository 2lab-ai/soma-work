/**
 * Claude Code's sandbox on Linux (#1610): bubblewrap (`bwrap`) and `socat`, which the CLI finds on its PATH. Node turns
 * run with the sandbox required (`failIfUnavailable`), so a Linux node without them runs no command of a turn. The
 * installer puts them in; `soma-agent run` warns and `status` reports when they are missing. macOS needs nothing (its
 * sandbox is the system's own).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The programs, with the package that brings each (the same name on apt, dnf and pacman). */
const SANDBOX_PROGRAMS: ReadonlyArray<readonly [program: string, pkg: string]> = [
  ['bwrap', 'bubblewrap'],
  ['socat', 'socat'],
];

function onPath(program: string, pathEnv: string): boolean {
  return pathEnv.split(path.delimiter).some((dir) => {
    if (!path.isAbsolute(dir)) return false;
    try {
      fs.accessSync(path.join(dir, program), fs.constants.X_OK);
      return fs.statSync(path.join(dir, program)).isFile();
    } catch {
      return false;
    }
  });
}

/** The packages the CLI's sandbox needs on this machine that are missing (none off Linux). */
export function missingSandboxPackages(platform: string, pathEnv: string | undefined): string[] {
  if (platform !== 'linux') return [];
  return SANDBOX_PROGRAMS.filter(([program]) => !onPath(program, pathEnv ?? '')).map(([, pkg]) => pkg);
}

/** What to tell the owner about them, or undefined when nothing is missing. */
export function sandboxWarning(missing: readonly string[]): string | undefined {
  if (missing.length === 0) return undefined;
  return (
    `the Claude Code sandbox on Linux needs ${missing.join(' and ')}, which ${missing.length === 1 ? 'is' : 'are'} not on PATH: ` +
    `no command of a turn runs on this node until they are installed (for example: sudo apt-get install -y ${missing.join(' ')})`
  );
}
