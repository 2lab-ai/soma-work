// The dev-tools `gh` call with `account` (.prd/44 §1.2): an environment's GitHub account approves or merges one PR,
// nothing else. The tool policy calls these to refuse a call before it runs, and the dev-tools server calls them again
// before it acts.
//
// The argv is only the interface: the parsed `op` is everything the server acts on — it is handed to the environment's
// approve/merge code, never to gh. Two forms, read token by token from the left; the subcommand comes first, the rest
// in any order. Spellings of one key (`-R` and `--repo`, `-X` and `--method`, `-f` and `--raw-field`, the three merge
// methods) are one key, and a key given twice is refused. A flag that takes a value takes the next token: `--flag=value`,
// a value glued to a short flag and a value flag at the end are refused, as is any token not spelled out below.
// Pure, no imports; classifyAccountGhArgv never throws (anything unexpected is a refusal).

/** A server-tools server name that may name an environment's GitHub account. No trimming, no case folding. */
const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export function isAccountName(v: unknown): v is string {
  return typeof v === 'string' && ACCOUNT_NAME.test(v);
}

/** The refusal of an `account` that {@link isAccountName} rejects. It never falls back to the bot. */
export const ACCOUNT_NAME_REASON =
  'account must be the name of a server with a GitHub account: a letter or digit, then up to 62 letters, digits, ' +
  '".", "_" or "-". Leave account out to run gh as the bot.';

export type AccountMergeMethod = 'merge' | 'squash' | 'rebase';

/** What the server does: approve the PR at `sha` (a review pinned to it), or merge it at `sha` with `method`. */
export type AccountOp =
  | { op: 'approve'; repo: string; pr: number; sha: string; body?: string }
  | { op: 'merge'; repo: string; pr: number; sha: string; method: AccountMergeMethod };

export type AccountGhArgvDenyCode =
  | 'argv-invalid'
  | 'form-not-allowed'
  | 'token-not-allowed'
  | 'flag-form'
  | 'flag-duplicate'
  | 'flag-value-missing'
  | 'value-invalid'
  | 'value-missing'
  | 'positional-count'
  /** An unexpected failure inside the classifier. */
  | 'internal-error';

/** `reason` says what is wrong, then shows both forms. */
export type AccountGhArgvResult =
  | { ok: true; op: AccountOp }
  | { ok: false; code: AccountGhArgvDenyCode; reason: string };

/** The two forms, as every refusal shows them. */
export const ACCOUNT_GH_FORMS =
  'With account, gh does one of two things. Approve: ["api","-X","POST","repos/<owner>/<repo>/pulls/<n>/reviews",' +
  '"-f","event=APPROVE","-f","commit_id=<head SHA>"] (optional "-f","body=<text>"). Merge: ["pr","merge","<n>","-R",' +
  '"<owner>/<repo>","--match-head-commit","<head SHA>","--squash"] (or --merge or --rebase). The head SHA is the full ' +
  '40-character lowercase SHA.';

const MAX_ARGV = 100;
const MAX_TOKEN_LENGTH = 65_536;

const SHA = /^[0-9a-f]{40}$/;
/** 1-9 digits: env-github's `prNumber` refuses a number above 1e9, so the parser never hands one over. */
const PR_NUMBER = /^[1-9][0-9]{0,8}$/;
const NAME = /^[A-Za-z0-9._-]+$/;
const REVIEWS_PATH = /^repos\/([^/]+)\/([^/]+)\/pulls\/([^/]+)\/reviews$/;

/**
 * `owner/name`: two GitHub name segments, no `..` anywhere and neither segment `.` — a URL drops a `.` segment
 * (`repos/./app` is `repos/app`), so the checked name and the requested one would differ.
 */
function isRepo(value: string): boolean {
  const parts = value.split('/');
  return (
    parts.length === 2 &&
    parts.every((part) => NAME.test(part) && part !== '.') &&
    !value.includes('..')
  );
}

type Key = 'repo' | 'method' | 'event' | 'commit_id' | 'body' | 'mergeMethod' | 'sha';

