/**
 * The GitHub accounts the dev-tools `gh` tool may act as (`account`, #1578 decision 12), edited where they live:
 * `config.json` `server-tools.<name>.github` — `{ token: {"$secret": …}, repos, approveWhen?, mergeWhen?,
 * mergeMethods?, requiredChecks? }` — with the token in the secret store. No second store.
 *
 * A change rewrites that one section, as the permission map does (`permission-map.ts`): the file is parsed raw (no
 * `${VAR}` substitution, every `{"$secret"}` untouched), the one key is set or removed, the whole document is written
 * back atomically with the same key order, and a file that changed since it was parsed is not written (409).
 */

import * as fs from 'node:fs';
import { isAccountName } from '@soma/process-shared/dev-tools/gh-account-argv.js';
import { loadEnvGithub } from '@soma/process-shared/env-github/env-github-config.js';
import { writeConfigFileAtomically } from '../config-loader';

const { isSecretName, isSecretRef } = require('@soma/process-shared/secret-ref.js') as {
  isSecretName(name: unknown): boolean;
  isSecretRef(value: unknown): value is { $secret: string };
};

/** `server-tools.permission` is the tool levels, never a server. */
const PERMISSION_KEY = 'permission';
const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const;
/** `owner/name` as GitHub spells them. */
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A login, a `name[bot]` app or a branch: one word of printable characters. */
const WORD = /^[^\s\0]{1,200}$/;
/**
 * A check name as GitHub shows it — spaces and commas allowed (`Build and test`, a matrix job `test (ubuntu, 22)`); no
 * line break or NUL (the form takes one name per line).
 */
const CHECK = /^[^\0\r\n]{1,200}$/;

export class GithubAccountError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 | 500,
  ) {
    super(message);
    this.name = 'GithubAccountError';
  }
}

/** The rules of one account, as the page sends them. */
export interface GithubAccountRules {
  repos: string[];
  approveAuthors: string[];
  approveBases: string[];
  mergeAuthors: string[];
  mergeBases: string[];
  mergeMethods: string[];
  requiredChecks: string[];
}

/** One account as the page lists it: names and rules, never a value. */
export interface GithubAccountSummary {
  name: string;
  envUser?: string;
  repos: string[];
  approveWhen?: { authors: string[]; bases: string[] };
  mergeWhen?: { authors: string[]; bases: string[] };
  mergeMethods?: string[];
  requiredChecks?: string[];
  tokenSecret: string;
  tokenStored: boolean;
}

/**
 * Two secret names one file may answer to: the default macOS disk does not tell `github-Reviewer` from
 * `github-reviewer`, so ownership and use are judged without case — on every disk, so a config moved between hosts
 * means the same.
 */
export function sameSecretName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The secret an account added from the page keeps its token in. */
export function tokenSecretName(name: string): string {
  return `github-${name}`;
}

type Doc = Record<string, unknown>;

/** The entry has its own `github` key (a JSON object: no inherited key is named so). */
function hasGithub(entry: Doc): boolean {
  return Object.keys(entry).includes('github');
}

function isObject(value: unknown): value is Doc {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Server `name` of the section — its own key only: `constructor` is a name an account may have, not a lookup. */
function ownEntry(section: Doc, name: string): unknown {
  return Object.keys(section).includes(name) ? section[name] : undefined;
}

function stringList(value: unknown, what: string, rule: RegExp): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new GithubAccountError(`${what}: 문자열 목록이어야 합니다`, 400);
  }
  const out = [...new Set(value.map((v) => v.trim()).filter((v) => v !== ''))];
  const bad = out.find((v) => !rule.test(v));
  if (bad !== undefined) throw new GithubAccountError(`${what}: 올바르지 않은 값 "${bad}"`, 400);
  return out;
}

/** The account name, checked as the `gh` tool checks `account` and as the secret store names the token. */
export function checkAccountName(name: unknown): string {
  if (!isAccountName(name) || name === PERMISSION_KEY || !isSecretName(tokenSecretName(name as string))) {
    throw new GithubAccountError(
      '계정 이름은 글자나 숫자로 시작하고, 글자 · 숫자 · "." · "_" · "-"로 64자 이하입니다 (permission 제외)',
      400,
    );
  }
  return name as string;
}

