/**
 * The node profile (#1533, RN-4c, .prd/42 §1 "노드 프로필 구체화"): before a turn's CLI starts, the node makes the profile
 * its spawn frame asks for (`SpawnProfile`) out of its own paths — nothing of it is a path the main side sent:
 *
 * - each plugin bundle, by content hash: its copy in `plugins/<hash>/` when that still packs to the hash; otherwise the
 *   bytes are fetched from the main side (`profile-read`, the turn's token, on the turn's own connection), checked
 *   against the hash, unpacked and put in place. Files another cached bundle already holds — a plugin's update changes
 *   a few of its files — are taken from there and only the rest is fetched. Bytes that do not match, or a fetch that
 *   fails, refuse the turn — a turn never runs without the plugins it was given;
 * - the project config root: a fresh folder of the turn's own under `project-config/` (removed at the turn's end), so
 *   the CLI does not load `.claude/settings.json` hooks and `.mcp.json` servers from the folder the model writes and run
 *   them outside the sandbox (#1242 on the main host) — and (review R1 of #1553) nothing a turn leaves in its root, a
 *   sandbox-off turn's hooks included, reaches another turn. It is checked as the main host checks its own
 *   (`src/sandbox/project-config-root.ts`): a plain folder holding nothing but the CLI's staging tree, outside the work
 *   root, and no `.mcp.json` in any folder above it (the CLI would start its servers) — else the spawn is refused;
 * - the plugins' MCP servers start from `/` (the main side wrapped them so in the bundle, review R1 of #1553): a `/` the
 *   agent can write refuses a spawn that would start any; a bundle the main side could not wrap comes with its MCP off;
 * - the uploads: each fetched, then written through the turn's folder held open — every step opened from the one
 *   before without following a link, the file staged and renamed there (`ANCHORED_WRITE`) — so a folder swapped for a
 *   link while the bytes arrive is refused; the bytes must be the size offered, and the file appears whole or not at
 *   all;
 * - (review round 1 of #1564) the agent's own home closed to the turn: the root's project settings — the only file in
 *   it — deny its commands reading the home (the sandbox's `denyRead`, every spelling a command may use) but for what a
 *   turn must reach there (`allowRead`: the plugin copies its skills point into, the CLI's folder, the git helper and gh
 *   wrapper), and deny its file tools the agent's settings files and records and any write there. The main side cannot
 *   name the home (`SOMA_AGENT_HOME` is this node's); its policy refuses the same on the facts this node answers.
 *   (Review round 2 of #1564) The same settings deny every write to the folders this node runs programs from outside the
 *   sandbox — the CLI's PATH, the agent's Node.js, the CLI's settings folder (`programFolders`): code planted there would
 *   read the key from outside the sandbox. One that holds the work root or the turn's folder refuses the spawn.
 *
 * The CLI gets `--plugin-dir <copy>` (or `--plugin-dir-no-mcp <copy>`) per bundle and `--project-config-root <root>`
 * after the frame's own arguments.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHECKOUT_GIT_UNWRITTEN } from '@soma/remote-node/checkout-git';
import {
  MAX_FRAME_DATA_BYTES,
  MAX_PROFILE_FILE_BYTES,
  PLUGIN_BUNDLE_HASH,
  type SpawnProfile,
} from '@soma/remote-node/frames';
import {
  layOutPluginBundle,
  MAX_PLUGIN_BUNDLE_BYTES,
  MAX_PLUGIN_INDEX_BYTES,
  PluginBundleError,
  type PluginBundleLayout,
  packPluginBundle,
  unpackPluginBundle,
} from '@soma/remote-node/plugin-bundle';
import { pathWithin, resolutionPlaces, rewritableThroughHardLink, TURN_TEMP_ROOTS } from './node-env';
import type { AgentHome } from './paths';

export class NodeProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeProfileError';
  }
}

/** What a `profile-read` call reads: a plugin bundle, a bundle's index (by the bundle's hash), or an upload. */
export type ProfileReadKind = 'plugin' | 'plugin-index' | 'upload';

/** One `profile-read` call: a piece of something the turn was offered, and its whole size. */
export type ProfileRead = (
  kind: ProfileReadKind,
  id: string,
  offset: number,
  length: number,
) => Promise<{ readonly size: number; readonly data: Buffer }>;