/** A flag of one form: the key it sets, and whether it takes the next token (`field`: the key is the field's name). */
type Flag =
  | { key: Key | 'field'; takesValue: true }
  | { key: 'mergeMethod'; takesValue: false; set: AccountMergeMethod };

const APPROVE_FLAGS: Readonly<Record<string, Flag>> = {
  '-X': { key: 'method', takesValue: true },
  '--method': { key: 'method', takesValue: true },
  '-f': { key: 'field', takesValue: true },
  '--raw-field': { key: 'field', takesValue: true },
};

const MERGE_FLAGS: Readonly<Record<string, Flag>> = {
  '-R': { key: 'repo', takesValue: true },
  '--repo': { key: 'repo', takesValue: true },
  '--match-head-commit': { key: 'sha', takesValue: true },
  '--merge': { key: 'mergeMethod', takesValue: false, set: 'merge' },
  '--squash': { key: 'mergeMethod', takesValue: false, set: 'squash' },
  '--rebase': { key: 'mergeMethod', takesValue: false, set: 'rebase' },
};

/** The `-f` fields of the approve form. */
const FIELDS: ReadonlySet<string> = new Set(['event', 'commit_id', 'body']);

function hasOwn(object: object, key: string): boolean {
  return Object.getOwnPropertyDescriptor(object, key) !== undefined;
}

function show(value: string): string {
  const cut = value.length > 40 ? `${value.slice(0, 40)}…` : value;
  return JSON.stringify(cut).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

type Deny = { ok: false; code: AccountGhArgvDenyCode; reason: string };

function deny(code: AccountGhArgvDenyCode, problem: string): Deny {
  return { ok: false, code, reason: `${problem} ${ACCOUNT_GH_FORMS}` };
}

type Parsed = { ok: true; values: Map<Key, string>; positionals: string[] };

/** The keys and positionals of one form's tokens (after its subcommand). */
function parse(tokens: readonly string[], flags: Readonly<Record<string, Flag>>, form: string): Parsed | Deny {
  const values = new Map<Key, string>();
  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    const flag = hasOwn(flags, token) ? flags[token] : undefined;
    if (flag === undefined) {
      const eq = token.indexOf('=');
      if (token.startsWith('--') && eq > 2 && hasOwn(flags, token.slice(0, eq))) {
        return deny('flag-form', `${show(token)}: give the value as the next argument, not after "=".`);
      }
      if (!token.startsWith('--') && token.length > 2 && hasOwn(flags, token.slice(0, 2))) {
        return deny('flag-form', `${show(token)}: give the value as the next argument, not glued to the flag.`);
      }
      return deny('token-not-allowed', `${show(token)} is not part of the ${form} form.`);
    }
    let key: Key;
    let value: string;
    if (!flag.takesValue) {
      key = flag.key;
      value = flag.set;
    } else {
      if (i + 1 >= tokens.length) return deny('flag-value-missing', `${token} needs a value.`);
      i += 1;
      value = tokens[i];
      if (flag.key === 'field') {
        const eq = value.indexOf('=');
        if (eq <= 0) return deny('value-invalid', `${token} ${show(value)} is not name=value.`);
        const name = value.slice(0, eq);
        if (!FIELDS.has(name)) return deny('token-not-allowed', `Field ${show(name)} is not part of the ${form} form.`);
        key = name as Key;
        value = value.slice(eq + 1);
      } else {
        key = flag.key;
      }
    }
    if (values.has(key)) {
      const what = key === 'mergeMethod' ? 'The merge method' : `${show(key)}`;
      return deny('flag-duplicate', `${what} is given more than once.`);
    }
    values.set(key, value);
  }
  return { ok: true, values, positionals };
}

