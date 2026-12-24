// gh argv classifier for the dev-tools MCP `gh` tool. The tool policy calls it to tell the model why a
// call is refused, and the dev-tools server calls it again before it spawns gh.
//
// Allowlist only: a command, subcommand, flag, value form, `gh api` REST write or GraphQL mutation that
// is not spelled out below is refused, so a flag a newer gh adds is refused too. The flag tables were
// read from `gh <cmd> <sub> --help` of GH_ARGV_GH_VERSION. Owners are not restricted (the bot App's
// installation bounds what its token can write), but a repository command still needs `-R owner/name`
// because gh runs without a checkout. Pure: the only import is graphql's parser, for `gh api graphql`.
// classifyGhArgv never throws; anything unexpected is a refusal.

import { parse } from 'graphql/language/parser';

export const GH_ARGV_GH_VERSION = '2.104.0';

export type GhArgvDenyCode =
  | 'argv-invalid'
  | 'command-not-allowed'
  | 'subcommand-not-allowed'
  | 'flag-not-allowed'
  | 'flag-never-allowed'
  | 'flag-form'
  | 'flag-duplicate'
  | 'flag-value-missing'
  | 'flag-value-invalid'
  | 'flag-required'
  | 'stdin-not-allowed'
  | 'field-file-not-allowed'
  | 'header-not-allowed'
  | 'repo-required'
  | 'repo-host-not-allowed'
  | 'target-required'
  | 'positional-count'
  | 'positional-invalid'
  | 'api-path-invalid'
  | 'api-credential-path'
  | 'api-rest-write-not-allowlisted'
  | 'api-field-not-allowlisted'
  | 'graphql-request-invalid'
  | 'graphql-parse-error'
  | 'graphql-definition-not-allowed'
  | 'graphql-subscription'
  | 'graphql-mutation-root-fragment'
  | 'graphql-mutation-not-allowlisted'
  /** An unexpected failure inside the classifier. */
  | 'internal-error';

/** `reason` is one short sentence for the model: what is refused and, when there is one, what to use instead. */
export type GhArgvResult =
  | { ok: true; kind: 'read' | 'write'; summary: string }
  | { ok: false; code: GhArgvDenyCode; reason: string };

const MAX_ARGV = 100;
const MAX_TOKEN_LENGTH = 65_536;
const MAX_LINE = 1024;
const MAX_JQ = 1000;
const MAX_LIMIT = 200;
const MAX_GRAPHQL_TOKENS = 20_000;

/**
 * What to use instead, for the refusals that have one place to go. The same clause ends the refusal
 * whether the call came as a gh command, a REST `gh api` call or a GraphQL mutation.
 */
const INSTEAD = {
  dispatch:
    "a workflow dispatch can't be undone, so run it where the permission prompt asks first (a Bash gh in an admin session)",
  release:
    "a release change can't be undone, so run it where the permission prompt asks first (a Bash gh in an admin session)",
  rerun:
    're-running a run can redeploy, so run it where the permission prompt asks first (a Bash gh in an admin session)',
  cancel:
    'cancelling a run can leave a deploy half done, so run it where the permission prompt asks first (a Bash gh in an admin session)',
  merge:
    'merge with gh pr merge (the PR number, -R, --match-head-commit <full SHA> and one of --merge, --squash, --rebase)',
  createPr: 'open the PR with gh pr create (-R, --head, --title and --body)',
} as const;

function hasOwn(object: object, key: string): boolean {
  return Object.getOwnPropertyDescriptor(object, key) !== undefined;
}

function deny(code: GhArgvDenyCode, reason: string): GhArgvResult {
  return { ok: false, code, reason };
}

/** Input echoed into a reason: quoted, cut to 40 characters, with control, format and separator characters escaped. */
function show(value: string): string {
  const cut = value.length > 40 ? `${value.slice(0, 40)}…` : value;
  return JSON.stringify(cut).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

// ── Value formats ─────────────────────────────────────────

/** A failed check's `reason` is a predicate ("must be …") that the caller prefixes with the flag or value. */
type Check = { ok: true } | { ok: false; code: GhArgvDenyCode; reason: string };
type ValueCheck = (value: string) => Check;

const OK: Check = { ok: true };

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const LINE_FORBIDDEN_RE = /[\p{Cc}\p{Zl}\p{Zp}]/u;

function invalid(reason: string): Check {
  return { ok: false, code: 'flag-value-invalid', reason };
}

function pattern(re: RegExp, what: string): ValueCheck {
  return (value) => (re.test(value) ? OK : invalid(`must be ${what}`));
}

function oneOf(values: readonly string[]): ValueCheck {
  return (value) => (values.includes(value) ? OK : invalid(`must be one of ${values.join(', ')}`));
}

function checkRepo(value: string): Check {
  const parts = value.split('/');
  if (parts.length === 3) {
    return {
      ok: false,
      code: 'repo-host-not-allowed',
      reason: 'must be owner/name without a host: this tool talks to github.com only',
    };
  }
  if (parts.length !== 2 || !LOGIN_RE.test(parts[0]) || !REPO_NAME_RE.test(parts[1]) || /^\.+$/.test(parts[1])) {
    return invalid('must be owner/name');
  }
  return OK;
}

function checkLine(value: string): Check {
  if (value.length === 0 || value.length > MAX_LINE) return invalid(`must be 1-${MAX_LINE} characters`);
  if (LINE_FORBIDDEN_RE.test(value)) return invalid('must be a single line without control characters');
  return OK;
}

// Free text (bodies, comments): the argv check already bounds its length and refuses NUL.
function checkText(): Check {
  return OK;
}

function checkLimit(value: string): Check {
  if (!/^[1-9][0-9]{0,2}$/.test(value) || Number(value) > MAX_LIMIT) return invalid(`must be 1-${MAX_LIMIT}`);
  return OK;
}

// go-gh pkg/jq compiles every expression with gojq.WithEnvironLoader(os.Environ): the `env` builtin
// and `$ENV` would read the token out of gh's environment and print it. A small lexer finds them as
// code: text inside a string literal does not count, but `\(…)` inside a string is code again, and
// `.env` is a field access. Whatever the lexer cannot follow is refused (a `#` comment, an
// unterminated string or interpolation), so it never reads code as text.
function jqEnvRead(source: string): string | null {
  type Context = { kind: 'code'; depth: number; interpolation: boolean } | { kind: 'string' };
  const stack: Context[] = [{ kind: 'code', depth: 0, interpolation: false }];
  const IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/y;
  let i = 0;
  while (i < source.length) {
    const top = stack[stack.length - 1];
    const ch = source[i];
    if (top.kind === 'string') {
      if (ch === '\\' && source[i + 1] === '(') {
        stack.push({ kind: 'code', depth: 0, interpolation: true });
        i += 2;
      } else if (ch === '\\') {
        i += 2;
      } else {
        if (ch === '"') stack.pop();
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      stack.push({ kind: 'string' });
      i += 1;
    } else if (ch === '#') {
      return 'may not hold a # comment';
    } else if (ch === '(') {
      top.depth += 1;
      i += 1;
    } else if (ch === ')') {
      if (top.depth === 0 && top.interpolation) stack.pop();
      else top.depth -= 1;
      i += 1;
    } else if (ch === '$') {
      let j = i + 1;
      while (j < source.length && /\s/.test(source[j])) j += 1;
      IDENT_RE.lastIndex = j;
      const name = IDENT_RE.exec(source)?.[0] ?? '';
      if (name === 'ENV') return 'may not read the environment ($ENV)';
      i = j + name.length;
    } else if (/[A-Za-z_]/.test(ch)) {
      IDENT_RE.lastIndex = i;
      const name = IDENT_RE.exec(source)?.[0] ?? ch;
      // `.env` and `.a.env` are field accesses; `..env`, `. env` and `x::env` are not.
      const fieldAccess = source[i - 1] === '.' && source[i - 2] !== '.';
      if (name === 'env' && !fieldAccess) return 'may not read the environment (env)';
      i += name.length;
    } else {
      i += 1;
    }
  }
  return stack.length === 1 ? null : 'has an unterminated string or \\( interpolation';
}

function checkJq(value: string): Check {
  if (value.length === 0 || value.length > MAX_JQ) return invalid(`must be a jq expression of 1-${MAX_JQ} characters`);
  const problem = jqEnvRead(value);
  return problem === null ? OK : invalid(problem);
}

function checkBranch(value: string): Check {
  if (
    !/^[A-Za-z0-9._/-]{1,255}$/.test(value) ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('..') ||
    value.includes('//')
  ) {
    return invalid('must be a branch name');
  }
  return OK;
}

/** A PR's head: a branch, or gh's `user:branch` for a fork's (a branch name holds no colon). */
function checkHead(value: string): Check {
  const colon = value.indexOf(':');
  const owner = colon < 0 ? undefined : value.slice(0, colon);
  if ((owner === undefined || LOGIN_RE.test(owner)) && checkBranch(value.slice(colon + 1)).ok) return OK;
  return invalid('must be a branch name or user:branch');
}

/** A PR on github.com by its URL, nothing after the number. */
const PULL_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/([1-9][0-9]{0,15})$/;

/** A PR by number or URL. gh follows a URL and ignores -R, so the two must name one repository (`classify`). */
function checkPull(value: string): Check {
  return /^[1-9][0-9]{0,15}$/.test(value) || PULL_URL_RE.test(value)
    ? OK
    : invalid('must be a PR number or https://github.com/owner/name/pull/<number>');
}

function checkTag(value: string): Check {
  if (!/^[A-Za-z0-9._+-]{1,128}$/.test(value) || value.startsWith('-') || value.includes('..')) {
    return invalid('must be a tag name');
  }
  return OK;
}

function checkWorkflow(value: string): Check {
  if (/^[1-9][0-9]{0,15}$/.test(value)) return OK;
  if (/^[A-Za-z0-9 ._()-]{1,100}$/.test(value) && !/^[-.]/.test(value) && !value.includes('..')) return OK;
  return invalid('must be a workflow id, file name or name');
}

function checkRef(value: string): Check {
  if (
    /^refs\/(?:heads|tags|pull)\/[A-Za-z0-9._/-]{1,240}$/.test(value) &&
    !value.includes('..') &&
    !value.includes('//')
  ) {
    return OK;
  }
  return invalid('must be refs/heads/<branch> or refs/pull/<n>/merge');
}

function listOf(item: ValueCheck, what: string): ValueCheck {
  return (value) => {
    const items = value.split(',');
    if (items.length > 20) return invalid(`must list at most 20 ${what}`);
    for (const one of items) {
      const result = item(one);
      if (!result.ok) return result;
    }
    return OK;
  };
}

const login = pattern(/^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, 'a user login');
const reviewer = pattern(/^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]{1,100})?$/, 'a login or org/team');

