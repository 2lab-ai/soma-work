/**
 * RN-9 (#1540, review R3 R2 · R3) — what the owner's own git configuration makes git read or run, placed on this node's
 * disk, from the same `git config --list -z --show-origin` answer the git setup comes from:
 *
 * - R2: the files `include.path` and `includeIf.*.path` name, placed whether git read them or not — a missing or empty
 *   file is read as soon as a turn makes or fills it — as git resolves them: `~/` from the home, a relative path from
 *   the folder of the file that names it;
 * - R3: the programs git runs from the owner's configuration (filters, diff and merge drivers, pager, editor, the ssh
 *   command, credential helpers, gpg programs, `!` aliases …): the first word as git (or its shell) finds it —
 *   absolute, relative to the work tree, or looked up in the PATH (each folder searched before it too) — with each link
 *   on its way.
 *
 * What cannot be placed for certain (`~user/`, a launcher such as `sh` or `node`, more than one command, an expansion in
 * a program's name) is said so and refused by the judge (`checkoutGitProblem`), naming the key. Facts only: nothing is
 * created, run or opened for writing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type GitConfigPlace, MAX_GIT_VALUE_PLACES } from '@soma/remote-node/checkout-git';
import { resolutionPlaces } from './node-env';

/** One entry of `git config --list -z --show-origin`: where it was read, its key (as git lists it) and value. */
export interface GitConfigEntry {
  /** `file:<path>` (relative to the folder git ran in for the repository's own), `command line:`, `blob:…` … */
  readonly origin: string;
  readonly key: string;
  /** Absent: the key is named without a value (a boolean true). */
  readonly value?: string;
}

/** The entries of `git config --list -z --show-origin` output: `<origin> NUL <key> [LF <value>] NUL` each. */
export function parseGitConfigList(output: string): GitConfigEntry[] {
  const fields = output.split('\0');
  const entries: GitConfigEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entry = fields[i + 1];
    const lf = entry.indexOf('\n');
    entries.push(
      lf < 0
        ? { origin: fields[i], key: entry.toLowerCase() }
        : { origin: fields[i], key: entry.slice(0, lf).toLowerCase(), value: entry.slice(lf + 1) },
    );
  }
  return entries;
}

/** `p`'s real path; when it does not exist, its nearest existing folder's real path with the rest appended. */
function realOrNearest(p: string): string {
  const rest: string[] = [];
  let at = p;
  for (let i = 0; i < 64; i += 1) {
    try {
      return path.join(fs.realpathSync.native(at), ...rest.reverse());
    } catch {
      if (at === '/') break;
      rest.push(path.basename(at));
      at = path.dirname(at);
    }
  }
  return p;
}

/** Places, each a real path — or why they cannot be given for certain. */
export type Placed = { readonly places: readonly string[] } | { readonly unsure: string };

/** Most links followed on one path (as the system: past that, it gives up too). */
const MAX_LINKS = 40;

/**
 * Where an absolute `p` leads, walked as the system resolves it — name by name, a link followed before a `..` after it is
 * applied (review R4 L2: collapsed first, a `..` after a linked folder places outside the checkout a file the system
 * finds inside) — as real paths (case and all, as the disk spells them): each link on its way (a turn writing the folder
 * of one re-points it) and where it lands. A name not there (yet), or not looked into: where it would be, the rest of the
 * path below it (review R4 L1: a link to a file not made yet is placed where that file would be made, not at the link —
 * whoever writes there makes it), and each folder a `..` leaves (review R5 M1: a turn writing where that folder is
 * swaps it for a link, and the `..` leads elsewhere). Not placed for certain: a `..` after such a name (where it leads
 * depends on what is made there), more than {@link MAX_LINKS} links, a link that cannot be read.
 */
export function placesOf(p: string): Placed {
  const walked = walkPath(p);
  return 'unsure' in walked ? walked : { places: walked.places };
}

/**
 * {@link placesOf}'s walk: where it lands first (a refusal names it when it is written), then each link and each folder
 * a `..` left, in the order walked — and which of them are such folders (`left`).
 */