export interface MaterializeInput {
  readonly profile: SpawnProfile | undefined;
  /** Review round 1 of #1564 — this agent's home (and what a turn reaches in it): closed to the turn by its project settings. */
  readonly agentHome?: AgentHome;
  /**
   * Review round 2 of #1564 — the folders this node runs code from outside the sandbox ({@link programFolders}): no
   * command of a turn writes them (a program planted there would read the agent's key from outside the sandbox).
   */
  readonly programFolders?: readonly string[];
  /** The turn's folder (its real path, made by the executor). */
  readonly folder: string;
  /**
   * RN-9 (review K2) — that folder, already held open by the caller (the executor, since before an asynchronous check):
   * the uploads are written through it, not through {@link folder}'s path. Not closed here.
   */
  readonly folderFd?: number;
  /**
   * RN-9 (#1540, D6-c) — the card's chosen checkout (its real path, checked by the executor), where the CLI works and the
   * turn writes: held like the card's folder — no program folder in it or holding it, no project config root in it. The
   * uploads still go to {@link folder}. Absent: the card's folder is where the CLI works.
   */
  readonly checkout?: string;
  readonly pluginsDir: string;
  /** Where the turns' project config roots are made, one fresh folder each. */
  readonly projectConfigDir: string;
  /** The node's work root: no project config root may lie inside it (a turn writes there). */
  readonly workRoot?: string;
  readonly read: ProfileRead;
  /** Resolves once the turn's connection is there: the CLI may start. Awaited last, before the final checks. */
  readonly connected?: () => Promise<void>;
  readonly log?: (line: string) => void;
  /** Whether the agent can write `/`, where the plugins' stdio MCP servers start (tests replace it). */
  readonly launchDirWritable?: () => boolean;
}

/** What a turn's profile adds to the CLI's arguments, and the end of what it made for that turn alone. */
export interface MaterializedProfile {
  readonly args: string[];
  /** The turn is over: its project config root goes. Idempotent; never throws. */
  readonly release: () => void;
}

/** Everything `kind`/`id` holds, piece by piece, held to `cap` and to the size it says. */
async function fetchAll(read: ProfileRead, kind: ProfileReadKind, id: string, cap: number): Promise<Buffer> {
  const pieces: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { size, data } = await read(kind, id, received, MAX_FRAME_DATA_BYTES);
    if (!Number.isSafeInteger(size) || size < 0 || size > cap)
      throw new NodeProfileError(`the main side offered ${kind} ${id.slice(0, 12)} at a size over the cap`);
    received += data.length;
    if (received > size)
      throw new NodeProfileError(`the main side sent more of ${kind} ${id.slice(0, 12)} than its size`);
    pieces.push(data);
    if (received === size) return Buffer.concat(pieces);
    if (data.length === 0) throw new NodeProfileError(`the main side sent ${kind} ${id.slice(0, 12)} short`);
  }
}

/**
 * Whether `dir` holds nothing a bundle never holds (bot review of #1553): a bundle is plain folders and regular files,
 * no `.git` — so a link (say to an MCP config or a hook), a socket, a FIFO or a `.git` folder in a cached copy is
 * something the hash did not see, which the CLI would still load. The folder itself must be a real folder.
 */
function onlyBundleEntries(dir: string, top = true): boolean {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) return false;
  for (const name of fs.readdirSync(dir)) {
    if (top && name === '.git') return false;
    const entry = fs.lstatSync(path.join(dir, name));
    if (entry.isDirectory()) {
      if (!onlyBundleEntries(path.join(dir, name), false)) return false;
    } else if (!entry.isFile()) return false;
  }
  return true;
}

/** Whether `dir` is a copy of the bundle `hash`: nothing but what a bundle holds, and it packs to the hash. */
function holdsBundle(dir: string, hash: string): boolean {
  try {
    return onlyBundleEntries(dir) && packPluginBundle(dir).hash === hash;
  } catch {
    return false;
  }
}