const V = {
  number: pattern(/^[1-9][0-9]{0,15}$/, 'a positive number'),
  seconds: pattern(/^[1-9][0-9]{0,2}$/, 'a number of seconds (1-999)'),
  limit: checkLimit,
  repo: checkRepo,
  owner: pattern(LOGIN_RE, 'a user or organization login'),
  login,
  logins: listOf(login, 'logins'),
  reviewers: listOf(reviewer, 'reviewers'),
  text: checkText,
  line: checkLine,
  labels: listOf(checkLine, 'labels'),
  branch: checkBranch,
  head: checkHead,
  pull: checkPull,
  fullSha: pattern(/^[0-9a-f]{40}$/, 'the full 40-character lowercase commit SHA'),
  sha: pattern(/^[0-9a-f]{7,40}$/, 'a commit SHA'),
  tag: checkTag,
  jq: checkJq,
  jsonFields: pattern(/^[A-Za-z]+(?:,[A-Za-z]+){0,99}$/, 'comma-separated JSON field names'),
  date: pattern(/^[0-9<>=.:TZ+-]{1,64}$/, 'a date or date range'),
  event: pattern(/^[a-z_]{1,64}$/, 'an event name'),
  color: pattern(/^#?[0-9A-Fa-f]{6}$/, 'a hex color'),
  workflow: checkWorkflow,
  variableName: pattern(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, 'a variable name'),
  envName: pattern(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/, 'an environment name'),
  cacheKey: pattern(/^[A-Za-z0-9_][A-Za-z0-9._+=:-]{0,511}$/, 'a cache id or key'),
  ref: checkRef,
  query: (value: string) => (value.length > 256 ? invalid('must be at most 256 characters') : checkLine(value)),
  order: oneOf(['asc', 'desc']),
};

// ── gh api field and header values ────────────────────────

const FIELD_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[A-Za-z0-9_]*\]){0,4}$/;
// gh api.go placeholderRE: fillPlaceholders runs on the whole endpoint and on every -F value.
const PLACEHOLDER_RE = /:(?:owner|repo|branch)\b|\{[a-z]+\}/;

function fieldKey(value: string): string {
  return value.slice(0, value.indexOf('='));
}

/** `labels[]` and `comments[][path]` name the field `labels` / `comments`. */
function fieldBase(key: string): string {
  const bracket = key.indexOf('[');
  return bracket < 0 ? key : key.slice(0, bracket);
}

// -f/--raw-field values are sent as text: gh 2.104.0 parses them with isMagic=false
// (pkg/cmd/api/fields.go parseFields), so `@alice` stays `@alice`.
function rawField(value: string): Check {
  const eq = value.indexOf('=');
  if (eq < 1 || !FIELD_KEY_RE.test(value.slice(0, eq))) return invalid('must be key=value (key, key[] or key[sub])');
  return OK;
}

// -F/--field values go through magicFieldValue, which reads `@path` / `@-` from disk or stdin and
// fills {owner}/{repo}/{branch} placeholders; both are refused.
function typedField(value: string): Check {
  const shape = rawField(value);
  if (!shape.ok) return shape;
  if (value.slice(value.indexOf('=') + 1).startsWith('@')) {
    return {
      ok: false,
      code: 'field-file-not-allowed',
      reason: 'may not start a value with @ (gh would read a file or stdin): send text that starts with @ with -f',
    };
  }
  if (PLACEHOLDER_RE.test(value.slice(value.indexOf('=') + 1))) {
    return invalid('may not use {owner}/:owner placeholders: there is no local repository');
  }
  return OK;
}

function header(value: string): Check {
  return /^accept: ?[A-Za-z0-9.+/=;, -]{1,200}$/i.test(value)
    ? OK
    : {
        ok: false,
        code: 'header-not-allowed',
        reason: 'may set only an Accept header: Authorization, X-GitHub-* and other headers are refused',
      };
}

// ── Flags refused everywhere ──────────────────────────────

/**
 * A flag no subcommand may take. The long name is refused everywhere. `scope` says where the short
 * letter is refused: `all` (every command, so the letter is never a short for anything else, e.g.
 * `run list -w` for --workflow), `commands` (not `gh api`, where `-F` is --field) or `api` (only
 * `gh api`, where `-t` is --template).
 */
export interface GhNeverFlag {
  long: string;
  short?: string;
  scope?: 'all' | 'commands' | 'api';
  reason: string;
  shortReason?: string;
}

export const GH_NEVER_FLAGS: readonly GhNeverFlag[] = deepFreeze([
  {
    long: 'web',
    short: 'w',
    scope: 'all',
    reason: '--web is not available here: there is no browser, so read the data with view, list or --json.',
    shortReason: '-w is refused because it can open a browser: spell the long flag name (for example --workflow).',
  },
  {
    long: 'body-file',
    short: 'F',
    scope: 'commands',
    reason: '--body-file is not available here: pass the text inline with --body.',
    shortReason: '-F reads a body file here, which is not available: pass the text inline with --body.',
  },
  { long: 'input', reason: '--input is not available here: pass the request fields with -f key=value.' },
  {
    long: 'template',
    short: 't',
    scope: 'api',
    reason: '--template is not available here: shape the output with --jq.',
    shortReason: '-t is --template here, which is not available: shape the output with --jq.',
  },
  { long: 'recover', reason: '--recover is not available here: pass every field as a flag.' },
  {
    long: 'output',
    short: 'O',
    scope: 'all',
    reason: '--output is not available here: the output comes back on stdout.',
    shortReason: '-O is refused because it can write a file: spell the long flag name (for example --order).',
  },
  {
    long: 'dir',
    short: 'D',
    scope: 'all',
    reason: '--dir is not available here: the output comes back on stdout.',
    shortReason: '-D is refused because it can write files: spell the long flag name.',
  },
  { long: 'hostname', reason: '--hostname is not available here: this tool talks to github.com only.' },
  { long: 'cache', reason: '--cache is not available here: every call goes to GitHub.' },
  {
    long: 'editor',
    short: 'e',
    scope: 'all',
    reason: '--editor is not available here: pass the text inline with --body or --title.',
    shortReason:
      '-e is refused because it can open an editor: spell the long flag name (for example --event or --env).',
  },
  { long: 'env-file', reason: '--env-file is not available here: it reads a local file.' },
  { long: 'notes-file', reason: '--notes-file is not available here: it reads a local file.' },
]);