export function walkPath(
  p: string,
): { readonly places: readonly string[]; readonly left: readonly string[] } | { readonly unsure: string } {
  if (!path.isAbsolute(p)) return { unsure: 'a path that is not absolute' };
  const places: string[] = [];
  const left: string[] = [];
  let pending = p.split('/').filter(Boolean);
  let at = '/';
  let links = 0;
  while (pending.length > 0) {
    const name = pending.shift() as string;
    if (name === '.') continue;
    if (name === '..') {
      // `at` is a real folder (every link before it followed): its parent is where the system goes — through `at`,
      // which a turn writing where it is could swap for a link (review R5 M1).
      if (at !== '/') {
        const folder = realOrNearest(at);
        places.push(folder);
        left.push(folder);
      }
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, name);
    let isLink: boolean;
    try {
      isLink = fs.lstatSync(next).isSymbolicLink();
    } catch {
      const rest = pending.filter((n) => n !== '.');
      if (rest.includes('..')) return { unsure: `${next} is not there, and a \`..\` after it leads where it will be` };
      return { places: [...new Set([realOrNearest(path.join(next, ...rest)), ...places])], left };
    }
    if (!isLink) {
      at = next;
      continue;
    }
    places.push(path.join(realOrNearest(at), name));
    links += 1;
    if (links > MAX_LINKS) return { unsure: `more than ${MAX_LINKS} links on its way` };
    let target: string;
    try {
      target = fs.readlinkSync(next);
    } catch {
      return { unsure: `its link ${next} cannot be read` };
    }
    if (path.isAbsolute(target)) at = '/';
    pending = [...target.split('/').filter(Boolean), ...pending];
  }
  return { places: [...new Set([realOrNearest(at), ...places])], left };
}

/** `value` with git's `~/` expanded from `home` — or why it cannot be (`~user/`, `%(prefix)/`). */
export function expandGitPath(
  value: string,
  home: string | undefined,
): { readonly path: string } | { readonly unsure: string } {
  if (value.startsWith('%(prefix)/')) return { unsure: 'it names a place relative to where git is installed' };
  if (value === '~' || value.startsWith('~/')) {
    if (!home || !path.isAbsolute(home)) return { unsure: 'it names the home, which this node does not know' };
    // Joined as git joins it — not normalized: a `..` is the system's to take, after the links before it (review R4 L2).
    return { path: `${home}${value.slice(1)}` };
  }
  if (value.startsWith('~')) return { unsure: "it names another user's home" };
  return { path: value };
}

const INCLUDE_KEY = /^include\.path$|^includeif\..*\.path$/;

/**
 * Review R3 R2 — the files the includes of `entries` name, each placed. `cwd`: the folder git ran in (the repository's
 * own configuration's origin is relative to it); `home`: what `~/` is.
 */
export function includePlaces(
  entries: readonly GitConfigEntry[],
  options: { readonly cwd: string; readonly home?: string },
): GitConfigPlace[] {
  const out: GitConfigPlace[] = [];
  for (const entry of entries) {
    if (!INCLUDE_KEY.test(entry.key) || entry.value === undefined || entry.value === '') continue;
    const expanded = expandGitPath(entry.value, options.home);
    if ('unsure' in expanded) {
      out.push({ key: entry.key, unsure: expanded.unsure });
      continue;
    }
    let target = expanded.path;
    if (!path.isAbsolute(target)) {
      // Relative: from the folder of the file that names it (as git opened it, not its real path).
      if (!entry.origin.startsWith('file:')) {
        out.push({ key: entry.key, unsure: 'a relative path named outside a configuration file' });
        continue;
      }
      // Joined as git joins it, not normalized (review R4 L2).
      const origin = entry.origin.slice('file:'.length);
      target = `${path.dirname(path.isAbsolute(origin) ? origin : `${options.cwd}/${origin}`)}/${target}`;
    }
    const placed = placesOf(target);
    out.push(
      'unsure' in placed ? { key: entry.key, unsure: placed.unsure } : { key: entry.key, places: placed.places },
    );
  }
  return out;
}

/** How git runs a key's value: a shell command, a program path, a credential helper, an alias, a pager setting. */
type ProgramMode = 'shell' | 'exec' | 'credential' | 'alias' | 'pager';

/**
 * Review R3 R3 — the keys whose value git runs as a program, outside every sandbox, when the owner uses the checkout
 * (a turn writes no configuration file; these are the owner's own), and how git runs each.
 */
const PROGRAM_KEYS: ReadonlyArray<readonly [RegExp, ProgramMode]> = [
  [/^filter\..+\.(clean|smudge|process)$/, 'shell'],
  [/^diff\..+\.(textconv|command)$/, 'shell'],
  [/^diff\.external$/, 'shell'],
  [/^merge\..+\.driver$/, 'shell'],
  [/^(difftool|mergetool)\..+\.cmd$/, 'shell'],
  [/^(difftool|mergetool)\..+\.path$/, 'exec'],
  [/^core\.(pager|editor|sshcommand|gitproxy)$/, 'shell'],
  [/^core\.askpass$/, 'exec'],
  [/^sequence\.editor$/, 'shell'],
  [/^interactive\.difffilter$/, 'shell'],
  [/^gpg\.ssh\.defaultkeycommand$/, 'shell'],
  [/^credential\.(.+\.)?helper$/, 'credential'],
  [/^gpg\.(.+\.)?program$/, 'exec'],
  [/^alias\..+$/, 'alias'],
  [/^pager\..+$/, 'pager'],
];