function classifyApprove(tokens: readonly string[]): AccountGhArgvResult {
  const parsed = parse(tokens, APPROVE_FLAGS, 'approve');
  if (!parsed.ok) return parsed;
  const { values, positionals } = parsed;
  if (positionals.length !== 1) {
    return deny('positional-count', `The approve form takes exactly one path, got ${positionals.length}.`);
  }
  const path = REVIEWS_PATH.exec(positionals[0]);
  const repo = path ? `${path[1]}/${path[2]}` : '';
  if (!path || !isRepo(repo) || !PR_NUMBER.test(path[3])) {
    return deny('value-invalid', `The path ${show(positionals[0])} is not repos/<owner>/<repo>/pulls/<n>/reviews.`);
  }
  const method = values.get('method');
  if (method === undefined) return deny('value-missing', 'The approve form needs -X POST.');
  if (method !== 'POST') return deny('value-invalid', `The method is ${show(method)}, not POST.`);
  const event = values.get('event');
  if (event === undefined) return deny('value-missing', 'The approve form needs -f event=APPROVE.');
  if (event !== 'APPROVE') return deny('value-invalid', `The event is ${show(event)}, not APPROVE.`);
  const sha = values.get('commit_id');
  if (sha === undefined) return deny('value-missing', 'The approve form needs -f commit_id=<head SHA>.');
  if (!SHA.test(sha)) return deny('value-invalid', `commit_id ${show(sha)} is not a full lowercase SHA.`);
  const body = values.get('body');
  return {
    ok: true,
    op: { op: 'approve', repo, pr: Number(path[3]), sha, ...(body !== undefined ? { body } : {}) },
  };
}

function classifyMerge(tokens: readonly string[]): AccountGhArgvResult {
  const parsed = parse(tokens, MERGE_FLAGS, 'merge');
  if (!parsed.ok) return parsed;
  const { values, positionals } = parsed;
  if (positionals.length !== 1) {
    return deny('positional-count', `The merge form takes exactly one PR number, got ${positionals.length}.`);
  }
  if (!PR_NUMBER.test(positionals[0])) {
    return deny('value-invalid', `${show(positionals[0])} is not a PR number.`);
  }
  const repo = values.get('repo');
  if (repo === undefined) return deny('value-missing', 'The merge form needs -R <owner>/<repo>.');
  if (!isRepo(repo)) return deny('value-invalid', `-R ${show(repo)} is not <owner>/<repo>.`);
  const sha = values.get('sha');
  if (sha === undefined) return deny('value-missing', 'The merge form needs --match-head-commit <head SHA>.');
  if (!SHA.test(sha)) return deny('value-invalid', `--match-head-commit ${show(sha)} is not a full lowercase SHA.`);
  const method = values.get('mergeMethod') as AccountMergeMethod | undefined;
  if (method === undefined) return deny('value-missing', 'The merge form needs one of --merge, --squash, --rebase.');
  return { ok: true, op: { op: 'merge', repo, pr: Number(positionals[0]), sha, method } };
}

function classify(args: unknown): AccountGhArgvResult {
  if (!Array.isArray(args) || args.length === 0 || args.length > MAX_ARGV) {
    return deny('argv-invalid', `args must be an array of 1-${MAX_ARGV} strings.`);
  }
  // Copy once, so every check below reads the same values.
  const argv: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token: unknown = args[i];
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || token.includes('\u0000')) {
      return deny(
        'argv-invalid',
        `Every argument must be a string of at most ${MAX_TOKEN_LENGTH} characters without NUL.`,
      );
    }
    argv.push(token);
  }
  if (argv[0] === 'api') return classifyApprove(argv.slice(1));
  if (argv[0] === 'pr' && argv[1] === 'merge') return classifyMerge(argv.slice(2));
  const shown = argv
    .slice(0, 2)
    .map((t) => show(t))
    .join(' ');
  return deny('form-not-allowed', `gh ${shown} is not one of the two forms.`);
}

/**
 * Classifies the argv of a `gh` call that names an `account` (no shell; `gh` itself not included): one of the two
 * forms, parsed into the `op` the server acts on, or a refusal whose reason shows both forms. Never throws: an
 * unexpected failure is a refusal with code `internal-error`.
 */
export function classifyAccountGhArgv(args: unknown): AccountGhArgvResult {
  try {
    return classify(args);
  } catch {
    return deny('internal-error', 'The gh argument check failed on this input, so the call is refused.');
  }
}