const NEVER_BY_LONG = new Map(GH_NEVER_FLAGS.map((flag) => [flag.long, flag]));

function neverShort(letter: string, context: 'api' | 'command'): GhNeverFlag | undefined {
  return GH_NEVER_FLAGS.find(
    (flag) =>
      flag.short === letter &&
      (flag.scope === 'all' ||
        (flag.scope === 'api' && context === 'api') ||
        (flag.scope === 'commands' && context === 'command')),
  );
}

// ── Command tables ────────────────────────────────────────

export interface GhFlagSpec {
  /** Long name without the leading `--`. */
  long: string;
  /** Single-letter short name without the leading `-`. */
  short?: string;
  /** `null` = boolean flag. */
  value: ValueCheck | null;
  /** Only for gh StringArray `key=value` flags: may repeat, keys must be distinct unless they hold `[]`. */
  repeatable?: true;
}

/**
 * Where the command's target comes from: repo = `-R owner/name` required · repo-or-org = exactly one
 * of `-R` / `--org` · positional-repo = the positional is `owner/name` · none = no target needed.
 */
export type GhScope = 'repo' | 'repo-or-org' | 'positional-repo' | 'none';

export interface GhSubcommandSpec {
  kind: 'read' | 'write';
  scope: GhScope;
  positionals: { min: number; max: number; value: ValueCheck };
  flags: readonly GhFlagSpec[];
  /** Exactly one of a positional or this boolean flag set to true; with neither, gh falls back to local git. */
  positionalOrFlag?: { flag: string; reason: string };
  /** Flags the call must hold, each with why: without one, gh prompts or falls back to local git. */
  requiredFlags?: ReadonlyArray<{ flag: string; reason: string }>;
  /** Exactly one of these boolean flags, on. */
  oneFlagOf?: readonly string[];
}

function f(long: string, short: string | undefined, value: ValueCheck | null): GhFlagSpec {
  return short === undefined ? { long, value } : { long, short, value };
}

const REPO_FLAG = f('repo', 'R', V.repo);
const JSON_FLAG = f('json', undefined, V.jsonFields);
const JQ_FLAG = f('jq', 'q', V.jq);
const LIMIT_FLAG = f('limit', 'L', V.limit);
const OUTPUT = [JSON_FLAG, JQ_FLAG];
const NO_POSITIONAL = { min: 0, max: 0, value: V.number };
const ONE_NUMBER = { min: 1, max: 1, value: V.number };

function spec(
  kind: 'read' | 'write',
  scope: GhScope,
  positionals: GhSubcommandSpec['positionals'],
  flags: GhFlagSpec[],
): GhSubcommandSpec {
  const all = scope === 'repo' || scope === 'repo-or-org' ? [REPO_FLAG, ...flags] : flags;
  return { kind, scope, positionals, flags: all };
}

const SEARCH_COMMON = [LIMIT_FLAG, ...OUTPUT, f('owner', undefined, V.owner)];
const SEARCH_ORDER = f('order', undefined, V.order);
const ISSUE_SEARCH = [
  REPO_FLAG,
  f('state', undefined, oneOf(['open', 'closed'])),
  f('label', undefined, V.labels),
  f('author', undefined, V.login),
  f('assignee', undefined, V.login),
  f('created', undefined, V.date),
  f('updated', undefined, V.date),
  f('closed', undefined, V.date),
];
const ISSUE_SORT = oneOf(['comments', 'created', 'interactions', 'reactions', 'updated']);
const RUN_STATUS = oneOf([
  'queued',
  'completed',
  'in_progress',
  'requested',
  'waiting',
  'pending',
  'action_required',
  'cancelled',
  'failure',
  'neutral',
  'skipped',
  'stale',
  'startup_failure',
  'success',
  'timed_out',
]);

function queryTerms(min: number): GhSubcommandSpec['positionals'] {
  return { min, max: 10, value: V.query };
}

/**
 * command → subcommand → spec, frozen at load. Left out on purpose: `pr checks --watch` and
 * `run watch --exit-status` (not needed), `pr close --delete-branch` (deletes a ref, like the refused
 * REST `git/refs` writes), `run cancel --force`, every file, browser, editor and template flag.
 */