/** How many pieces of a bundle are asked for at once: enough to keep a slow line busy while the answers travel. */
const READS_AT_ONCE = 4;
/** Two missing pieces of a bundle this close are asked for as one: a round trip costs more than these bytes. */
const NEAR_BYTES = 16 * 1024;
/** How many of the bundles kept here are searched for a file: each one costs a look per file, and they pile up. */
const BUNDLES_SEARCHED = 20;

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** When `file` last changed, or 0 when that cannot be read. */
function changedAt(file: string): number {
  try {
    return fs.lstatSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** The newest bundles this node keeps, the newest first (it is the likeliest to hold a file of the next). */
function cachedBundles(pluginsDir: string): string[] {
  try {
    return (
      fs
        .readdirSync(pluginsDir)
        .filter((name) => PLUGIN_BUNDLE_HASH.test(name))
        .map((name) => path.join(pluginsDir, name))
        // One that is gone by now, or cannot be looked at, goes last: the others still serve.
        .map((dir) => ({ dir, at: changedAt(dir) }))
        .sort((a, b) => b.at - a.at)
        .slice(0, BUNDLES_SEARCHED)
        .map(({ dir }) => dir)
    );
  } catch {
    return [];
  }
}

/** The bytes of `file` from the first of `bundles` that holds them at the same path. */
function heldFile(bundles: readonly string[], file: PluginBundleLayout['files'][number]): Buffer | undefined {
  for (const dir of bundles) {
    const full = path.join(dir, ...file.p.split('/'));
    try {
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size !== file.n) continue;
      const bytes = fs.readFileSync(full);
      if (sha256(bytes) === file.h) return bytes;
    } catch {
      // Not readable in this bundle.
    }
  }
  return undefined;
}

/**
 * Bundle `hash` out of the files this node's other bundles hold and, for the rest, pieces of it from the main side,
 * several at once. Undefined when the main side gives no index to do it by (an older one), or one that does not lead to
 * the bundle: it is then fetched whole, and the agent's log says why.
 */
async function fetchMissing(input: MaterializeInput, hash: string): Promise<Buffer | undefined> {
  const whole = (why: string): undefined => {
    input.log?.(`profile: plugin ${hash.slice(0, 12)}: fetching it whole (${why})`);
    return undefined;
  };
  let layout: PluginBundleLayout;
  try {
    layout = layOutPluginBundle(await fetchAll(input.read, 'plugin-index', hash, MAX_PLUGIN_INDEX_BYTES));
  } catch (error) {
    return whole(`no index: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { bytes, files } = layout;
  const bundles = cachedBundles(input.pluginsDir);
  const missing: Array<{ from: number; to: number }> = [];
  let lacking = 0;
  for (const file of files) {
    const held = heldFile(bundles, file);
    if (held) {
      held.copy(bytes, file.at);
      continue;
    }
    lacking++;
    const last = missing[missing.length - 1];
    if (last && file.at - last.to <= NEAR_BYTES) last.to = file.at + file.n;
    else missing.push({ from: file.at, to: file.at + file.n });
  }
  const pieces: Array<{ at: number; length: number }> = [];
  for (const { from, to } of missing) {
    for (let at = from; at < to; at += MAX_FRAME_DATA_BYTES)
      pieces.push({ at, length: Math.min(MAX_FRAME_DATA_BYTES, to - at) });
  }
  let next = 0;
  const readPieces = async () => {
    while (next < pieces.length) {
      const { at, length } = pieces[next++];
      try {
        const { data } = await input.read('plugin', hash, at, length);
        if (data.length === length) data.copy(bytes, at);
        // An index of a larger bundle asks past the end of this one: the hash below will not match.
        else next = pieces.length;
      } catch (error) {
        // The turn is refused now. A read already sent ends by its own time limit or with the turn's connection.
        next = pieces.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, pieces.length) }, readPieces));
  if (sha256(bytes) !== hash) return whole('its index is not of this bundle');
  const fetched = pieces.reduce((sum, piece) => sum + piece.length, 0);
  input.log?.(
    `profile: plugin ${hash.slice(0, 12)}: ${lacking} of ${files.length} files were not here, ${fetched} bytes fetched`,
  );
  return bytes;
}

/** The node's copy of bundle `hash`: the cached one when it still matches, else fetched, checked and put in place. */
async function ensureBundle(input: MaterializeInput, hash: string): Promise<string> {
  const dir = path.join(input.pluginsDir, hash);
  const tag = hash.slice(0, 12);
  if (holdsBundle(dir, hash)) {
    input.log?.(`profile: plugin ${tag} reused`);
    return dir;
  }
  const bytes =
    (await fetchMissing(input, hash)) ?? (await fetchAll(input.read, 'plugin', hash, MAX_PLUGIN_BUNDLE_BYTES));
  if (sha256(bytes) !== hash)
    throw new NodeProfileError(`plugin ${tag}: the bytes the main side sent do not match the bundle's hash`);
  fs.mkdirSync(input.pluginsDir, { recursive: true, mode: 0o700 });
  const incoming = path.join(input.pluginsDir, `.incoming-${randomBytes(6).toString('hex')}`);
  try {
    unpackPluginBundle(bytes, incoming);
    // Whatever is there — a folder, or a link (even a dangling one) — is looked at, not followed.
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
      // Another turn may have put the same bundle in place meanwhile; otherwise the old copy no longer matched.
      if (holdsBundle(dir, hash)) return dir;
      const stale = path.join(input.pluginsDir, `.stale-${randomBytes(6).toString('hex')}`);
      fs.renameSync(dir, stale);
      fs.rmSync(stale, { recursive: true, force: true });
    }
    fs.renameSync(incoming, dir);
  } catch (error) {
    if (error instanceof PluginBundleError) throw new NodeProfileError(`plugin ${tag}: ${error.message}`);
    // Lost a race to an identical copy: that one serves.
    if (!holdsBundle(dir, hash)) throw error;
  } finally {
    fs.rmSync(incoming, { recursive: true, force: true });
  }
  input.log?.(`profile: plugin ${tag} fetched`);
  return dir;
}

/** The CLI's staging folder for atomic writes, relative to a project config root: the only thing a root may hold. */
const CLI_STAGING_DIR = ['.claude', '.cc-writes'] as const;
/** The project MCP config the CLI looks for in the root and every folder above it. */
const MCP_FILE = '.mcp.json';
/** Where the plugins' stdio MCP servers start (the main side wrapped them so: `src/sandbox/mcp-launch-dir.ts`). */
const MCP_LAUNCH_DIR = '/';

function isWithin(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** What `root` holds apart from the CLI's staging folder (plain folders, no links), relative to it. */
function foreignEntries(root: string): string[] {
  const foreign: string[] = [];
  let dir = root;
  for (const [depth, allowed] of CLI_STAGING_DIR.entries()) {
    const prefix = CLI_STAGING_DIR.slice(0, depth);
    for (const name of fs.readdirSync(dir)) if (name !== allowed) foreign.push(path.join(...prefix, name));
    const next = path.join(dir, allowed);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch {
      break;
    }
    if (!stat.isDirectory()) {
      foreign.push(path.join(...prefix, allowed));
      break;
    }
    dir = next;
  }
  return foreign;
}

/**
 * A fresh project config root for one turn, checked as the main host checks its own (review R1 of #1553): made under
 * `projectConfigDir` (a plain folder, not a link), holding nothing but the CLI's staging tree, outside the work root and
 * the turn's folder, and with no `.mcp.json` in any folder above it. Throws {@link NodeProfileError} otherwise.
 */
function makeProjectConfigRoot(input: MaterializeInput): string {
  const parent = input.projectConfigDir;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentStat = fs.lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
    throw new NodeProfileError('the project config folder is not a plain folder');
  const realParent = fs.realpathSync(parent);
  for (const writable of [input.workRoot, input.folder, input.checkout]) {
    if (writable === undefined) continue;
    let realWritable: string;
    try {
      realWritable = fs.realpathSync(writable);
    } catch {
      realWritable = path.resolve(writable);
    }
    if (isWithin(realParent, realWritable) || isWithin(path.resolve(parent), path.resolve(writable)))
      throw new NodeProfileError('the project config folder lies inside a folder a turn writes');
  }
  // The CLI looks for a project MCP config in every folder above the root, up to /.
  for (let dir = realParent; ; dir = path.dirname(dir)) {
    let found = false;
    try {
      fs.lstatSync(path.join(dir, MCP_FILE));
      found = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new NodeProfileError(`could not check for ${MCP_FILE}`);
    }
    if (found)
      throw new NodeProfileError(
        `a ${MCP_FILE} lies above the project config root, and the CLI would start its servers`,
      );
    if (path.dirname(dir) === dir) break;
  }
  const root = fs.mkdtempSync(path.join(realParent, 'turn-'));
  const foreign = foreignEntries(root);
  if (foreign.length > 0) {
    fs.rmSync(root, { recursive: true, force: true });
    throw new NodeProfileError(`the project config root holds ${foreign.join(', ')}`);
  }
  return root;
}

/**
 * Review round 1 of #1564 (P1) — the project settings that close the agent home to the turn, in its fresh root: the
 * sandbox's `denyRead` of the home with `allowRead` for what a turn reaches there (`turnReachable` — a carve-out of the
 * project's own deny, which the CLI keeps), and the file tools' `deny` rules — the settings files (`*.json`: the key,
 * the node's own config), the turn records, the logs, the project roots — and no edit anywhere in it. Every spelling:
 * as configured, and the real path.
 */
/**
 * Review round 2 of #1564 — the folders this node runs code from outside the sandbox, absolute: each folder of the
 * CLI's `PATH` (its own git, its hooks' and MCP servers' programs, by name), the folders of `programs` (the agent's
 * Node.js and entry point — what a relayed MCP server starts — bot review at f3af6e14) and the CLI's
 * settings folder when the env names one (else it is `~/.claude`, a hidden entry the main side's sandbox-off profile
 * already keeps). A program folder below the home widens to the home's entry holding it (`~/n/bin` → `~/n`: a program
 * there is often a link into its siblings — `lib/`). Relative `PATH` entries name nothing to deny and are left out.
 */
export function programFolders(
  env: Readonly<Record<string, string | undefined>>,
  programs: readonly string[],
  /**
   * Bot reviews of #1564 at 007934b6 · 0c20ced4 — the turn-writable roots (the work root, the temp folders): a program
   * whose resolution passes through one stands for `/` (refused).
   */
  writable: readonly string[] = [],
): string[] {
  const home = env.HOME !== undefined && path.isAbsolute(env.HOME) ? path.resolve(env.HOME) : undefined;
  const folders = new Set<string>();
  const add = (folder: string) => {
    const resolved = path.resolve(folder);
    folders.add(resolved);
    if (home !== undefined && resolved !== home && isWithin(resolved, home)) {
      folders.add(path.join(home, path.relative(home, resolved).split(path.sep)[0]));
    }
  };
  for (const entry of (env.PATH ?? '').split(path.delimiter)) if (path.isAbsolute(entry)) add(entry);
  // Bot review of #1564 at 1c1eb4b4 — a program reached through links: the folder of each link on the way and of
  // where it lands; one that does not resolve is `/` (which holds the work root: the spawn is refused).
  // Bot review at fb541cc1 (P1) — both readings of a spelling with `..`: as the OS walks it (the link's `..`) and as
  // Node.js collapses a script's path first.
  const roots = writable.flatMap((root) => [root, realOr(root)]);
  for (const program of programs) {
    if (!path.isAbsolute(program)) continue;
    for (const spelling of new Set([program, path.resolve(program)])) {
      add(path.dirname(spelling));
      for (const place of resolutionPlaces(spelling) ?? ['/.']) add(path.dirname(place));
      const steps = resolutionPlaces(spelling, { everyStep: true }) ?? [];
      if (steps.some((step) => roots.some((root) => pathWithin(step, root)))) add('/');
      // Required bot review of #1564 at 7560a189 (P1) — a program a turn could rewrite through a hard link: `/` too.
      if (rewritableThroughHardLink(spelling, roots)) add('/');
    }
  }
  if (env.CLAUDE_CONFIG_DIR !== undefined && path.isAbsolute(env.CLAUDE_CONFIG_DIR)) add(env.CLAUDE_CONFIG_DIR);
  return [...folders];
}

/**
 * Review round 2 of #1564 — the `Edit` deny rules (the CLI adds their paths to the sandbox's `denyWrite`) for each
 * program folder, as given and as it really is. One that holds the work root or the turn's folder refuses the spawn (bot
 * review at 718a1319): a turn writes there, and it must never be both written by a turn and run from by the node (the
 * CLI's PATH leaves such folders out already — `runnablePath`).
 */
function programFolderRules(input: MaterializeInput): string[] {
  const keep = [input.workRoot, input.folder].filter((p): p is string => p !== undefined).map((p) => realOr(p));
  const writable = [...keep, ...TURN_TEMP_ROOTS.flatMap((p) => [p, realOr(p)])];
  // RN-9 (#1540) — a turn in a chosen checkout writes it: no program folder in it, and none holding it.
  const checkout = input.checkout === undefined ? [] : [...new Set([input.checkout, realOr(input.checkout)])];
  const rules: string[] = [];
  for (const folder of input.programFolders ?? []) {
    for (const spelling of new Set([folder, realOr(folder)])) {
      if (checkout.some((p) => isWithin(p, spelling) || isWithin(spelling, p))) {
        throw new NodeProfileError(
          `a folder this node runs programs from (${spelling}) holds or lies inside the chosen checkout`,
        );
      }
      if (keep.some((p) => isWithin(p, spelling))) {
        throw new NodeProfileError(`a folder this node runs programs from holds the work root or the turn's folder`);
      }
      // Review round 3 of #1564 — an owner's sandbox-off turn writes the whole work root and the temp folder.
      if (writable.some((p) => isWithin(spelling, p))) {
        throw new NodeProfileError(
          `a folder this node runs programs from lies inside the work root or the temp folder`,
        );
      }
      rules.push(`Edit(/${spelling})`, `Edit(/${spelling}/**)`);
    }
  }
  return rules;
}

/** `p`'s real path, or `p` resolved when it is not there. */
function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * RN-9 (#1540, review K8 · K8') — a turn in a chosen checkout writes the checkout, never what of its `.git` is
 * configuration (git runs it outside any sandbox when the owner uses the checkout himself): sandbox `denyWrite` and
 * file-tool `Edit` deny for each name of {@link CHECKOUT_GIT_UNWRITTEN} (each and what is under it), by both spellings of
 * the checkout. The sandbox's write rules are an allow list with denies inside it — a deeper allow cannot re-open a
 * denied folder — so git's content (objects, refs, logs, the index, HEAD …) stays writable and the rest is named; what a
 * name cannot cover (a pointer elsewhere, a hooks path, an include) the node's git setup check refuses at every spawn
 * (`checkout.ts`). Each deny also keeps `.git` itself from being moved or replaced: the sandbox refuses removing or
 * creating every folder above a denied path. For every such turn — the owner's sandbox-off ones too (that lifts the
 * folder rule, not this).
 */
function checkoutGitGuards(checkout: string | undefined): { denyWrite: string[]; edit: string[] } {
  if (checkout === undefined) return { denyWrite: [], edit: [] };
  const spellings = [...new Set([checkout, realOr(checkout)])];
  const denyWrite = spellings.flatMap((c) => CHECKOUT_GIT_UNWRITTEN.map((name) => path.join(c, '.git', name)));
  const edit = spellings.flatMap((c) =>
    CHECKOUT_GIT_UNWRITTEN.flatMap((name) => [`Edit(/${c}/.git/${name})`, `Edit(/${c}/.git/${name}/**)`]),
  );
  return { denyWrite, edit };
}

function writeAgentHomeSettings(
  root: string,
  agentHome: AgentHome,
  programRules: readonly string[] = [],
  guards: { readonly denyWrite: readonly string[]; readonly edit: readonly string[] } = { denyWrite: [], edit: [] },
): void {
  let real = agentHome.home;
  try {
    real = fs.realpathSync(agentHome.home);
  } catch {
    // Not there: the configured spelling alone.
  }
  const spellings = [...new Set([agentHome.home, real])];
  const parts = agentHome.reachable.map((folder) => path.relative(agentHome.home, folder));
  const settings = {
    permissions: {
      deny: spellings
        .flatMap((home) => [
          `Read(/${home}/*.json)`,
          `Read(/${home}/*.json.*)`,
          `Read(/${home}/run/*.json)`,
          `Read(/${home}/logs/**)`,
          `Read(/${home}/project-config/**)`,
          `Edit(/${home})`,
          `Edit(/${home}/**)`,
        ])
        .concat(programRules, guards.edit),
    },
    sandbox: {
      filesystem: {
        denyRead: spellings,
        allowRead: [...new Set(spellings.flatMap((home) => parts.map((part) => path.join(home, part))))],
        ...(guards.denyWrite.length > 0 ? { denyWrite: [...guards.denyWrite] } : {}),
      },
    },
  };
  const dir = path.join(root, '.claude');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
}

function launchDirWritable(): boolean {
  try {
    fs.accessSync(MCP_LAUNCH_DIR, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The turn's folder, held open: an upload is written from it, wherever it is now (`ANCHORED_WRITE`). */
function pinFolder(folder: string): number {
  try {
    return fs.openSync(
      fs.realpathSync(folder),
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    );
  } catch {
    throw new NodeProfileError('the task folder is not a folder');
  }
}

/** The program that writes from the open folder: Apple's (and every Linux's) perl, which has `fchdir` (`turn-files.ts`). */
const PERL = '/usr/bin/perl';
/**
 * Write stdin (`size` bytes) to the file `parts` names below the folder open as fd 3: change into that open folder
 * (`fchdir`), then into each folder step opened relative to the last with `O_DIRECTORY|O_NOFOLLOW` (a missing one made
 * first, 0700); the last step, if there, must be a regular file by `lstat`; the bytes go to a new staged file
 * (`O_CREAT|O_EXCL|O_NOFOLLOW`, 0600) in that folder, renamed onto the last step once whole. Each refusal is its own
 * exit code; a staged file left by a failure is removed.
 */
const ANCHORED_WRITE = `use strict;
use Fcntl qw(O_RDONLY O_WRONLY O_CREAT O_EXCL O_NOFOLLOW O_DIRECTORY S_ISREG);
my ($size, $staged, @parts) = @ARGV;
open(my $root, '<&=', 3) or exit 10;
chdir($root) or exit 10;
my $last = pop @parts;
defined $last or exit 13;
for my $p (@parts) {
  if (!lstat($p)) { mkdir($p, 0700) or $!{EEXIST} or exit 11; }
  sysopen(my $d, $p, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or exit 12;
  chdir($d) or exit 12;
  close($d);
}
if (my @l = lstat($last)) { S_ISREG($l[2]) or exit 14; }
sysopen(my $f, $staged, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or exit 15;
binmode(STDIN);
my $total = 0;
my $buf;
while (1) {
  my $n = sysread(STDIN, $buf, 65536);
  if (!defined $n) { unlink($staged); exit 16; }
  last if $n == 0;
  my $off = 0;
  while ($off < $n) {
    my $w = syswrite($f, $buf, $n - $off, $off);
    if (!defined $w) { unlink($staged); exit 16; }
    $off += $w;
  }
  $total += $n;
}
if (!close($f)) { unlink($staged); exit 16; }
if ($total != $size) { unlink($staged); exit 17; }
if (!rename($staged, $last)) { unlink($staged); exit 18; }
exit 0;
`;
const WRITE_REFUSALS: Readonly<Record<number, string>> = {
  10: 'the task folder could not be reached',
  11: 'a folder of its place could not be made',
  12: 'its place leaves the task folder',
  13: 'it has no place',
  14: 'something else is there',
  15: 'it could not be staged',
  16: 'it could not be written',
  17: 'not all of it arrived',
  18: 'it could not be put in place',
};

/** Write `bytes` to `parts` below the open folder `fd` (see {@link ANCHORED_WRITE}); rejects with the refusal. */
function writeAnchored(fd: number, parts: readonly string[], bytes: Buffer): Promise<void> {
  // Not named after the upload: a name as long as a file name may be has no room for a suffix.
  const staged = `.upload-incoming-${randomBytes(8).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const child = spawn(PERL, ['-e', ANCHORED_WRITE, '--', String(bytes.length), staged, ...parts], {
      stdio: ['pipe', 'ignore', 'ignore', fd],
    });
    child.on('error', () => reject(new NodeProfileError('the task folder could not be written on this node')));
    child.stdin?.on('error', () => undefined);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new NodeProfileError(WRITE_REFUSALS[code ?? -1] ?? 'it could not be written'));
    });
    child.stdin?.end(bytes);
  });
}

/**
 * Put one upload at its place in the folder (review R1 of #1553): the bytes are fetched first, then written through the
 * folder held open from before the fetch — every step opened from the one before, no link followed, nothing but a
 * regular file at the end, whole, of its size. A folder moved or swapped for a link while the bytes arrive changes
 * nothing: the write goes into the turn's own folder, or is refused.
 */
async function placeUpload(
  input: MaterializeInput,
  folderFd: number,
  upload: { readonly id: string; readonly path: string; readonly size: number },
): Promise<void> {
  const bytes = await fetchAll(input.read, 'upload', upload.id, MAX_PROFILE_FILE_BYTES);
  if (bytes.length !== upload.size)
    throw new NodeProfileError(`upload ${upload.path}: ${bytes.length} bytes came, ${upload.size} were offered`);
  try {
    await writeAnchored(folderFd, upload.path.split('/'), bytes);
  } catch (error) {
    throw new NodeProfileError(`upload ${upload.path}: ${(error as Error).message}`);
  }
}

/**
 * Make the profile: what the CLI's arguments get for it, and its release (the turn's project config root goes). Throws
 * (the spawn is then refused) when it cannot be made — nothing it made is left behind then.
 */
export async function materializeProfile(input: MaterializeInput): Promise<MaterializedProfile> {
  const { profile } = input;
  if (!profile) {
    await input.connected?.();
    return { args: [], release: () => undefined };
  }
  const noMcp = new Set(profile.noMcp ?? []);
  // The plugins' stdio MCP servers start from /: one the agent could write is no place to start them from.
  if (profile.plugins.some((hash) => !noMcp.has(hash)) && (input.launchDirWritable ?? launchDirWritable)())
    throw new NodeProfileError(
      `${MCP_LAUNCH_DIR} is writable by the agent, so a plugin's MCP server could not start safely`,
    );
  // The card folder is held now, before anything is awaited (bot review of #1553): it is the folder the executor
  // checked in this same step, and the uploads go into it whatever its path names by the time their bytes arrive.
  const ownFd = profile.uploads.length > 0 && input.folderFd === undefined;
  const folderFd = profile.uploads.length > 0 ? (input.folderFd ?? pinFolder(input.folder)) : undefined;
  try {
    const args: string[] = [];
    const copies: Array<{ hash: string; dir: string }> = [];
    for (const hash of profile.plugins) {
      const dir = await ensureBundle(input, hash);
      copies.push({ hash, dir });
      args.push(noMcp.has(hash) ? '--plugin-dir-no-mcp' : '--plugin-dir', dir);
    }
    if (folderFd !== undefined) for (const upload of profile.uploads) await placeUpload(input, folderFd, upload);
    await input.connected?.();
    // The copies were checked before the uploads and the connection were awaited: checked again now, with nothing awaited
    // between here and the CLI's start — one another turn changed meanwhile is not the bundle this turn was given.
    for (const { hash, dir } of copies) {
      if (!holdsBundle(dir, hash))
        throw new NodeProfileError(`plugin ${hash.slice(0, 12)} changed while the turn's profile was made`);
    }
    const root = makeProjectConfigRoot(input);
    if (input.agentHome !== undefined) {
      try {
        writeAgentHomeSettings(root, input.agentHome, programFolderRules(input), checkoutGitGuards(input.checkout));
      } catch (error) {
        fs.rmSync(root, { recursive: true, force: true });
        throw error instanceof NodeProfileError
          ? error
          : new NodeProfileError("the turn's project settings could not be written");
      }
    } else if (input.checkout !== undefined) {
      // RN-9 (review K8) — a turn in a checkout runs only with the settings that keep it off the git hooks and config.
      fs.rmSync(root, { recursive: true, force: true });
      throw new NodeProfileError(
        "a turn in a chosen checkout needs its project settings, and this node's home is not named",
      );
    }
    args.push('--project-config-root', root);
    let released = false;
    return {
      args,
      release: () => {
        if (released) return;
        released = true;
        try {
          fs.rmSync(root, { recursive: true, force: true });
        } catch {
          // Gone already, or not ours to remove any more.
        }
      },
    };
  } finally {
    if (folderFd !== undefined && ownFd) fs.closeSync(folderFd);
  }
}