/** The page's fields, checked: every list a list of single words, at least one repository and one rule. */
export function checkRules(body: Doc): GithubAccountRules {
  const rules: GithubAccountRules = {
    repos: stringList(body.repos, '저장소', REPO),
    approveAuthors: stringList(body.approveAuthors, '승인할 PR 작성자', WORD),
    approveBases: stringList(body.approveBases, '승인할 base', WORD),
    mergeAuthors: stringList(body.mergeAuthors, '머지할 PR 작성자', WORD),
    mergeBases: stringList(body.mergeBases, '머지할 base', WORD),
    mergeMethods: stringList(body.mergeMethods, '머지 방식', WORD),
    requiredChecks: stringList(body.requiredChecks, '필수 체크', CHECK),
  };
  if (rules.repos.length === 0) throw new GithubAccountError('저장소를 하나 이상 적으세요 (owner/name)', 400);
  if (rules.approveBases.length === 0 && rules.mergeBases.length === 0) {
    throw new GithubAccountError(
      '승인할 base나 머지할 base를 하나 이상 적으세요 — 없으면 이 계정으로 할 일이 없습니다',
      400,
    );
  }
  const unknown = rules.mergeMethods.find((m) => !(MERGE_METHODS as readonly string[]).includes(m));
  if (unknown !== undefined)
    throw new GithubAccountError(`머지 방식은 merge · squash · rebase 중에서: "${unknown}"`, 400);
  return rules;
}

/** The `github` section the rules make, its token the named secret — checked by the loader `gh` uses. */
export function githubSection(name: string, rules: GithubAccountRules, secret: string): Doc {
  const section: Doc = { token: { $secret: secret }, repos: rules.repos };
  if (rules.approveBases.length > 0) section.approveWhen = { authors: rules.approveAuthors, bases: rules.approveBases };
  if (rules.mergeBases.length > 0) section.mergeWhen = { authors: rules.mergeAuthors, bases: rules.mergeBases };
  if (rules.mergeMethods.length > 0) section.mergeMethods = rules.mergeMethods;
  if (rules.requiredChecks.length > 0) section.requiredChecks = rules.requiredChecks;
  try {
    // The loader the `gh` account path runs (a stand-in token: no secret is read to check a shape).
    loadEnvGithub(name, { github: { ...section, token: 'checked' } });
  } catch (error) {
    throw new GithubAccountError((error as Error).message, 400);
  }
  return section;
}

function parse(configFile: string): { text: string; doc: Doc; section: Doc } {
  let text: string;
  try {
    text = fs.readFileSync(configFile, 'utf-8');
  } catch {
    throw new GithubAccountError('설정 파일을 읽지 못했습니다', 409);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new GithubAccountError('설정 파일이 올바른 JSON이 아닙니다 — 호스트에서 확인하세요', 409);
  }
  if (!isObject(doc)) throw new GithubAccountError('설정 파일이 올바른 JSON 객체가 아닙니다', 409);
  const section = doc['server-tools'];
  // No section means no permission map either: server-tools would open to everyone (#1170). Never make one here.
  if (!isObject(section)) throw new GithubAccountError('설정에 server-tools 절이 없습니다', 409);
  return { text, doc, section };
}

interface WriteHooks {
  /** Tests: runs between the parse and the re-read that guards the write. */
  beforeWrite?: () => void;
}

function writeBack(configFile: string, original: string, doc: Doc, hooks?: WriteHooks): void {
  hooks?.beforeWrite?.();
  let now: string;
  try {
    now = fs.readFileSync(configFile, 'utf-8');
  } catch {
    throw new GithubAccountError('설정 파일을 다시 읽지 못했습니다', 409);
  }
  if (now !== original)
    throw new GithubAccountError('그사이 설정 파일이 바뀌었습니다 — 새로 불러온 뒤 다시 하세요', 409);
  try {
    writeConfigFileAtomically(configFile, `${JSON.stringify(doc, null, 2)}\n`);
  } catch (error) {
    throw new GithubAccountError(
      `설정 파일을 쓰지 못했습니다 (${(error as NodeJS.ErrnoException).code ?? (error as Error).name})`,
      500,
    );
  }
}