export const GH_COMMAND_TABLE: Readonly<Record<string, Readonly<Record<string, GhSubcommandSpec>>>> = deepFreeze({
  pr: {
    view: spec('read', 'repo', ONE_NUMBER, [f('comments', 'c', null), ...OUTPUT]),
    list: spec('read', 'repo', NO_POSITIONAL, [
      f('state', 's', oneOf(['open', 'closed', 'merged', 'all'])),
      f('label', 'l', V.labels),
      f('author', 'A', V.login),
      f('assignee', 'a', V.login),
      f('base', 'B', V.branch),
      f('head', 'H', V.branch),
      f('draft', 'd', null),
      f('search', 'S', V.line),
      f('app', undefined, V.login),
      LIMIT_FLAG,
      ...OUTPUT,
    ]),
    diff: spec('read', 'repo', ONE_NUMBER, [f('name-only', undefined, null), f('patch', undefined, null)]),
    checks: spec('read', 'repo', ONE_NUMBER, [f('required', undefined, null), ...OUTPUT]),
    status: spec('read', 'repo', NO_POSITIONAL, [f('conflict-status', 'c', null), ...OUTPUT]),
    // gh pr/create: with --head gh takes the branch as it is on GitHub — it never asks local git, forks or pushes; with
    // --title and --body it never prompts. The policy checks the body (`ghPrCreateBody`).
    create: {
      ...spec('write', 'repo', NO_POSITIONAL, [
        f('title', 't', V.line),
        f('body', 'b', V.text),
        f('base', 'B', V.branch),
        f('head', 'H', V.head),
        f('draft', 'd', null),
        f('label', 'l', V.labels),
        f('assignee', 'a', V.logins),
        f('reviewer', 'r', V.reviewers),
      ]),
      requiredFlags: [
        { flag: 'head', reason: 'there is no local checkout, so name the branch you pushed' },
        { flag: 'title', reason: 'gh would prompt for it' },
        { flag: 'body', reason: 'gh would prompt for it' },
      ],
    },
    // gh pr/merge: with a method gh never prompts, and with a PR and -R it asks no checkout. GitHub refuses the merge when
    // the head is not --match-head-commit's. Left out: --admin (branch protection), --auto and --disable-auto (a merge
    // later, of whatever the head is then), --delete-branch, --author-email. On a base with a merge queue gh turns on
    // auto-merge by itself, so the server asks GitHub first and refuses there (`ghPrMergeTarget`).
    merge: {
      ...spec('write', 'repo', { min: 1, max: 1, value: V.pull }, [
        f('match-head-commit', undefined, V.fullSha),
        f('merge', 'm', null),
        f('squash', 's', null),
        f('rebase', 'r', null),
        f('subject', 't', V.line),
        f('body', 'b', V.text),
      ]),
      requiredFlags: [
        { flag: 'match-head-commit', reason: 'the full SHA of the head whose checks and review you checked' },
      ],
      oneFlagOf: ['merge', 'squash', 'rebase'],
    },
    comment: spec('write', 'repo', ONE_NUMBER, [f('body', 'b', V.text)]),
    review: spec('write', 'repo', ONE_NUMBER, [
      f('approve', 'a', null),
      f('request-changes', 'r', null),
      f('comment', 'c', null),
      f('body', 'b', V.text),
    ]),
    edit: spec('write', 'repo', ONE_NUMBER, [
      f('title', 't', V.line),
      f('body', 'b', V.text),
      f('base', 'B', V.branch),
      f('add-label', undefined, V.labels),
      f('remove-label', undefined, V.labels),
      f('add-assignee', undefined, V.logins),
      f('remove-assignee', undefined, V.logins),
      f('add-reviewer', undefined, V.reviewers),
      f('remove-reviewer', undefined, V.reviewers),
      f('milestone', 'm', V.line),
      f('remove-milestone', undefined, null),
      f('add-project', undefined, V.line),
      f('remove-project', undefined, V.line),
    ]),
    close: spec('write', 'repo', ONE_NUMBER, [f('comment', 'c', V.text)]),
    reopen: spec('write', 'repo', ONE_NUMBER, [f('comment', 'c', V.text)]),
    ready: spec('write', 'repo', ONE_NUMBER, [f('undo', undefined, null)]),
  },
  issue: {
    view: spec('read', 'repo', ONE_NUMBER, [f('comments', 'c', null), ...OUTPUT]),
    list: spec('read', 'repo', NO_POSITIONAL, [
      f('state', 's', oneOf(['open', 'closed', 'all'])),
      f('label', 'l', V.labels),
      f('author', 'A', V.login),
      f('assignee', 'a', V.login),
      f('mention', undefined, V.login),
      f('milestone', 'm', V.line),
      f('search', 'S', V.line),
      f('type', undefined, V.line),
      f('app', undefined, V.login),
      LIMIT_FLAG,
      ...OUTPUT,
    ]),
    status: spec('read', 'repo', NO_POSITIONAL, [...OUTPUT]),
    create: spec('write', 'repo', NO_POSITIONAL, [
      f('title', 't', V.line),
      f('body', 'b', V.text),
      f('label', 'l', V.labels),
      f('assignee', 'a', V.logins),
      f('milestone', 'm', V.line),
      f('project', 'p', V.line),
      f('type', undefined, V.line),
      f('parent', undefined, V.number),
    ]),
    comment: spec('write', 'repo', ONE_NUMBER, [f('body', 'b', V.text)]),
    edit: spec('write', 'repo', ONE_NUMBER, [
      f('title', 't', V.line),
      f('body', 'b', V.text),
      f('add-label', undefined, V.labels),
      f('remove-label', undefined, V.labels),
      f('add-assignee', undefined, V.logins),
      f('remove-assignee', undefined, V.logins),
      f('milestone', 'm', V.line),
      f('remove-milestone', undefined, null),
      f('add-project', undefined, V.line),
      f('remove-project', undefined, V.line),
      f('type', undefined, V.line),
      f('remove-type', undefined, null),
    ]),
    close: spec('write', 'repo', ONE_NUMBER, [
      f('comment', 'c', V.text),
      f('reason', 'r', oneOf(['completed', 'not planned', 'duplicate'])),
      f('duplicate-of', undefined, V.number),
    ]),
    reopen: spec('write', 'repo', ONE_NUMBER, [f('comment', 'c', V.text)]),
  },
  repo: {
    view: spec('read', 'positional-repo', { min: 1, max: 1, value: V.repo }, [f('branch', 'b', V.branch), ...OUTPUT]),
    list: spec('read', 'none', { min: 0, max: 1, value: V.owner }, [
      LIMIT_FLAG,
      ...OUTPUT,
      f('visibility', undefined, oneOf(['public', 'private', 'internal'])),
      f('archived', undefined, null),
      f('no-archived', undefined, null),
      f('fork', undefined, null),
      f('source', undefined, null),
      f('language', 'l', V.line),
      f('topic', undefined, V.labels),
    ]),
  },
  run: {
    view: spec('read', 'repo', { min: 0, max: 1, value: V.number }, [
      f('attempt', 'a', V.number),
      f('job', 'j', V.number),
      f('log', undefined, null),
      f('log-failed', undefined, null),
      f('verbose', 'v', null),
      f('exit-status', undefined, null),
      ...OUTPUT,
    ]),
    // gh's -e (--event) and -w (--workflow) shorts are refused everywhere; the long names stay.
    list: spec('read', 'repo', NO_POSITIONAL, [
      f('branch', 'b', V.branch),
      f('commit', 'c', V.sha),
      f('created', undefined, V.date),
      f('event', undefined, V.event),
      f('status', 's', RUN_STATUS),
      f('user', 'u', V.login),
      f('workflow', undefined, V.workflow),
      f('all', 'a', null),
      LIMIT_FLAG,
      ...OUTPUT,
    ]),
    watch: spec('read', 'repo', ONE_NUMBER, [f('compact', undefined, null), f('interval', 'i', V.seconds)]),
    // `run rerun` and `run cancel` are refused (NEVER_SUBCOMMANDS): re-running a past deploy run
    // redeploys, and cancelling one mid-way can leave a half deploy.
  },
  workflow: {
    view: spec('read', 'repo', { min: 1, max: 1, value: V.workflow }, [f('ref', 'r', V.branch), f('yaml', 'y', null)]),
    list: spec('read', 'repo', NO_POSITIONAL, [f('all', 'a', null), LIMIT_FLAG, ...OUTPUT]),
  },
  release: {
    view: spec('read', 'repo', { min: 0, max: 1, value: V.tag }, [...OUTPUT]),
    // gh's -O (--order) short is refused everywhere; --order stays.
    list: spec('read', 'repo', NO_POSITIONAL, [
      f('exclude-drafts', undefined, null),
      f('exclude-pre-releases', undefined, null),
      f('order', undefined, V.order),
      LIMIT_FLAG,
      ...OUTPUT,
    ]),
  },
  label: {
    list: spec('read', 'repo', NO_POSITIONAL, [
      LIMIT_FLAG,
      f('search', 'S', V.line),
      f('sort', undefined, oneOf(['created', 'name'])),
      f('order', undefined, V.order),
      ...OUTPUT,
    ]),
    create: spec('write', 'repo', { min: 1, max: 1, value: V.line }, [
      f('color', 'c', V.color),
      f('description', 'd', V.line),
      f('force', 'f', null),
    ]),
    edit: spec('write', 'repo', { min: 1, max: 1, value: V.line }, [
      f('color', 'c', V.color),
      f('description', 'd', V.line),
      f('name', 'n', V.line),
    ]),
  },
  search: {
    repos: spec('read', 'none', queryTerms(0), [
      ...SEARCH_COMMON,
      SEARCH_ORDER,
      f('language', undefined, V.line),
      f('topic', undefined, V.labels),
      f('visibility', undefined, oneOf(['public', 'private', 'internal'])),
      f('archived', undefined, null),
      f('sort', undefined, oneOf(['forks', 'help-wanted-issues', 'stars', 'updated'])),
    ]),
    issues: spec('read', 'none', queryTerms(0), [
      ...SEARCH_COMMON,
      SEARCH_ORDER,
      ...ISSUE_SEARCH,
      f('include-prs', undefined, null),
      f('sort', undefined, ISSUE_SORT),
    ]),
    prs: spec('read', 'none', queryTerms(0), [
      ...SEARCH_COMMON,
      SEARCH_ORDER,
      ...ISSUE_SEARCH,
      f('base', 'B', V.branch),
      f('head', 'H', V.branch),
      f('draft', undefined, null),
      f('merged', undefined, null),
      f('merged-at', undefined, V.date),
      f('checks', undefined, oneOf(['pending', 'success', 'failure'])),
      f('review', undefined, oneOf(['none', 'required', 'approved', 'changes_requested'])),
      f('review-requested', undefined, V.login),
      f('reviewed-by', undefined, V.login),
      f('sort', undefined, ISSUE_SORT),
    ]),
    // gh 2.104.0 `search code` has neither --order nor --sort.
    code: spec('read', 'none', queryTerms(1), [
      ...SEARCH_COMMON,
      REPO_FLAG,
      f('language', undefined, V.line),
      f('extension', undefined, V.line),
      f('filename', undefined, V.line),
    ]),
    commits: spec('read', 'none', queryTerms(0), [
      ...SEARCH_COMMON,
      SEARCH_ORDER,
      REPO_FLAG,
      f('author', undefined, V.login),
      f('committer', undefined, V.login),
      f('hash', undefined, V.sha),
      f('author-date', undefined, V.date),
      f('committer-date', undefined, V.date),
      f('sort', undefined, oneOf(['author-date', 'committer-date'])),
    ]),
  },
  cache: {
    // gh's -O (--order) short is refused everywhere; --order stays.
    list: spec('read', 'repo', NO_POSITIONAL, [
      LIMIT_FLAG,
      ...OUTPUT,
      f('key', 'k', V.cacheKey),
      f('ref', 'r', V.ref),
      f('order', undefined, V.order),
      f('sort', 'S', oneOf(['created_at', 'last_accessed_at', 'size_in_bytes'])),
    ]),
  },
  ruleset: {
    list: spec('read', 'repo-or-org', NO_POSITIONAL, [LIMIT_FLAG, f('parents', 'p', null), f('org', 'o', V.owner)]),
    view: spec('read', 'repo-or-org', ONE_NUMBER, [f('parents', 'p', null), f('org', 'o', V.owner)]),
    // gh ruleset/check: with neither a branch nor --default it runs `git` for the current branch.
    check: {
      ...spec('read', 'repo', { min: 0, max: 1, value: V.branch }, [f('default', undefined, null)]),
      positionalOrFlag: {
        flag: 'default',
        reason:
          'gh ruleset check needs exactly one of a branch name or --default: without either gh asks local git, and there is no checkout.',
      },
    },
  },
  // gh's -e (--env) short is refused everywhere; --env stays.
  variable: {
    list: spec('read', 'repo-or-org', NO_POSITIONAL, [
      f('env', undefined, V.envName),
      f('org', 'o', V.owner),
      ...OUTPUT,
    ]),
    get: spec('read', 'repo-or-org', { min: 1, max: 1, value: V.variableName }, [
      f('env', undefined, V.envName),
      f('org', 'o', V.owner),
      ...OUTPUT,
    ]),
  },
});

