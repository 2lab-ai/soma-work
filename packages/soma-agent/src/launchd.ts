/**
 * The agent as a launchd *user* agent on macOS (#1528): `~/Library/LaunchAgents/ai.2lab.soma-agent.plist`, loaded into
 * the user's own domain with `launchctl bootstrap` — no sudo, nothing under /Library, no system domain. The domain is
 * the login session's `gui/<uid>`; a remote login has none (`bootstrap` answers 125, "Domain does not support specified
 * action"), and there the agent goes into `user/<uid>` instead (#1610) — it runs now, and starts again at the next
 * login on the Mac itself (or the next `install-service`). `status` and `uninstall` look in both.
 *
 *   RunAtLoad   start at login (and at install)
 *   LimitLoadToSessionType  Aqua and Background: loadable into `gui/<uid>` and into `user/<uid>` — without Background
 *               launchd refuses the `user/<uid>` bootstrap with 5 (Input/output error), so a remote login could not
 *               start the agent at all
 *   KeepAlive   PathState: kept alive — restarted after a crash or an exit — while the credentials file exists. A
 *               revoked node deletes its credentials and exits, and is not started again; `uninstall` boots it out.
 *   logs        `~/.soma-agent/logs/agent.{out,err}.log`
 *   env         `SOMA_AGENT_HOME` and the PATH of the shell that installed it (launchd's own PATH is minimal, and
 *               the CLI's tools — git, a package manager — live on the user's PATH)
 *
 * launchctl runs through an injected runner, so the commands are testable without touching launchd. Linux has its own
 * service (`systemd.ts`); `uninstallService` below serves both.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type AgentLock,
  AgentLockError,
  acquireAgentLock,
  agentLockHolder,
  type ProcessHooks,
  SWEEP_KILL_GRACE_MS,
  sweepOrphanClis,
} from './cli-processes';
import { readCredentials } from './credentials';
import { makeDir, writeFileAtomic } from './fs-util';
import { homeProblem, inspectAgentHome, isDedicatedHome, OWNED_FILE, ownedPathProblem } from './ownership';
import { type AgentPaths, launchAgentPlistPath, SERVICE_LABEL } from './paths';
import {
  type AgentServiceSpec,
  agentServiceSpec,
  type RunCommand,
  requireRegisteredHome,
  type ServiceControl,
  ServiceError,
  type ServicePlatform,
  servicePlatform,
  stopService,
} from './service';
import { linuxServiceControl } from './systemd';
import { createTurnReportStore, unacknowledgedResults } from './turn-reports';

export {
  type AgentServiceSpec as LaunchAgentSpec,
  agentServiceSpec as launchAgentSpec,
  type RunCommand,
  ServiceError,
} from './service';

function xml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderLaunchAgentPlist(spec: AgentServiceSpec): string {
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
    // Aqua: the login session (`gui/<uid>`). Background: the user's own domain (`user/<uid>`), the one a remote login
    // has — launchd refuses a job without Background there (`bootstrap` answers 5, "Input/output error").
    '  <key>LimitLoadToSessionType</key>',
    '  <array>',
    '    <string>Aqua</string>',
    '    <string>Background</string>',
    '  </array>',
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

/** The launchd domains a user agent may be in: the login session's, then the user's own (a remote login has no GUI). */
export function serviceDomains(uid: number): readonly string[] {
  return [`gui/${uid}`, `user/${uid}`];
}

/** `gui/<uid>/ai.2lab.soma-agent` (or in another domain) — the service in the user's own launchd domain. */
export function serviceTarget(uid: number, domain = `gui/${uid}`): string {
  return `${domain}/${SERVICE_LABEL}`;
}

/** The domain the service is loaded in now (`gui/<uid>` looked at first), if any. */
export function loadedDomain(uid: number, run: RunCommand): string | undefined {
  return serviceDomains(uid).find((domain) => run('launchctl', ['print', serviceTarget(uid, domain)]).status === 0);
}

export function isServiceLoaded(uid: number, run: RunCommand): boolean {
  return loadedDomain(uid, run) !== undefined;
}

