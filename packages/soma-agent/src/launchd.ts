/**
 * The agent as a launchd *user* agent on macOS (#1528): `~/Library/LaunchAgents/ai.2lab.soma-agent.plist`, loaded into
 * the user's own `gui/<uid>` domain with `launchctl bootstrap` — no sudo, nothing under /Library, no system domain.
 *
 *   RunAtLoad   start at login (and at install)
 *   KeepAlive   PathState: kept alive — restarted after a crash or an exit — while the credentials file exists. A
 *               revoked node deletes its credentials and exits, and is not started again; `uninstall` boots it out.
 *   logs        `~/.soma-agent/logs/agent.{out,err}.log`
 *   env         `SOMA_AGENT_HOME` and the PATH of the shell that installed it (launchd's own PATH is minimal, and
 *               the CLI's tools — git, a package manager — live on the user's PATH)
 *
 * launchctl runs through an injected runner, so the commands are testable without touching launchd.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type AgentLock, AgentLockError, acquireAgentLock, agentLockHolder } from './cli-processes';
import { readCredentials } from './credentials';
import { makeDir, writeFileAtomic } from './fs-util';
import {
  AgentHomeError,
  homeProblem,
  inspectAgentHome,
  isDedicatedHome,
  OWNED_FILE,
  requireAgentHome,
} from './ownership';
import { type AgentPaths, launchAgentPlistPath, SERVICE_LABEL } from './paths';

export type RunCommand = (
  command: string,
  args: readonly string[],
) => { status: number; stdout: string; stderr: string };

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceError';
  }
}

export interface LaunchAgentSpec {
  readonly label: string;
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  /** launchd keeps the agent alive while this file exists. */
  readonly keepAlivePath: string;
}

export function launchAgentSpec(options: {
  readonly paths: AgentPaths;
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}): LaunchAgentSpec {
  return {
    label: SERVICE_LABEL,
    programArguments: options.programArguments,
    environment: { ...options.environment, SOMA_AGENT_HOME: options.paths.home },
    workingDirectory: options.paths.home,
    stdoutPath: path.join(options.paths.logs, 'agent.out.log'),
    stderrPath: path.join(options.paths.logs, 'agent.err.log'),
    keepAlivePath: options.paths.credentials,
  };
}