/** Commands that are never allowed, with the sentence the model gets. Anything else outside the table gets a generic one. */
const NEVER_COMMANDS = new Map<string, string>([
  ['auth', 'gh auth is not available here: this tool always runs as the bot.'],
  ['extension', 'gh extension is not available here.'],
  ['ext', 'gh extension is not available here.'],
  ['alias', 'gh alias is not available here: pass the full command.'],
  ['config', 'gh config is not available here.'],
  ['codespace', 'gh codespace is not available here.'],
  ['cs', 'gh codespace is not available here.'],
  ['ssh-key', 'gh ssh-key is not available here.'],
  ['gpg-key', 'gh gpg-key is not available here.'],
  ['gist', 'gh gist is not available here.'],
  ['browse', 'gh browse is not available here: there is no browser.'],
  ['attestation', 'gh attestation is not available here.'],
  ['completion', 'gh completion is not available here.'],
  ['secret', 'gh secret is not available here: secrets never pass through this tool.'],
  ['org', 'gh org is not available here.'],
  ['project', 'gh project is not available here.'],
]);

const NOT_HERE = (command: string, sub: string, why = '') => `gh ${command} ${sub} is not available here${why}.`;

/** Subcommands of allowed commands that are never allowed. */
const NEVER_SUBCOMMANDS = new Map<string, Map<string, string>>([
  [
    'repo',
    new Map(
      ['create', 'delete', 'edit', 'rename', 'archive', 'unarchive', 'fork', 'clone', 'sync', 'set-default'].map(
        (sub) => [sub, NOT_HERE('repo', sub, ': repository settings are out of scope for this tool')],
      ),
    ).set('deploy-key', NOT_HERE('repo', 'deploy-key', ': keys never pass through this tool')),
  ],
  [
    'run',
    new Map([
      ['download', NOT_HERE('run', 'download', ': it writes files; read logs with gh run view --log')],
      ['rerun', NOT_HERE('run', 'rerun', `: ${INSTEAD.rerun}`)],
      ['cancel', NOT_HERE('run', 'cancel', `: ${INSTEAD.cancel}`)],
    ]),
  ],
  [
    'release',
    new Map(
      ['create', 'upload', 'edit', 'delete', 'delete-asset'].map((sub) => [
        sub,
        NOT_HERE('release', sub, `: ${INSTEAD.release}`),
      ]),
    ).set('download', NOT_HERE('release', 'download', ': it writes files; read release details with gh release view')),
  ],
  ['pr', new Map([['checkout', NOT_HERE('pr', 'checkout', ': there is no local checkout')]])],
  [
    'workflow',
    new Map([
      ['run', NOT_HERE('workflow', 'run', `: ${INSTEAD.dispatch}`)],
      ['enable', NOT_HERE('workflow', 'enable')],
      ['disable', NOT_HERE('workflow', 'disable')],
    ]),
  ],
  ['variable', new Map(['set', 'delete'].map((sub) => [sub, NOT_HERE('variable', sub)]))],
  ['cache', new Map([['delete', NOT_HERE('cache', 'delete')]])],
  ['label', new Map([['delete', NOT_HERE('label', 'delete')]])],
  [
    'issue',
    new Map(
      ['delete', 'transfer', 'pin', 'unpin', 'lock', 'unlock', 'develop'].map((sub) => [sub, NOT_HERE('issue', sub)]),
    ),
  ],
]);

// ── gh api ────────────────────────────────────────────────

const API_FLAGS: readonly GhFlagSpec[] = deepFreeze([
  f('method', 'X', oneOf(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])),
  { long: 'raw-field', short: 'f', value: rawField, repeatable: true },
  { long: 'field', short: 'F', value: typedField, repeatable: true },
  f('header', 'H', header),
  JQ_FLAG,
  f('paginate', undefined, null),
  f('slurp', undefined, null),
  f('include', 'i', null),
  f('silent', undefined, null),
]);

// Any one of these path segments marks a credential endpoint, for every method. secret-scanning
// alerts carry the leaked secret itself. `user/…` is the token's own account and is refused as a whole.
const CREDENTIAL_SEGMENTS = new Set([
  'secret-scanning',
  'private-registries',
  'secrets',
  'keys',
  'gpg_keys',
  'ssh_signing_keys',
  'authorizations',
  'applications',
  'access_tokens',
  'hooks',
  'registration-token',
  'remove-token',
  'personal-access-tokens',
  'personal-access-token-requests',
  'credential-authorizations',
  'organization-secrets',
  'installation',
  'app',
  'tokens',
  'codespaces',
]);

// Path positions that hold an owner, repository or account name, so a repository named `app` or an
// org named `hooks` is not read as a credential segment.
const NAME_POSITIONS = new Map<string, readonly number[]>([
  ['repos', [1, 2]],
  ['networks', [1, 2]],
  ['orgs', [1]],
  ['users', [1]],
  ['enterprises', [1]],
]);

// Under repos/{owner}/{repo}/, segments that start user data rather than an API area. Everything
// after one of these is a file path or a ref (a ref may span segments: `feature/x`), and no
// credential endpoint lives below them.
const REPO_DATA_TAIL = new Set(['contents', 'branches', 'commits', 'compare', 'tags', 'readme']);
// The same after the `git` area: git/ref, git/refs, git/matching-refs, git/trees (a tree may be
// named by ref). Only `git` at index 3 is the area; index 2 is the repository name.
const REPO_GIT_DATA_TAIL = new Set(['ref', 'refs', 'matching-refs', 'trees']);
// One segment after these is a name (`labels/{name}`, `environments/{name}`, `variables/{name}`);
// what follows it is an API area again (`environments/{name}/secrets` stays refused).
const REPO_NAME_AFTER = new Set(['labels', 'environments', 'variables']);

function credentialSegment(segments: readonly string[]): string | null {
  const lower = segments.map((segment) => segment.toLowerCase());
  if (lower[0] === 'user') return segments[0];
  const names = new Set(NAME_POSITIONS.get(lower[0]) ?? []);
  for (const [i, segment] of lower.entries()) {
    if (names.has(i)) continue;
    if (CREDENTIAL_SEGMENTS.has(segment)) return segments[i];
    if (lower[0] !== 'repos' || i < 3) continue;
    if (REPO_DATA_TAIL.has(segment) || (i === 4 && lower[3] === 'git' && REPO_GIT_DATA_TAIL.has(segment))) return null;
    if (REPO_NAME_AFTER.has(segment)) names.add(i + 1);
  }
  return null;
}

type ApiPath = { ok: true; path: string; segments: string[] } | { ok: false; reason: string };

// GitHub's compare endpoint spells a commit range as <base>...<head>; deploy checks read it by SHA.
const COMPARE_SHA_RANGE_RE = /^[0-9a-f]{7,40}\.\.\.[0-9a-f]{7,40}$/;

