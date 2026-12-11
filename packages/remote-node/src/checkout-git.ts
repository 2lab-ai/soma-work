/**
 * RN-9 (#1540, review K8') — a card's chosen checkout is its owner's real repository: git runs programs from it outside
 * any sandbox when the owner uses it himself (hooks, an fsmonitor, whatever its configuration names). A turn must never
 * be able to put one there. Two layers, both sides of the wire share them:
 *
 * - what a turn may not write inside `<checkout>/.git` ({@link CHECKOUT_GIT_UNWRITTEN}): the node's sandbox and file
 *   tools deny these names. The sandbox cannot re-open a folder inside a denied one (its write rules are an allow list
 *   with denies inside it, never an allow inside a deny), so git's content — objects, refs, logs, the index, HEAD —
 *   stays writable and everything that is configuration is named;
 * - what the checkout's git setup must be, judged on the node's answer ({@link CheckoutGitSetup}) when the owner
 *   chooses the checkout (main side) and at every spawn (the node): its git folder and common folder are exactly
 *   `<checkout>/.git`, a real folder holding no pointer to another (`commondir`, `gitdir`); git's hooks folder
 *   (`core.hooksPath` applied) and every configuration file git reads lie where no turn writes (or are the git folder's
 *   own, denied above); `core.fsmonitor` names no program; review R3 R2 — every file an `include.path` or
 *   `includeIf.*.path` names (read or not: missing, empty) lies where no turn writes, and each can be placed for certain;
 *   review R3 R3 — and so does every program the owner's configuration makes git run (its first word as git finds it).
 */
import * as path from 'node:path';

/**
 * RN-9 (review C3 · C3b) — the one reason sent across the node boundary for a checkout this node's check refused (a
 * spawn in it, a read of it): the check's own words can quote git (a config key — a URL-scoped credential helper's
 * carries URL userinfo), so they stay in the node's log.
 */
export const CHECKOUT_REFUSED_REASON = 'checkout refused by the node’s check';

/** Names inside `<checkout>/.git` no turn writes (each, and what is under it). */
export const CHECKOUT_GIT_UNWRITTEN: readonly string[] = [
  'config',
  'config.worktree',
  'hooks',
  'commondir',
  'gitdir',
  'info',
  'worktrees',
  'modules',
];

/** The most configuration files one answer names. */
export const MAX_GIT_CONFIG_FILES = 16;
/** Review R3 R2 · R3 — the most configuration values one answer places (includes; programs), and places per value. */
export const MAX_GIT_CONFIG_VALUES = 64;
export const MAX_GIT_VALUE_PLACES = 64;

/**
 * Review R3 R2 · R3 — one configuration value that makes git read a file or run a program, as the node places it: the
 * key as git lists it, and where it leads (each link on the way and where it lands, as real paths — for a program looked
 * up in the PATH, each place searched before it too) — or why it cannot be placed for certain (then refused).
 */
export type GitConfigPlace =
  | { readonly key: string; readonly places: readonly string[] }
  | { readonly key: string; readonly unsure: string };

const MAX_PATH = 4096;
const DOT_GIT_KINDS = ['directory', 'file', 'symlink', 'other', 'missing'] as const;
const POINTERS = ['commondir', 'gitdir'] as const;

