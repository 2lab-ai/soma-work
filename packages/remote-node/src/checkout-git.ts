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
 *   own, denied above); `core.fsmonitor` names no program.
 */
import * as path from 'node:path';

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
  return undefined;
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
  const allowed = ['state', 'dotGit', 'gitDir', 'common', 'pointers', 'hooks', 'fsmonitor', 'configFiles'];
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
  };
}