/**
 * Normalizes a `gh api` endpoint: one leading slash, segments of `[A-Za-z0-9._-]` only. Full URLs,
 * percent-encoding, `..` (except the last segment of `repos/<owner>/<repo>/compare/<sha>...<sha>`),
 * empty segments (`//`, trailing `/`), placeholders and a `/` inside the query are refused rather
 * than repaired. The query string is checked but left out of the result.
 */
function normalizeApiPath(endpoint: string): ApiPath {
  if (endpoint.length === 0 || endpoint.length > 2048) return { ok: false, reason: 'is empty or too long' };
  if (/[\s\p{Cc}\\%#]/u.test(endpoint)) {
    return { ok: false, reason: 'may not hold whitespace, a backslash, % encoding or #' };
  }
  if (endpoint.includes('://')) return { ok: false, reason: 'must be a path, not a full URL' };
  const q = endpoint.indexOf('?');
  const rawPath = q < 0 ? endpoint : endpoint.slice(0, q);
  const query = q < 0 ? null : endpoint.slice(q + 1);
  const trimmed = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  const segments = trimmed.split('/');
  const compareRange =
    segments.length === 5 &&
    segments[0] === 'repos' &&
    segments[3] === 'compare' &&
    COMPARE_SHA_RANGE_RE.test(segments[4]);
  for (const [i, segment] of segments.entries()) {
    if (segment.length === 0) return { ok: false, reason: 'has an empty path segment (//, leading // or trailing /)' };
    if ((segment.includes('..') && !(compareRange && i === 4)) || segment === '.') {
      return { ok: false, reason: 'may not hold dot segments' };
    }
    if (!/^[A-Za-z0-9._-]+$/.test(segment)) {
      return { ok: false, reason: 'has a path segment with characters outside [A-Za-z0-9._-]' };
    }
  }
  if (query !== null) {
    if (query.length === 0 || !/^[A-Za-z0-9._=&,+*:-]+$/.test(query)) {
      return { ok: false, reason: 'may hold only key=value pairs after ? (or pass them with -f and -X GET)' };
    }
    if (query.includes('..') || PLACEHOLDER_RE.test(query)) {
      return { ok: false, reason: 'may not hold .. or placeholders in its query' };
    }
  }
  return { ok: true, path: `/${segments.join('/')}`, segments };
}

type GhWriteMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One (method, path pattern, fields) row of the REST write allowlist. `{n}`/`{id}` match a number, other `{x}` any one segment. */
export interface GhRestWriteRule {
  method: GhWriteMethod;
  path: string;
  /** Field names (`labels` also covers `labels[]`, `comments` covers `comments[][path]`). */
  fields: readonly string[];
}

const PR = 'repos/{owner}/{repo}/pulls';
const ISSUES = 'repos/{owner}/{repo}/issues';

export const GH_REST_WRITE_RULES: readonly GhRestWriteRule[] = deepFreeze([
  { method: 'POST', path: `${PR}/{n}/comments/{id}/replies`, fields: ['body'] },
  {
    method: 'POST',
    path: `${PR}/{n}/comments`,
    fields: ['body', 'commit_id', 'path', 'line', 'side', 'start_line', 'start_side', 'in_reply_to', 'subject_type'],
  },
  { method: 'POST', path: `${PR}/{n}/reviews`, fields: ['body', 'event', 'commit_id', 'comments'] },
  { method: 'POST', path: `${PR}/{n}/reviews/{id}/events`, fields: ['body', 'event'] },
  { method: 'POST', path: `${PR}/{n}/requested_reviewers`, fields: ['reviewers', 'team_reviewers'] },
  { method: 'POST', path: `${ISSUES}/{n}/comments`, fields: ['body'] },
  { method: 'PATCH', path: `${ISSUES}/comments/{id}`, fields: ['body'] },
  { method: 'PATCH', path: `${PR}/comments/{id}`, fields: ['body'] },
  { method: 'POST', path: `${ISSUES}/{n}/labels`, fields: ['labels'] },
  { method: 'DELETE', path: `${ISSUES}/{n}/labels`, fields: [] },
  { method: 'DELETE', path: `${ISSUES}/{n}/labels/{name}`, fields: [] },
  { method: 'POST', path: `${ISSUES}/comments/{id}/reactions`, fields: ['content'] },
  { method: 'POST', path: `${PR}/comments/{id}/reactions`, fields: ['content'] },
  { method: 'POST', path: `${ISSUES}/{n}/reactions`, fields: ['content'] },
]);

const NUMBER_SEGMENT_RE = /^[1-9][0-9]{0,15}$/;

function matchRule(rule: GhRestWriteRule, method: string, segments: readonly string[]): boolean {
  if (rule.method !== method) return false;
  const want = rule.path.split('/');
  if (want.length !== segments.length) return false;
  return want.every((part, i) => {
    if (part === '{n}' || part === '{id}') return NUMBER_SEGMENT_RE.test(segments[i]);
    if (/^\{[a-z]+\}$/.test(part)) return true;
    return part === segments[i];
  });
}

/**
 * The REST writes that have one place to go: merges, PR creation, workflow dispatches and releases. A merge has one form
 * (`gh pr merge`), pinned to a commit; so has PR creation (`gh pr create`), so the PR-issue precondition reads one kind
 * of body.
 */
function restAlternative(method: string, segments: readonly string[]): string | null {
  if (segments[0] !== 'repos' || segments.length < 4) return null;
  const area = segments[3];
  if (area === 'merges' || (area === 'pulls' && segments.length === 6 && segments[5] === 'merge')) return INSTEAD.merge;
  if (area === 'pulls' && segments.length === 4 && method === 'POST') return INSTEAD.createPr;
  if (area === 'dispatches' || (area === 'actions' && segments[4] === 'workflows' && segments[6] === 'dispatches')) {
    return INSTEAD.dispatch;
  }
  // actions/runs/{id}/rerun, actions/runs/{id}/rerun-failed-jobs, actions/jobs/{id}/rerun, and the
  // check-suite / check-run rerequest that re-runs a workflow the same way.
  const last = segments[segments.length - 1];
  if (
    (area === 'actions' && (segments[4] === 'runs' || segments[4] === 'jobs') && last.startsWith('rerun')) ||
    ((area === 'check-suites' || area === 'check-runs') && last === 'rerequest')
  ) {
    return INSTEAD.rerun;
  }
  // actions/runs/{id}/cancel and actions/runs/{id}/force-cancel.
  if (area === 'actions' && segments[4] === 'runs' && (last === 'cancel' || last === 'force-cancel')) {
    return INSTEAD.cancel;
  }
  if (area === 'releases') return INSTEAD.release;
  return null;
}

function classifyApi(rest: readonly string[]): GhArgvResult {
  const parsed = parseArgs(rest, API_FLAGS, 'api', 'gh api');
  if (!parsed.ok) return parsed.result;
  if (parsed.positionals.length !== 1) {
    return deny('positional-count', `gh api takes exactly one endpoint, got ${parsed.positionals.length}.`);
  }
  const endpoint = parsed.positionals[0];
  const head = endpoint.replace(/^\/+/, '').split(/[/?#]/, 1)[0].toLowerCase();
  if (head === 'graphql') return classifyGraphql(endpoint, parsed.flags);

  const normalized = normalizeApiPath(endpoint);
  if (!normalized.ok) return deny('api-path-invalid', `gh api endpoint ${show(endpoint)} ${normalized.reason}.`);
  const { path, segments } = normalized;
  const credential = credentialSegment(segments);
  if (credential !== null) {
    return deny(
      'api-credential-path',
      `gh api ${show(path)} is refused: ${show(credential)} reaches credentials or the token's own account.`,
    );
  }

  const fields = [...(parsed.flags.get('raw-field') ?? []), ...(parsed.flags.get('field') ?? [])];
  // gh api: -X wins when given; otherwise any field means POST.
  const explicit = parsed.flags.get('method')?.[0];
  const method = explicit ?? (fields.length > 0 ? 'POST' : 'GET');
  const summary = `gh api ${method} ${path.length > 200 ? `${path.slice(0, 200)}…` : path}`;
  if (method === 'GET') return { ok: true, kind: 'read', summary };

  const rule = GH_REST_WRITE_RULES.find((candidate) => matchRule(candidate, method, segments));
  if (rule === undefined) {
    const alternative = restAlternative(method, segments);
    // Fields without -X make gh send a POST; the caller may have meant a read.
    const readHint = explicit === undefined ? ' (to read with these fields instead, add -X GET)' : '';
    return deny(
      'api-rest-write-not-allowlisted',
      alternative !== null
        ? `gh api ${method} ${show(path)} is not available here: ${alternative}${readHint}.`
        : `gh api ${method} ${show(path)} is not on the REST write allowlist${readHint}.`,
    );
  }
  const extra = fields.map(fieldKey).find((key) => !rule.fields.includes(fieldBase(key)));
  if (extra !== undefined) {
    const allowed = rule.fields.length === 0 ? 'none' : rule.fields.join(', ');
    return deny(
      'api-field-not-allowlisted',
      `Field ${show(extra)} is not allowed for ${method} ${rule.path} (allowed: ${allowed}).`,
    );
  }
  return { ok: true, kind: 'write', summary };
}

// ── gh api graphql ────────────────────────────────────────

/** Top-level mutation fields `gh api graphql` may call. Everything else, and every subscription, is refused. */
export const GH_GRAPHQL_MUTATIONS: readonly string[] = deepFreeze([
  'resolveReviewThread',
  'unresolveReviewThread',
  'addPullRequestReviewThreadReply',
  'addPullRequestReviewThread',
  'addPullRequestReview',
  'submitPullRequestReview',
  'addComment',
  'updateIssueComment',
  'updatePullRequestReviewComment',
  'minimizeComment',
  'unminimizeComment',
  'addReaction',
  'removeReaction',
  'addLabelsToLabelable',
  'removeLabelsFromLabelable',
  'markPullRequestReadyForReview',
  'convertPullRequestToDraft',
  'requestReviews',
]);

const MUTATION_SET = new Set(GH_GRAPHQL_MUTATIONS);
// GitHub's GraphQL schema has no workflow-dispatch or release mutation; merges and PR creation have
// their own paths. enqueuePullRequest puts a PR in the merge queue, which merges it;
// rerequestCheckSuite re-runs the suite's workflow like `gh run rerun`.
const MUTATION_ALTERNATIVES = new Map<string, string>([
  ['mergePullRequest', INSTEAD.merge],
  ['enablePullRequestAutoMerge', INSTEAD.merge],
  ['mergeBranch', INSTEAD.merge],
  ['enqueuePullRequest', INSTEAD.merge],
  ['createPullRequest', INSTEAD.createPr],
  ['rerequestCheckSuite', INSTEAD.rerun],
]);

/** The parts of graphql-js's DocumentNode this file reads. */
interface GraphqlDocument {
  definitions: ReadonlyArray<{
    kind: string;
    operation?: string;
    selectionSet?: { selections: ReadonlyArray<{ kind: string; name?: { value: string } }> };
  }>;
}

function classifyGraphql(endpoint: string, flags: Map<string, string[]>): GhArgvResult {
  if (endpoint !== 'graphql') {
    return deny('graphql-request-invalid', `Write the GraphQL endpoint exactly as graphql, not ${show(endpoint)}.`);
  }
  const method = flags.get('method')?.[0];
  if (method !== undefined && method !== 'POST') {
    return deny('graphql-request-invalid', 'gh api graphql is always a POST: drop -X or use -X POST.');
  }
  // gh sends `query` and `operationName` as the request itself and nests every other field under
  // `variables`. A bracketed spelling (`query[]`, `operationName[x]`) would put a second, unchecked
  // value under the same top-level key, so only the plain names are accepted (parseArgs already
  // refuses a plain name given twice).
  const allFields = [...(flags.get('raw-field') ?? []), ...(flags.get('field') ?? [])];
  const bracketed = allFields.map(fieldKey).find((key) => {
    const base = fieldBase(key);
    return (base === 'query' || base === 'operationName') && key !== base;
  });
  if (bracketed !== undefined) {
    return deny(
      'graphql-request-invalid',
      `Write query and operationName as plain fields, each at most once, not ${show(bracketed)}.`,
    );
  }
  if ((flags.get('field') ?? []).some((field) => fieldKey(field) === 'query')) {
    return deny('graphql-request-invalid', 'Pass the GraphQL query with -f query=…, not -F.');
  }
  const queryField = (flags.get('raw-field') ?? []).find((field) => fieldKey(field) === 'query');
  if (queryField === undefined) {
    return deny('graphql-request-invalid', 'gh api graphql needs the GraphQL document as -f query=….');
  }

  let document: GraphqlDocument;
  try {
    document = parse(queryField.slice('query='.length), {
      noLocation: true,
      maxTokens: MAX_GRAPHQL_TOKENS,
    }) as unknown as GraphqlDocument;
  } catch {
    return deny('graphql-parse-error', 'The GraphQL query does not parse: send one valid query or mutation document.');
  }

  const mutations: string[] = [];
  let operations = 0;
  for (const definition of document.definitions) {
    if (definition.kind === 'FragmentDefinition') continue;
    if (definition.kind !== 'OperationDefinition') {
      return deny(
        'graphql-definition-not-allowed',
        'The GraphQL document may hold only queries, mutations and fragments.',
      );
    }
    operations += 1;
    if (definition.operation === 'query') continue;
    if (definition.operation === 'subscription') {
      return deny('graphql-subscription', 'GraphQL subscriptions are not available here: use a query.');
    }
    if (definition.operation !== 'mutation') {
      return deny(
        'graphql-definition-not-allowed',
        'The GraphQL document may hold only queries, mutations and fragments.',
      );
    }
    for (const selection of definition.selectionSet?.selections ?? []) {
      if (selection.kind !== 'Field' || selection.name === undefined) {
        return deny(
          'graphql-mutation-root-fragment',
          'Fragments at the root of a GraphQL mutation are not allowed: name each mutation field directly.',
        );
      }
      // An alias (`a: mergePullRequest`) is only a label; the field name is what runs.
      const name = selection.name.value;
      if (!MUTATION_SET.has(name)) {
        const alternative = MUTATION_ALTERNATIVES.get(name);
        return deny(
          'graphql-mutation-not-allowlisted',
          alternative !== undefined
            ? `GraphQL mutation ${show(name)} is not available here: ${alternative}.`
            : `GraphQL mutation ${show(name)} is not on this tool's allowlist.`,
        );
      }
      mutations.push(name);
    }
  }
  if (operations === 0) {
    return deny('graphql-definition-not-allowed', 'The GraphQL document has no query or mutation to run.');
  }
  if (mutations.length === 0) return { ok: true, kind: 'read', summary: 'gh api graphql query' };
  if (flags.has('paginate') || flags.has('slurp')) {
    return deny('graphql-request-invalid', 'A GraphQL mutation may not use --paginate or --slurp.');
  }
  return { ok: true, kind: 'write', summary: `gh api graphql mutation ${[...new Set(mutations)].join(',')}` };
}

// ── argv parsing ──────────────────────────────────────────

type Parsed = { ok: true; flags: Map<string, string[]>; positionals: string[] } | { ok: false; result: GhArgvResult };

function refuse(code: GhArgvDenyCode, reason: string): Parsed {
  return { ok: false, result: deny(code, reason) };
}

/**
 * Canonical forms only: `--long value`, `--long=value`, `-s value`, bare booleans (also
 * `--long=true|false`). pflag also accepts `-sVALUE`, `-s=VALUE`, grouped shorts and `--`; each is a
 * place where this parser and gh could read the same argv differently, so each is refused. A
 * value-taking flag consumes the next token whatever it looks like, as pflag does.
 */
function parseArgs(
  tokens: readonly string[],
  flags: readonly GhFlagSpec[],
  context: 'api' | 'command',
  where: string,
): Parsed {
  const values = new Map<string, string[]>();
  const fieldKeys = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '-')
      return refuse('stdin-not-allowed', '"-" would read stdin, which is not available: pass values inline.');
    if (token === '--') return refuse('flag-form', 'The "--" end-of-flags marker is not allowed.');
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    let flag: GhFlagSpec | undefined;
    let inline: string | undefined;
    let spelled: string;
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      const name = eq < 0 ? body : body.slice(0, eq);
      inline = eq < 0 ? undefined : body.slice(eq + 1);
      const never = NEVER_BY_LONG.get(name);
      if (never !== undefined) return refuse('flag-never-allowed', never.reason);
      flag = flags.find((candidate) => candidate.long === name);
      if (flag === undefined) return refuse('flag-not-allowed', `${show(`--${name}`)} is not allowed for ${where}.`);
      spelled = `--${name}`;
    } else {
      if (token.length !== 2) {
        return refuse('flag-form', `${show(token)}: write a short flag alone, with its value as the next argument.`);
      }
      const never = neverShort(token[1], context);
      if (never !== undefined) return refuse('flag-never-allowed', never.shortReason ?? never.reason);
      flag = flags.find((candidate) => candidate.short === token[1]);
      if (flag === undefined) return refuse('flag-not-allowed', `${show(token)} is not allowed for ${where}.`);
      spelled = token;
    }
    const seen = values.get(flag.long);
    if (seen !== undefined && flag.repeatable !== true) {
      return refuse('flag-duplicate', `--${flag.long} is given more than once.`);
    }
    let value: string;
    if (flag.value === null) {
      if (inline !== undefined && inline !== 'true' && inline !== 'false') {
        return refuse('flag-value-invalid', `--${flag.long} takes no value (or =true / =false).`);
      }
      value = inline ?? 'true';
    } else {
      if (inline !== undefined) {
        value = inline;
      } else {
        if (i + 1 >= tokens.length) return refuse('flag-value-missing', `${spelled} needs a value.`);
        i += 1;
        value = tokens[i];
      }
      if (value === '-') {
        return refuse(
          'stdin-not-allowed',
          `${spelled} - would read stdin, which is not available: pass the value inline.`,
        );
      }
      const check = flag.value(value);
      if (!check.ok) return refuse(check.code, `${spelled} ${check.reason}.`);
      if (flag.repeatable === true) {
        // gh appends `key[]=…` to an array; any other key given twice is ambiguous.
        const key = fieldKey(value);
        if (fieldKeys.has(key) && !key.includes('[]')) {
          return refuse('flag-duplicate', `Field ${show(key)} is given more than once.`);
        }
        fieldKeys.add(key);
      }
    }
    values.set(flag.long, [...(seen ?? []), value]);
  }
  return { ok: true, flags: values, positionals };
}