/** First words that run what their arguments name (a shell, a launcher, an interpreter): the program is not certain. */
const LAUNCHERS = new Set([
  '!',
  '{',
  'if',
  'while',
  'until',
  'for',
  'case',
  'function',
  'exec',
  'eval',
  'command',
  'builtin',
  '.',
  'source',
  'trap',
  'env',
  'nohup',
  'time',
  'timeout',
  'nice',
  'xargs',
  'sudo',
  'doas',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'node',
  'deno',
  'bun',
  'perl',
  'ruby',
  'php',
  'osascript',
  'npx',
  'npm',
  'pnpm',
  'yarn',
  'make',
  'awk',
]);

/**
 * The first word of a shell command as the shell reads it (quotes removed) — or why it is not one plain program for
 * certain: more than one command (`;` `&` `|` a subshell, a substitution, a redirection, a line break), an expansion
 * or an assignment in the program's name, an unclosed quote. `tilde`: it starts with an unquoted `~` (the shell expands
 * it).
 */
export function firstWord(
  command: string,
): { readonly word: string; readonly tilde: boolean } | { readonly unsure: string } {
  if (/[;&|`()<>\n\r]/.test(command)) return { unsure: 'it is more than one plain command' };
  const text = command.replace(/^[ \t]+/, '');
  let word = '';
  for (let i = 0; i < text.length && text[i] !== ' ' && text[i] !== '\t'; i += 1) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return { unsure: 'a quote is not closed' };
      const inner = text.slice(i + 1, end);
      if (c === '"' && /[$\\`]/.test(inner)) return { unsure: 'the shell expands its program’s name' };
      word += inner;
      i = end;
      continue;
    }
    if ('$\\*?[]{}='.includes(c)) return { unsure: 'the shell expands its program’s name' };
    word += c;
  }
  if (word === '') return { unsure: 'it names no program' };
  return { word, tilde: text.startsWith('~') };
}

/** Where git looks for a program and what `~/` is: the folder it runs in (the checkout), the PATH, git's own folder. */
export interface ProgramSearch {
  /** The checkout: where a relative program path (or a relative PATH folder) is taken from. */
  readonly cwd: string;
  readonly home?: string;
  /** The PATH programs are looked up in (the node's CLI's). */
  readonly pathEnv: string;
  /** `git --exec-path`: where a credential helper's `git-credential-<name>` is looked for first. */
  readonly execPath?: string;
}