/** The node's answer about a checkout's git setup — or that git could not say. */
export type CheckoutGitSetup =
  | {
      readonly state: 'read';
      /** `<checkout>/.git` as `lstat` sees it. */
      readonly dotGit: (typeof DOT_GIT_KINDS)[number];
      /** `git rev-parse --path-format=absolute --git-dir`, and `--git-common-dir`. */
      readonly gitDir: string;
      readonly common: string;
      /** Which of `commondir` and `gitdir` are in `<checkout>/.git`. */
      readonly pointers: readonly string[];
      /** Where git runs hooks from (`--git-path hooks`: `core.hooksPath` applied), as a real path. */
      readonly hooks: string;
      /** The last `core.fsmonitor` value (`true`: named without a value); absent when it is not set. */
      readonly fsmonitor?: string | true;
      /** The configuration files git read, as real paths. */
      readonly configFiles: readonly string[];
      /**
       * Review R3 R2 — the files `include.path` and `includeIf.*.path` name (whether git read them or not: a missing or
       * empty one is read as soon as a turn makes or fills it).
       */
      readonly includes: readonly GitConfigPlace[];
      /**
       * Review R3 R3 — the programs the owner's configuration makes git run (filters, drivers, pager, editor, the ssh
       * command, credential helpers, gpg programs, `!` aliases …), each placed as git finds it.
       */
      readonly programs: readonly GitConfigPlace[];
    }
  | { readonly state: 'unknown'; readonly reason: string };

/** `inner` is `outer` or below it (both absolute, normalised). */
function within(outer: string, inner: string): boolean {
  if (outer === '/') return inner.startsWith('/');
  return inner === outer || inner.startsWith(`${outer}/`);
}

/**
 * `value` as git reads a boolean (`git_parse_maybe_bool`): true, false — or undefined when it is not one (for
 * `core.fsmonitor`, then a program to run).
 */
function gitBoolean(value: string | true): boolean | undefined {
  if (value === true) return true;
  const v = value.trim().toLowerCase();
  if (v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === 'false' || v === 'no' || v === 'off' || v === '') return false;
  if (/^[-+]?\d+$/.test(v)) return Number(v) !== 0;
  return undefined;
}

/**
 * Why git in `checkout` (a real path) could run what a turn wrote, or undefined. `writable`: the folders a turn on this
 * node writes besides the checkout (the allowed roots — other cards' checkouts —, the work root, the temp folders).
 */
export function checkoutGitProblem(
  checkout: string,
  setup: CheckoutGitSetup,
  writable: readonly string[] = [],
): string | undefined {
  if (setup.state === 'unknown') return `git could not say how the checkout is set up (${setup.reason})`;
  const gitFolder = path.join(checkout, '.git');
  if (setup.dotGit !== 'directory') {
    return setup.dotGit === 'missing'
      ? 'it has no .git folder'
      : `its .git is a ${setup.dotGit}, not a folder — git would take its repository from elsewhere`;
  }
  if (setup.gitDir !== gitFolder) return `its git folder is ${setup.gitDir}, not ${gitFolder}`;
  if (setup.common !== gitFolder) {
    return `its git common folder is ${setup.common}, not ${gitFolder} (a commondir points elsewhere)`;
  }
  if (setup.pointers.length > 0) {
    return `its git folder holds ${setup.pointers.join(' and ')} — a pointer to another git folder`;
  }
  const written = (p: string) => [checkout, ...writable].some((folder) => within(folder, p));
  if (setup.hooks !== path.join(gitFolder, 'hooks') && written(setup.hooks)) {
    return `git runs its hooks from ${setup.hooks} (core.hooksPath), a folder a turn writes`;
  }
  if (setup.fsmonitor !== undefined && gitBoolean(setup.fsmonitor) === undefined) {
    return 'its core.fsmonitor names a program git runs outside the sandbox';
  }
  const own = new Set(['config', 'config.worktree'].map((name) => path.join(gitFolder, name)));
  const file = setup.configFiles.find((f) => !own.has(f) && written(f));
  if (file) return `git reads its configuration from ${file}, a file a turn writes`;
  for (const include of setup.includes) {
    if ('unsure' in include) {
      return `git's ${include.key} names a configuration file this node cannot place for certain (${include.unsure})`;
    }
    const place = include.places.find((p) => !own.has(p) && written(p));
    if (place) {
      return `git's ${include.key} reads configuration from ${place}, where a turn writes (a missing or empty file there is made or filled at will)`;
    }
  }
  for (const program of setup.programs) {
    if ('unsure' in program) {
      return `git's ${program.key} runs a program this node cannot place for certain (${program.unsure})`;
    }
    const place = program.places.find(written);
    if (place) return `git's ${program.key} runs a program from ${place}, where a turn writes`;
  }
  return undefined;
}