function scopeProblem(scope: GhScope, flags: Map<string, string[]>, where: string): string | null {
  switch (scope) {
    case 'repo':
      return flags.has('repo') ? null : `${where} needs -R owner/name: there is no local checkout.`;
    case 'repo-or-org':
      return flags.has('repo') !== flags.has('org') ? null : `${where} needs exactly one of -R owner/name or --org.`;
    case 'positional-repo':
    case 'none':
      return null;
  }
}

function classify(args: unknown): GhArgvResult {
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

  const [command, subcommand, ...rest] = argv;
  if (command === 'api') return classifyApi(argv.slice(1));
  const never = NEVER_COMMANDS.get(command);
  if (never !== undefined) return deny('command-not-allowed', never);
  const entry = hasOwn(GH_COMMAND_TABLE, command) ? GH_COMMAND_TABLE[command] : undefined;
  if (entry === undefined) {
    return deny(
      'command-not-allowed',
      `gh ${show(command)} is not available here: the commands are ${[...Object.keys(GH_COMMAND_TABLE), 'api'].join(', ')}.`,
    );
  }
  const name = subcommand ?? '';
  const neverSub = NEVER_SUBCOMMANDS.get(command)?.get(name);
  if (neverSub !== undefined) return deny('subcommand-not-allowed', neverSub);
  const sub = hasOwn(entry, name) ? entry[name] : undefined;
  if (sub === undefined) {
    const which = name === '' ? 'needs a subcommand' : `${show(name)} is not available here`;
    return deny(
      'subcommand-not-allowed',
      `gh ${command} ${which}: the subcommands are ${Object.keys(entry).join(', ')}.`,
    );
  }

  const where = `gh ${command} ${name}`;
  const parsed = parseArgs(rest, sub.flags, 'command', where);
  if (!parsed.ok) return parsed.result;
  const { positionals } = parsed;
  const { min, max, value } = sub.positionals;
  if (positionals.length < min || positionals.length > max) {
    const want = min === max ? `${min}` : `${min}-${max}`;
    return deny('positional-count', `${where} takes ${want} positional argument(s), got ${positionals.length}.`);
  }
  for (const positional of positionals) {
    const check = value(positional);
    if (!check.ok) {
      const code = check.code === 'repo-host-not-allowed' ? check.code : 'positional-invalid';
      return deny(code, `${where} argument ${show(positional)} ${check.reason}.`);
    }
  }
  if (sub.positionalOrFlag !== undefined) {
    const flagSet = parsed.flags.get(sub.positionalOrFlag.flag)?.[0] === 'true';
    if (positionals.length > 0 === flagSet) return deny('target-required', sub.positionalOrFlag.reason);
  }
  const problem = scopeProblem(sub.scope, parsed.flags, where);
  if (problem !== null) return deny('repo-required', problem);
  const missing = sub.requiredFlags?.find(({ flag }) => !parsed.flags.has(flag));
  if (missing !== undefined) return deny('flag-required', `${where} needs --${missing.flag}: ${missing.reason}.`);
  if (sub.oneFlagOf !== undefined) {
    const given = sub.oneFlagOf.filter((flag) => parsed.flags.has(flag));
    if (given.length !== 1 || parsed.flags.get(given[0])?.[0] !== 'true') {
      return deny('flag-required', `${where} needs exactly one of --${sub.oneFlagOf.join(', --')}.`);
    }
  }

  const repo = sub.scope === 'positional-repo' ? positionals[0] : parsed.flags.get('repo')?.[0];
  if (value === V.pull) {
    const url = PULL_URL_RE.exec(positionals[0]);
    if (url !== null && url[1].toLowerCase() !== repo?.toLowerCase()) {
      return deny('positional-invalid', `${where} argument ${show(positionals[0])} names another repository than -R.`);
    }
  }
  const org = parsed.flags.get('org')?.[0];
  const target = repo !== undefined ? ` ${repo}` : org !== undefined ? ` --org ${org}` : '';
  return { ok: true, kind: sub.kind, summary: `${where}${target}` };
}