/**
 * The pid of the agent launchd runs for this user, when the service is loaded and running — in either domain: a job
 * loaded without a process (a second copy waiting between retries after it lost the lock, review R1 of #1616) does
 * not hide the one that runs.
 */
export function servicePid(uid: number, run: RunCommand): number | undefined {
  return servicePids(uid, run)[0];
}

/** The pids of every domain's running copy (review R2 of #1616: the lock holder may be either). */
export function servicePids(uid: number, run: RunCommand): number[] {
  const pids: number[] = [];
  for (const domain of serviceDomains(uid)) {
    const result = run('launchctl', ['print', serviceTarget(uid, domain)]);
    if (result.status !== 0) continue;
    const match = result.stdout.match(/^\s*pid = (\d+)\s*$/m);
    if (match) pids.push(Number(match[1]));
  }
  return pids;
}

/** The ProgramArguments of a plist as launchd reads them (XML entities decoded), or none. */
export function plistProgramArguments(text: string): string[] {
  const at = text.indexOf('<key>ProgramArguments</key>');
  if (at < 0) return [];
  const array = text.slice(at).match(/<array>([\s\S]*?)<\/array>/);
  if (!array) return [];
  return [...array[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
    m[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&'),
  );
}

/** How long uninstall waits, after the bootout, for the agent launchd ran to let its lock go (ms). */
const LOCK_RELEASE_WAIT_MS = 20_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The launchd user agent as `status` and `uninstall` see it: loaded in `gui/<uid>` or `user/<uid>`; stopping boots it
 * out of both (a domain it is not in answers an error, which changes nothing).
 */
export function launchdControl(options: {
  readonly uid: number;
  readonly userHome: string;
  readonly run: RunCommand;
}): ServiceControl {
  const plistPath = launchAgentPlistPath(options.userHome);
  return {
    kind: 'launchd',
    definition: plistPath,
    installed: () => fs.existsSync(plistPath),
    loaded: () => isServiceLoaded(options.uid, options.run),
    pids: () => servicePids(options.uid, options.run),
    copies: () =>
      serviceDomains(options.uid).filter(
        (domain) => options.run('launchctl', ['print', serviceTarget(options.uid, domain)]).status === 0,
      ).length,
    enabled: () => fs.existsSync(plistPath),
    runs: (agentFile) => {
      try {
        return plistProgramArguments(fs.readFileSync(plistPath, 'utf8')).includes(agentFile);
      } catch {
        return false;
      }
    },
    check: () => undefined,
    stop: () => {
      for (const domain of serviceDomains(options.uid))
        options.run('launchctl', ['bootout', serviceTarget(options.uid, domain)]);
    },
    remove: () => {
      if (!fs.existsSync(plistPath)) return [];
      fs.rmSync(plistPath, { force: true });
      return [plistPath];
    },
  };
}

/** Whether launchctl refused a bootstrap because the domain is not there (a remote login has no GUI session). */
function domainUnavailable(result: { status: number; stdout: string; stderr: string }): boolean {
  return (
    result.status === 125 ||
    /Domain does not support specified action|Could not find domain/i.test(result.stderr + result.stdout)
  );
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

/**
 * Write the plist and (re)load it into `gui/<uid>` — or, when that domain is not there (a remote login), `user/<uid>`.
 * Whatever copy was loaded before, in either domain, is booted out first: one copy afterwards. The node must be
 * registered. Answers the domain it went into.
 *
 * What remains (review R1 of #1616): a copy installed into `user/<uid>` over a remote login, followed by a login on the
 * Mac itself without a restart, has launchd load the plist into `gui/<uid>` as well; that copy exits on the agent's
 * lock and launchd retries it every ten seconds until the install line (or `install-service`) runs again: `status`
 * reports two loaded copies, the installer does not take that machine as complete, and the install keeps the gui copy.
 * After a restart only the login session loads it (the user-domain bootstrap does not outlive the restart).
 */
export async function installService(options: InstallOptions): Promise<{ plistPath: string; domain: string }> {
  requireRegisteredHome(options.paths);
  const sleep = options.sleep ?? defaultSleep;
  makeDir(options.paths.logs, 0o700);
  const plistPath = launchAgentPlistPath(options.userHome);
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  writeFileAtomic(plistPath, renderLaunchAgentPlist(agentServiceSpec(options)), 0o644);
  // Every copy out first — one in each domain after a remote-login install and a desktop login (review R1 of #1616)
  // — so exactly one is loaded below: in gui/<uid> when there is a login session, else in user/<uid>.
  if (isServiceLoaded(options.uid, options.run)) await stopService(launchdControl(options), sleep);
  const [gui, user] = serviceDomains(options.uid);
  let domain = gui;
  let result = options.run('launchctl', ['bootstrap', gui, plistPath]);
  if (result.status !== 0 && domainUnavailable(result)) {
    domain = user;
    result = options.run('launchctl', ['bootstrap', user, plistPath]);
  }
  if (result.status !== 0) {
    throw new ServiceError(
      `launchctl bootstrap ${domain} failed (${result.status}): ${(result.stderr || result.stdout).trim() || 'no output'}`,
    );
  }
  return { plistPath, domain };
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
  /** Called once the turns an agent left are ended, before anything is removed (tests change the home from it). */
  readonly onRecovered?: () => void;
  /** Called before each entry under `run` is removed, once its folder was checked (tests swap a folder from it). */
  readonly onRemoving?: (full: string) => void;
  /** How the turns an agent left are seen and ended (tests replace it; the default reads the OS). */
  readonly processes?: ProcessHooks;
  /** Which service runs the agent here (#1610): launchd on macOS (the default), systemd or cron on Linux. */
  readonly platform?: ServicePlatform;
  /** The environment (Linux: XDG_CONFIG_HOME, where the user's systemd units are — review R2 of #1616). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The service that keeps the agent running on `platform` — launchd, or (Linux) the systemd unit and the crontab line. */
export function serviceControlFor(options: {
  readonly platform?: ServicePlatform;
  readonly paths: AgentPaths;
  readonly userHome: string;
  readonly uid: number;
  readonly run: RunCommand;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ServiceControl {
  return servicePlatform(options.platform ?? 'darwin') === 'linux'
    ? linuxServiceControl(options)
    : launchdControl(options);
}

/** Throw {@link ServiceError} unless every path of the agent's in the home is the home's own (no link out of it). */
function requireOwnedPathsForUninstall(paths: AgentPaths): void {
  const problem = ownedPathProblem(paths);
  if (problem) throw new ServiceError(`${problem}; nothing was removed`);
}

/**
 * End the turns an agent left, as the agent does at startup (the executor's own judgment, `cli-processes.ts`): the lock
 * means no agent runs here, not that no CLI does. A turn confirmed ended has its result kept for the main side — and
 * uninstall then refuses until an agent, started once, has sent it and the main side acknowledged it; one that cannot
 * be confirmed (or a record that cannot be read) makes uninstall refuse too, with its record and everything else kept.
 * `stillRun` throws when the run folder is no longer the one uninstall locked.
 */
async function endLeftTurns(options: UninstallOptions, stillRun: () => void): Promise<void> {
  const reports = createTurnReportStore(options.paths.run);
  const problems: string[] = [];
  const result = await sweepOrphanClis(options.paths.run, {
    graceMs: SWEEP_KILL_GRACE_MS,
    hooks: options.processes,
    onError: (message) => problems.push(message),
    onCleared: (record) => {
      stillRun();
      reports.save({
        sessionKey: record.sessionKey,
        turnId: record.turnId,
        cleared: true,
        ...(record.state === 'spawned' ? { marker: record.marker, turnStartedAt: record.turnStartedAt } : {}),
      });
    },
  });
  stillRun();
  if (result.kept.length > 0) {
    throw new ServiceError(
      `${result.kept.length} turn(s) a soma-agent started could not be confirmed ended (${problems.join('; ') || 'not confirmed'}): nothing was removed — their records, the credentials and the rest stay for \`soma-agent run\` (or install-service) to end them; then uninstall again`,
    );
  }
}

/** What an agent home holds of the agent's — `run`, which holds the lock, and the marker, `owned.json`, go last. */
const AGENT_FILES = ['credentials.json', 'config.json', 'state.json', 'cli', 'logs', 'plugins', 'project-config'];
const LOCK_FILE = 'agent.lock';

/** A real folder's identity (device and inode) as it is now — undefined for a link, a file, or nothing. */
function folderIdentity(dir: string): string | undefined {
  try {
    const stat = fs.lstatSync(dir, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** The identity (device and inode) of the folder the process works in — undefined when it cannot be read. */
function workingFolderIdentity(): string | undefined {
  try {
    const stat = fs.statSync('.', { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

function changedWhileRemoved(dir: string): ServiceError {
  return new ServiceError(
    `${dir} changed while uninstall removed it (not the folder it checked): nothing more was removed`,
  );
}

/** Run `step`; false when what it names is gone already (ENOENT). */
function unlessGone(step: () => void): boolean {
  try {
    step();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Remove what the folder `dir` holds (but `keep`) from that very folder, never through a link. Node has no `unlinkat`,
 * so the removal runs in the folder: the process's working folder is moved into `dir` and must be the folder `id`
 * names, and every entry is named relative to it (`./name`). The working folder holds the folder itself, not its path,
 * so a link put in place of `dir` (or of a folder above it) after a check cannot turn a removal to the folder it points
 * to; and the removal stops as soon as `dir` no longer names that folder. The working folder is put back after. Only
 * `soma-agent uninstall` — a one-shot command, never the agent — removes, and synchronously: nothing else in the process
 * runs while the working folder is moved.
 */
function removeInside(dir: string, id: string, keep?: string, onEntry?: (full: string) => void): void {
  const at = path.resolve(dir);
  if (folderIdentity(at) !== id) throw changedWhileRemoved(at);
  let back: string | undefined;
  try {
    back = process.cwd();
  } catch {
    back = undefined; // The folder the command was started in is gone: it ends in the root instead.
  }
  process.chdir(at);
  try {
    emptyWorkingFolder(at, id, keep, onEntry);
  } finally {
    process.chdir(back ?? path.parse(at).root);
  }
}

/**
 * Empty the working folder — `dir`, the folder `id` names — but `keep`. Before each entry and at the end, the working
 * folder must still be that folder and `dir` must still name it. A link or file is unlinked itself; only a real folder
 * is entered (and must be the folder its `lstat` named), emptied the same way, left, and removed.
 */
function emptyWorkingFolder(dir: string, id: string, keep: string | undefined, onEntry?: (full: string) => void): void {
  const same = () => {
    if (workingFolderIdentity() !== id || folderIdentity(dir) !== id) throw changedWhileRemoved(dir);
  };
  for (const name of fs.readdirSync('.')) {
    if (name === keep) continue;
    same();
    onEntry?.(path.join(dir, name));
    const entry = `./${name}`;
    const sub = folderIdentity(entry);
    if (sub === undefined) {
      unlessGone(() => fs.unlinkSync(entry));
      continue;
    }
    if (!unlessGone(() => process.chdir(entry))) continue;
    try {
      emptyWorkingFolder(path.join(dir, name), sub, undefined, onEntry);
    } finally {
      process.chdir('..');
    }
    same();
    unlessGone(() => fs.rmdirSync(entry));
  }
  same();
}

/** Remove one path, never following a link: a real folder is emptied (pinned to its identity) and removed. */
function removeOne(full: string): void {
  const sub = folderIdentity(full);
  try {
    if (sub === undefined) {
      fs.unlinkSync(full);
      return;
    }
    removeInside(full, sub);
    fs.rmdirSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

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
 * Stop the agent's service (launchd in either domain; on Linux the systemd unit and the crontab line, #1610) and
 * remove its definition and the agent's files in its home (credentials, settings, state, CLI cache,
 * logs, run records, then the marker) — only in a home that carries the agent's marker (`ownership.ts`) and whose
 * agent paths are all its own (no link out of the home: checked before anything and again under the lock), and only
 * while uninstall itself holds the home's one-agent lock, the lock `run` takes: nothing is removed before it holds the
 * lock, and it holds it until everything of the agent's in the home is gone (the marker included, so an agent that
 * takes the lock after it finds no home of its own). Under the lock it first ends the turns an agent left running, as
 * the agent's startup does (the lock means no agent, not no CLI); one it cannot confirm ended makes it refuse with
 * nothing removed. A home that holds someone else's files, or whose `owned.json` cannot be
 * read as the marker, is refused before anything — the service, its definition, any file — is touched; so is a home an
 * agent runs in outside its service (a foreground `soma-agent run`): stop it first. The agent the service runs is stopped,
 * and its lock waited for; when another agent takes the lock first, uninstall refuses and removes nothing. The marker
 * goes only while it still reads as it did. The home folder goes when it is left empty and the agent made it (or it is
 * the default `~/.soma-agent`). The work root stays unless `removeWorkRoot` — and is never the user home, the agent
 * home or a folder above them, under any name.
 */
export async function uninstallService(
  options: UninstallOptions,
): Promise<{ removed: string[]; workRootKept?: string }> {
  const service = serviceControlFor(options);
  const home = inspectAgentHome(options.paths);
  if (home.kind === 'damaged' || home.kind === 'foreign') throw new ServiceError(homeProblem(options.paths, home));
  // Nothing is read, written or removed through a link out of the home (`run`, where the lock goes, included).
  if (home.kind === 'agent') requireOwnedPathsForUninstall(options.paths);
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
    if (!service.pids().includes(pid)) {
      throw new ServiceError(
        `a soma-agent (pid ${pid}) is running for ${options.paths.home} outside its service (soma-agent run): stop it first (Ctrl-C or kill ${pid}), then uninstall; nothing was removed`,
      );
    }
  }
  const credentials = home.kind === 'agent' ? readCredentials(options.paths) : undefined;
  const workRoot = credentials?.workRoot;
  // Refused before anything is touched (and checked again right before the deletion).
  if (options.removeWorkRoot && workRoot) workRootToRemove(workRoot, options.userHome, options.paths.home);
  const sleep = options.sleep ?? defaultSleep;
  // Every part of the service readable before anything is stopped or removed (review R2 of #1616: a unit removed and
  // then an unreadable crontab would leave the node without either).
  service.check();
  await stopService(service, sleep);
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
          error.holder > 0
            ? `${error.message} — another soma-agent took ${options.paths.home} before uninstall could; nothing was removed`
            : `${error.message}; nothing was removed`,
        );
      }
      throw error;
    }
  }
  const removed: string[] = [];
  let stillRun: () => void = () => undefined;
  let lockedRun: string | undefined;
  try {
    options.onLocked?.();
    if (home.kind === 'agent') {
      // Again, now that it holds the lock, and before anything is ended or removed.
      requireOwnedPathsForUninstall(options.paths);
      // The run folder it checked and locked: whatever is removed from it later is removed from this very folder.
      const runId = folderIdentity(options.paths.run);
      lockedRun = runId;
      stillRun = () => {
        if (runId === undefined || folderIdentity(options.paths.run) !== runId) {
          throw new ServiceError(
            `${options.paths.run} is no longer the folder uninstall checked and locked (replaced by a link?): nothing more was removed`,
          );
        }
      };
      await endLeftTurns(options, stillRun);
      options.onRecovered?.();
      stillRun();
      // A result the main side has not acknowledged would be lost with the folder: the agent, started once, sends it.
      // (Without credentials — a revoked node — nothing could ever send it, and the main side forgot the node.)
      const unacked = unacknowledgedResults(options.paths.run);
      if (unacked.length > 0 && fs.existsSync(options.paths.credentials)) {
        throw new ServiceError(
          `${unacked.length} turn result(s) in ${options.paths.run} not acknowledged by the main side yet: nothing was removed — start the agent once (\`soma-agent run\`, or \`soma-agent install-service\`) so it sends them and the main side acknowledges them, then uninstall again`,
        );
      }
    }
    removed.push(...service.remove());
    if (home.kind === 'agent') {
      for (const entry of AGENT_FILES) {
        const full = path.join(options.paths.home, entry);
        if (fs.lstatSync(full, { throwIfNoEntry: false })) {
          removeOne(full);
          removed.push(full);
        }
      }
      // The run folder but its lock, which is uninstall's until the end — the very folder it checked and locked.
      stillRun();
      if (lockedRun !== undefined) removeInside(options.paths.run, lockedRun, LOCK_FILE, options.onRemoving);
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