/** The secret a server's `github` section names for its token, or undefined. */
function tokenSecretOf(github: unknown): string | undefined {
  if (!isObject(github)) return undefined;
  return isSecretRef(github.token) ? github.token.$secret : undefined;
}

/** What the page needs before a write: whether the server has a `github` section, and its token's secret. */
export function readGithubAccount(configFile: string, name: string): { exists: boolean; tokenSecret?: string } {
  const { section } = parse(configFile);
  const entry = ownEntry(section, name);
  if (!isObject(entry) || !hasGithub(entry)) return { exists: false };
  const tokenSecret = tokenSecretOf(entry.github);
  return { exists: true, ...(tokenSecret ? { tokenSecret } : {}) };
}

/**
 * Set server `name`'s `github` section — a new server when there is none, next to its other sections when there is.
 * One that already has a `github` section is replaced only with `replace` (else 409).
 */
export function setGithubAccount(
  configFile: string,
  name: string,
  github: Doc,
  opts: { replace: boolean },
  hooks?: WriteHooks,
): { created: boolean } {
  const { text, doc, section } = parse(configFile);
  const entry = ownEntry(section, name);
  if (entry !== undefined && !isObject(entry)) {
    throw new GithubAccountError(`server-tools.${name}이 객체가 아닙니다 — 호스트에서 확인하세요`, 409);
  }
  const had = isObject(entry) && hasGithub(entry);
  if (had && !opts.replace) throw new GithubAccountError('같은 이름의 GitHub 계정이 이미 있습니다', 409);
  doc['server-tools'] = { ...section, [name]: { ...(isObject(entry) ? entry : {}), github } };
  writeBack(configFile, text, doc, hooks);
  return { created: !had };
}

/** Remove server `name`'s `github` section (the server too, when nothing else is left). Returns its token's secret. */
export function removeGithubAccount(
  configFile: string,
  name: string,
  hooks?: WriteHooks,
): { tokenSecret?: string; section: Doc } {
  const { text, doc, section } = parse(configFile);
  const entry = ownEntry(section, name);
  if (!isObject(entry) || !hasGithub(entry)) throw new GithubAccountError('그런 GitHub 계정이 없습니다', 404);
  const tokenSecret = tokenSecretOf(entry.github);
  const { github: _gone, ...rest } = entry;
  const next: Doc = { ...section };
  if (Object.keys(rest).length === 0) delete next[name];
  else next[name] = rest;
  doc['server-tools'] = next;
  writeBack(configFile, text, doc, hooks);
  return { ...(tokenSecret ? { tokenSecret } : {}), section: next };
}

function listOf(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? [...value] : undefined;
}

function whenOf(value: unknown): { authors: string[]; bases: string[] } | undefined {
  if (!isObject(value)) return undefined;
  return { authors: listOf(value.authors) ?? [], bases: listOf(value.bases) ?? [] };
}

/** Every server with a `github` section whose token is a secret reference, sorted by name. No secret is read. */
export function listGithubAccounts(section: Doc | null, stored: ReadonlySet<string>): GithubAccountSummary[] {
  if (!section) return [];
  const out: GithubAccountSummary[] = [];
  for (const [name, entry] of Object.entries(section)) {
    if (name === PERMISSION_KEY || !isObject(entry) || !isObject(entry.github)) continue;
    const github = entry.github;
    const tokenSecret = tokenSecretOf(github);
    if (!tokenSecret) continue;
    const approveWhen = whenOf(github.approveWhen);
    const mergeWhen = whenOf(github.mergeWhen);
    const mergeMethods = listOf(github.mergeMethods);
    const requiredChecks = listOf(github.requiredChecks);
    out.push({
      name,
      ...(typeof entry.envUser === 'string' ? { envUser: entry.envUser } : {}),
      repos: listOf(github.repos) ?? [],
      ...(approveWhen ? { approveWhen } : {}),
      ...(mergeWhen ? { mergeWhen } : {}),
      ...(mergeMethods ? { mergeMethods } : {}),
      ...(requiredChecks ? { requiredChecks } : {}),
      tokenSecret,
      tokenStored: stored.has(tokenSecret),
    });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