/**
 * Classifies a gh argv (no shell; `gh` itself not included) as a read, a write, or a refusal with a
 * one-sentence reason for the model. Never throws: an unexpected failure is a refusal with code
 * `internal-error`.
 */
export function classifyGhArgv(args: unknown): GhArgvResult {
  try {
    return classify(args);
  } catch {
    return deny('internal-error', 'The gh argument check failed on this input, so the call is refused.');
  }
}

/**
 * The body a `gh pr create` argv sends, read by the parser of the check itself, so `--body x`, `--body=x` and `-b x`
 * are one thing: '' when it sends none or the check refuses the argv (it never runs), null when the argv is no
 * `pr create`. The PR-issue precondition reads it (`src/hooks/pr-issue-guard.ts`). Never throws.
 */
export function ghPrCreateBody(args: unknown): string | null {
  if (!Array.isArray(args) || args[0] !== 'pr' || args[1] !== 'create') return null;
  if (!classifyGhArgv(args).ok) return '';
  const parsed = parseArgs(args.slice(2), GH_COMMAND_TABLE.pr.create.flags, 'command', 'gh pr create');
  return parsed.ok ? (parsed.flags.get('body')?.[0] ?? '') : '';
}

/**
 * The PR an allowed `gh pr merge` argv merges; null when the check refuses the argv or it is no `pr merge`. The dev-tools
 * server reads it to ask about a merge queue before gh runs.
 */
export function ghPrMergeTarget(args: unknown): { owner: string; name: string; number: number } | null {
  if (!Array.isArray(args) || args[0] !== 'pr' || args[1] !== 'merge' || !classifyGhArgv(args).ok) return null;
  const parsed = parseArgs(args.slice(2), GH_COMMAND_TABLE.pr.merge.flags, 'command', 'gh pr merge');
  const repo = parsed.ok ? parsed.flags.get('repo')?.[0] : undefined;
  if (!parsed.ok || repo === undefined) return null;
  const [owner, name] = repo.split('/');
  return { owner, name, number: Number(PULL_URL_RE.exec(parsed.positionals[0])?.[2] ?? parsed.positionals[0]) };
}