function xml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderLaunchAgentPlist(spec: LaunchAgentSpec): string {
  const env = Object.keys(spec.environment)
    .sort()
    .map((key) => `      <key>${xml(key)}</key>\n      <string>${xml(spec.environment[key])}</string>`)
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(spec.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...spec.programArguments.map((arg) => `    <string>${xml(arg)}</string>`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    env,
    '  </dict>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(spec.workingDirectory)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>PathState</key>',
    '    <dict>',
    `      <key>${xml(spec.keepAlivePath)}</key>`,
    '      <true/>',
    '    </dict>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(spec.stdoutPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(spec.stderrPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** `gui/<uid>/ai.2lab.soma-agent` — the service in the user's own launchd domain. */
export function serviceTarget(uid: number): string {
  return `gui/${uid}/${SERVICE_LABEL}`;
}

export function isServiceLoaded(uid: number, run: RunCommand): boolean {
  return run('launchctl', ['print', serviceTarget(uid)]).status === 0;
}

/** The pid of the agent launchd runs for this user, when the service is loaded and running. */
export function servicePid(uid: number, run: RunCommand): number | undefined {
  const result = run('launchctl', ['print', serviceTarget(uid)]);
  if (result.status !== 0) return undefined;
  const match = result.stdout.match(/^\s*pid = (\d+)\s*$/m);
  return match ? Number(match[1]) : undefined;
}

/** How long uninstall waits, after the bootout, for the agent launchd ran to let its lock go (ms). */
const LOCK_RELEASE_WAIT_MS = 20_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Boot the service out of the user domain and wait (up to `waitMs`) until launchd no longer has it. */
async function bootOut(uid: number, run: RunCommand, sleep: (ms: number) => Promise<void>, waitMs = 10_000) {
  run('launchctl', ['bootout', serviceTarget(uid)]);
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (!isServiceLoaded(uid, run)) return;
    if (Date.now() > deadline) throw new ServiceError(`launchd still has ${SERVICE_LABEL} after bootout`);
    await sleep(200);
  }
}

export interface InstallOptions {
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly uid: number;
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly run: RunCommand;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Write the plist and (re)load it into `gui/<uid>`. The node must be registered. */
export async function installService(options: InstallOptions): Promise<{ plistPath: string }> {
  try {
    requireAgentHome(options.paths);
  } catch (error) {
    if (error instanceof AgentHomeError) throw new ServiceError(error.message);
    throw error;
  }
  if (!readCredentials(options.paths)) {
    throw new ServiceError('this machine is not registered: run `soma-agent register` first');
  }
  const sleep = options.sleep ?? defaultSleep;
  makeDir(options.paths.logs, 0o700);
  const plistPath = launchAgentPlistPath(options.userHome);
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  writeFileAtomic(plistPath, renderLaunchAgentPlist(launchAgentSpec(options)), 0o644);
  if (isServiceLoaded(options.uid, options.run)) await bootOut(options.uid, options.run, sleep);
  const result = options.run('launchctl', ['bootstrap', `gui/${options.uid}`, plistPath]);
  if (result.status !== 0) {
    throw new ServiceError(
      `launchctl bootstrap failed (${result.status}): ${(result.stderr || result.stdout).trim() || 'no output'}`,
    );
  }
  return { plistPath };
}

export interface UninstallOptions {
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly uid: number;
  readonly run: RunCommand;
  /** Also delete the work root (the session folders). */
  readonly removeWorkRoot?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Called once uninstall holds the agent home's lock, before it removes anything (tests watch the removal from it). */
  readonly onLocked?: () => void;
  /** Called once everything of the agent's in its home is removed but the lock, which uninstall still holds. */
  readonly onRemoved?: () => void;
}

/** What an agent home holds of the agent's — `run`, which holds the lock, and the marker, `owned.json`, go last. */
const AGENT_FILES = ['credentials.json', 'config.json', 'state.json', 'cli', 'logs'];
const LOCK_FILE = 'agent.lock';

/** A folder's identity on disk — the same folder under any spelling (case, links, `..`). */
function identity(dir: string): string {
  const stat = fs.statSync(dir, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

/** `dir` and every folder above it, by identity (from its nearest folder that exists). */
function selfAndAbove(dir: string): Set<string> {
  const out = new Set<string>();
  let at = path.resolve(dir);
  for (;;) {
    try {
      at = fs.realpathSync.native(at);
      break;
    } catch {
      const up = path.dirname(at);
      if (up === at) return out;
      at = up;
    }
  }
  for (;;) {
    out.add(identity(at));
    const up = path.dirname(at);
    if (up === at) return out;
    at = up;
  }
}

/**
 * The work root as it is on disk (its real path), when it may be deleted — undefined when it does not exist. Throws
 * {@link ServiceError} when it is the user home, the agent home, or a folder above either, under any name: compared
 * by identity (device and inode) after links are resolved, so another case on a case-insensitive volume or a link is
 * the same folder.
 */
function workRootToRemove(workRoot: string, userHome: string, agentHome: string): string | undefined {
  let real: string;
  try {
    real = fs.realpathSync.native(path.resolve(workRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ServiceError(`cannot tell what the work root ${workRoot} is (${(error as Error).message}): not deleted`);
  }
  const kept = new Set([...selfAndAbove(userHome), ...selfAndAbove(agentHome)]);
  if (kept.has(identity(real))) {
    throw new ServiceError(
      `refusing to delete the work root ${workRoot}: it is ${real}, the user home, the agent home or a folder above them`,
    );
  }
  return real;
}

/**
 * Boot the agent out and remove the plist and the agent's files in its home (credentials, settings, state, CLI cache,
 * logs, run records, then the marker) — only in a home that carries the agent's marker (`ownership.ts`), and only while
 * uninstall itself holds the home's one-agent lock, the lock `run` takes: nothing is removed before it holds the lock,
 * and it holds it until everything of the agent's in the home is gone (the marker included, so an agent that takes the
 * lock after it finds no home of its own). A home that holds someone else's files, or whose `owned.json` cannot be
 * read as the marker, is refused before anything — the service, the plist, any file — is touched; so is a home an
 * agent runs in outside launchd (a foreground `soma-agent run`): stop it first. The agent launchd runs is booted out,
 * and its lock waited for; when another agent takes the lock first, uninstall refuses and removes nothing. The marker
 * goes only while it still reads as it did. The home folder goes when it is left empty and the agent made it (or it is
 * the default `~/.soma-agent`). The work root stays unless `removeWorkRoot` — and is never the user home, the agent
 * home or a folder above them, under any name.
 */
export async function uninstallService(
  options: UninstallOptions,
): Promise<{ removed: string[]; workRootKept?: string }> {
  const home = inspectAgentHome(options.paths);
  if (home.kind === 'damaged' || home.kind === 'foreign') throw new ServiceError(homeProblem(options.paths, home));
  // An agent that holds the home now: the one launchd runs is booted out below; any other is not this command's to end.
  let holder: ReturnType<typeof agentLockHolder>;
  try {
    holder = home.kind === 'agent' ? agentLockHolder(options.paths.run) : undefined;
  } catch (error) {
    if (error instanceof AgentLockError) throw new ServiceError(`${error.message}; nothing was removed`);
    throw error;
  }
  if (holder && holder.state !== 'dead') {
    const pid = holder.owner.pid;
    if (holder.state === 'unknown') {
      throw new ServiceError(
        `cannot tell whether soma-agent pid ${pid} is running for ${options.paths.home}; nothing was removed`,
      );
    }
    if (servicePid(options.uid, options.run) !== pid) {
      throw new ServiceError(
        `a soma-agent (pid ${pid}) is running for ${options.paths.home} outside launchd (soma-agent run): stop it first (Ctrl-C or kill ${pid}), then uninstall; nothing was removed`,
      );
    }
  }
  const credentials = home.kind === 'agent' ? readCredentials(options.paths) : undefined;
  const workRoot = credentials?.workRoot;
  // Refused before anything is touched (and checked again right before the deletion).
  if (options.removeWorkRoot && workRoot) workRootToRemove(workRoot, options.userHome, options.paths.home);
  const sleep = options.sleep ?? defaultSleep;
  await bootOut(options.uid, options.run, sleep);
  if (holder?.state === 'alive') {
    // launchd's SIGTERM: the agent ends its CLIs and lets the lock go; nothing is removed before it has.
    const deadline = Date.now() + LOCK_RELEASE_WAIT_MS;
    for (;;) {
      const now = agentLockHolder(options.paths.run);
      if (!now || now.state === 'dead' || now.owner.pid !== holder.owner.pid) break;
      if (Date.now() > deadline) {
        throw new ServiceError(
          `soma-agent pid ${holder.owner.pid} did not stop after the bootout; nothing in ${options.paths.home} was removed`,
        );
      }
      await sleep(200);
    }
  }
  // The home's lock, as `run` takes it: no agent runs here while uninstall removes, and none that took it first is
  // removed from under.
  let lock: AgentLock | undefined;
  if (home.kind === 'agent') {
    try {
      lock = acquireAgentLock(options.paths.run);
    } catch (error) {
      if (error instanceof AgentLockError) {
        throw new ServiceError(
          `${error.message} — another soma-agent took ${options.paths.home} before uninstall could; nothing was removed`,
        );
      }
      throw error;
    }
  }
  const removed: string[] = [];
  try {
    options.onLocked?.();
    const plistPath = launchAgentPlistPath(options.userHome);
    if (fs.existsSync(plistPath)) {
      fs.rmSync(plistPath, { force: true });
      removed.push(plistPath);
    }
    if (home.kind === 'agent') {
      for (const entry of AGENT_FILES) {
        const full = path.join(options.paths.home, entry);
        if (fs.existsSync(full)) {
          fs.rmSync(full, { recursive: true, force: true });
          removed.push(full);
        }
      }
      // The run folder but its lock, which is uninstall's until the end.
      for (const entry of fs.existsSync(options.paths.run) ? fs.readdirSync(options.paths.run) : []) {
        if (entry !== LOCK_FILE) fs.rmSync(path.join(options.paths.run, entry), { recursive: true, force: true });
      }
      // The marker goes only while it still reads as it did when uninstall looked.
      const marker = path.join(options.paths.home, OWNED_FILE);
      try {
        if (fs.readFileSync(marker, 'utf8') === home.text) fs.rmSync(marker, { force: true });
      } catch {
        // Gone already.
      }
    }
    options.onRemoved?.();
  } finally {
    lock?.release();
  }
  if (home.kind === 'agent') {
    try {
      fs.rmdirSync(options.paths.run);
      removed.push(options.paths.run);
    } catch {
      // Gone already — or an agent made a lock in it since: it stays that agent's.
    }
  }
  if (
    home.kind === 'agent' &&
    (home.marker.made || isDedicatedHome(options.paths, options.userHome)) &&
    fs.existsSync(options.paths.home) &&
    fs.readdirSync(options.paths.home).length === 0
  ) {
    fs.rmdirSync(options.paths.home);
    removed.push(options.paths.home);
  }
  const target =
    options.removeWorkRoot && workRoot ? workRootToRemove(workRoot, options.userHome, options.paths.home) : undefined;
  if (target) {
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(workRoot as string);
    return { removed };
  }
  return { removed, workRootKept: workRoot };
}