/** Review R3 R2 · R3 — a list of placed configuration values read from the wire. Throws when it is not one. */
function configPlaces(value: unknown, what: string): GitConfigPlace[] {
  if (!Array.isArray(value) || value.length > MAX_GIT_CONFIG_VALUES)
    throw new Error(`the git setup’s ${what} are malformed`);
  return value.map((item, i) => {
    const raw = item as Record<string, unknown>;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error(`the git setup’s ${what} are malformed`);
    const key = raw.key;
    // Shown to people: no control character, bounded.
    if (typeof key !== 'string' || key.length === 0 || key.length > 256 || /[\0-\x1f\x7f]/.test(key)) {
      throw new Error(`the git setup’s ${what} name no key`);
    }
    const keys = Object.keys(raw);
    if (keys.length === 2 && typeof raw.unsure === 'string') {
      return { key, unsure: raw.unsure.slice(0, 512).replace(/[\0-\x1f\x7f]/g, ' ') };
    }
    const places = raw.places;
    if (keys.length !== 2 || !Array.isArray(places) || places.length === 0 || places.length > MAX_GIT_VALUE_PLACES) {
      throw new Error(`the git setup’s ${what} are malformed`);
    }
    return { key, places: places.map((p, j) => absolute(p, `${what} ${i} place ${j}`)) };
  });
}

function absolute(value: unknown, what: string): string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.length > MAX_PATH ||
    value.includes('\0') ||
    path.posix.normalize(value) !== value
  ) {
    throw new Error(`${what} is not an absolute path`);
  }
  return value;
}

/** The answer read from its wire form (JSON). Throws when it is not one. */
export function decodeCheckoutGitSetup(text: string | undefined): CheckoutGitSetup {
  if (text === undefined) throw new Error('the git setup is missing');
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('the git setup is not an object');
  const keys = Object.keys(raw);
  if (raw.state === 'unknown') {
    if (keys.length !== 2 || typeof raw.reason !== 'string') throw new Error('the git setup is malformed');
    return { state: 'unknown', reason: raw.reason.slice(0, 512) };
  }
  const allowed = [
    'state',
    'dotGit',
    'gitDir',
    'common',
    'pointers',
    'hooks',
    'fsmonitor',
    'configFiles',
    'includes',
    'programs',
  ];
  if (raw.state !== 'read' || keys.some((key) => !allowed.includes(key))) throw new Error('the git setup is malformed');
  if (!DOT_GIT_KINDS.includes(raw.dotGit as never)) throw new Error('the git setup names no .git kind');
  const pointers = raw.pointers;
  if (!Array.isArray(pointers) || pointers.some((p) => !POINTERS.includes(p as never))) {
    throw new Error('the git setup’s pointers are malformed');
  }
  const files = raw.configFiles;
  if (!Array.isArray(files) || files.length > MAX_GIT_CONFIG_FILES) {
    throw new Error('the git setup’s configuration files are malformed');
  }
  const fsmonitor = raw.fsmonitor;
  if (fsmonitor !== undefined && fsmonitor !== true && (typeof fsmonitor !== 'string' || fsmonitor.length > MAX_PATH)) {
    throw new Error('the git setup’s fsmonitor is malformed');
  }
  return {
    state: 'read',
    dotGit: raw.dotGit as (typeof DOT_GIT_KINDS)[number],
    gitDir: absolute(raw.gitDir, 'the git folder'),
    common: absolute(raw.common, 'the git common folder'),
    pointers: [...new Set(pointers as string[])],
    hooks: absolute(raw.hooks, 'the hooks folder'),
    ...(fsmonitor !== undefined ? { fsmonitor: fsmonitor as string | true } : {}),
    configFiles: files.map((f, i) => absolute(f, `configuration file ${i}`)),
    includes: configPlaces(raw.includes, 'includes'),
    programs: configPlaces(raw.programs, 'programs'),
  };
}