function isProgram(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where program `word` runs from, as git (or its shell) finds it: absolute as is; with a `/`, from the checkout; a bare
 * name looked up in `first` folders then the PATH — each folder searched before the one it is in (a turn making it
 * there would be found first) and, when it is nowhere, each folder searched. Each with the links on its way.
 */
function programAt(word: string, search: ProgramSearch, first: readonly string[] = []): Placed {
  // Not normalized: a `..` is taken where the links before it lead, as the system takes it (review R4 L2).
  if (word.startsWith('/')) return placesOf(word);
  if (word.includes('/')) {
    // From the folder git runs in — the checkout, or one inside it: a `..` would make where it leads depend on that.
    if (word.split('/').includes('..')) return { unsure: 'a relative path that climbs out of where git runs' };
    return placesOf(`${search.cwd}/${word}`);
  }
  const places: string[] = [];
  for (const entry of [...first, ...search.pathEnv.split(':')]) {
    const folder = entry === '' ? '.' : entry;
    if (!path.isAbsolute(folder) && folder.split('/').includes('..')) {
      return { unsure: 'the PATH names a folder that climbs out of where git runs' };
    }
    const candidate = `${path.isAbsolute(folder) ? folder : `${search.cwd}/${folder}`}/${word}`;
    const placed = placesOf(candidate);
    if ('unsure' in placed) return placed;
    if (isProgram(candidate)) return { places: [...new Set([...places, ...placed.places])] };
    places.push(...placed.places);
  }
  if (places.length === 0) return { unsure: 'the PATH names no folder to find it in' };
  return { places: [...new Set(places)] };
}

/**
 * The programs a shell command runs, placed: each command of a plain pipeline or list (`diff-so-fancy | less -R`) —
 * only when nothing in it is quoted, nested or redirected (then the separators are what they look like) — or why not
 * for certain.
 */
function shellProgram(command: string, search: ProgramSearch): Placed {
  if (!/[;&|]/.test(command)) return oneShellProgram(command, search);
  if (/['"`()<>\n\r\\]/.test(command)) return { unsure: 'it is more than one plain command' };
  const places: string[] = [];
  for (const part of command.split(/\|\||&&|[|;&]/)) {
    if (part.trim() === '') continue;
    const placed = oneShellProgram(part, search);
    if ('unsure' in placed) return placed;
    places.push(...placed.places);
  }
  if (places.length === 0) return { unsure: 'it names no program' };
  return { places: [...new Set(places)] };
}

/** The program one plain shell command runs, placed — or why not for certain. */
function oneShellProgram(command: string, search: ProgramSearch): Placed {
  const first = firstWord(command);
  if ('unsure' in first) return first;
  const name = path.basename(first.word);
  if (LAUNCHERS.has(name) || /^python[0-9.]*$/.test(name)) {
    return { unsure: `its ${name} runs what its arguments name` };
  }
  let word = first.word;
  if (first.tilde) {
    const expanded = expandGitPath(word, search.home);
    if ('unsure' in expanded) return expanded;
    word = expanded.path;
  }
  return programAt(word, search);
}

/** `value` read as git reads a boolean (then, for `pager.<cmd>`, no pager to place). */
function isGitBoolean(value: string): boolean {
  const v = value.trim().toLowerCase();
  return ['true', 'yes', 'on', 'false', 'no', 'off', ''].includes(v) || /^[-+]?\d+$/.test(v);
}

const CREDENTIAL_HELPER_KEY = /^credential\.(.+\.)?helper$/;

/** A credential helper value naming `git credential-<name>` (looked for in git's own folder first). */
function namesGitCredentialProgram(value: string): boolean {
  const v = value.trim();
  return v !== '' && !v.startsWith('!') && !v.startsWith('/');
}

/** Whether `entries` need `git --exec-path` to be placed (a credential helper named by its short name). */
export function needsGitExecPath(entries: readonly GitConfigEntry[]): boolean {
  return entries.some((entry) => CREDENTIAL_HELPER_KEY.test(entry.key) && namesGitCredentialProgram(entry.value ?? ''));
}

function placeProgram(mode: ProgramMode, value: string, search: ProgramSearch): Placed | undefined {
  switch (mode) {
    case 'alias':
      // Only `!` runs a shell command; any other alias is a git command.
      return value.startsWith('!') ? shellProgram(value.slice(1), search) : undefined;
    case 'pager':
      return isGitBoolean(value) ? undefined : shellProgram(value, search);
    case 'credential': {
      // Empty resets the list; `!…` is a shell command; an absolute path runs as is; any other is `git credential-<name>`.
      if (!namesGitCredentialProgram(value)) {
        if (value.trim() === '') return undefined;
        return shellProgram(value.startsWith('!') ? value.slice(1) : value, search);
      }
      const first = firstWord(value);
      if ('unsure' in first) return first;
      if (first.word.includes('/') || first.tilde)
        return { unsure: 'it names a helper by a path that is not absolute' };
      if (!search.execPath) return { unsure: 'git did not say where its own programs are' };
      return programAt(`git-credential-${first.word}`, search, [search.execPath]);
    }
    case 'exec':
      // Run as a program, no shell: the whole value is its path.
      if (value === '') return undefined;
      if (value.startsWith('~')) return { unsure: 'it names a program by a path git does not expand' };
      return programAt(value, search);
    default:
      return value.trim() === '' ? undefined : shellProgram(value, search);
  }
}

/**
 * Review R3 R3 — the programs the owner's configuration in `entries` makes git run (`PROGRAM_KEYS`), each placed: the
 * program's path (the first word, resolved like git: absolute, relative to the work tree, or looked up in the PATH),
 * each link on its way, the PATH folders searched before it — or why it cannot be placed for certain (a launcher, more
 * than one command, an expansion in its name). Every value is judged, a later one resetting it or not.
 */
export function programPlaces(entries: readonly GitConfigEntry[], search: ProgramSearch): GitConfigPlace[] {
  const out: GitConfigPlace[] = [];
  for (const entry of entries) {
    const mode = PROGRAM_KEYS.find(([key]) => key.test(entry.key))?.[1];
    // A key named without a value is a boolean true: nothing to run.
    if (!mode || entry.value === undefined) continue;
    const placed = placeProgram(mode, entry.value, search);
    if (!placed) continue;
    if ('unsure' in placed) out.push({ key: entry.key, unsure: placed.unsure });
    else if (placed.places.length > MAX_GIT_VALUE_PLACES)
      out.push({ key: entry.key, unsure: 'too many places to judge' });
    else out.push({ key: entry.key, places: placed.places });
  }
  return out;
}
