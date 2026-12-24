import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyGhArgv } from './gh-argv.js';

/**
 * Every GitHub read the deploy workflow and the post-deploy QA skills prescribe must be one the
 * dev-tools `gh` classifier lets through as a read: those docs send the model to the same argv,
 * and a doc that teaches a refused argv (a branch with a `/` inside a `?query`, `%` encoding, a
 * compare with short SHAs) leaves every such read refused. Ported from the deleted broker's
 * gh-read-argv.test.ts.
 *
 * The docs spell a read in two ways, and this file extracts both:
 *  - an argv as a JSON array `["api", …]` / `["run", …]` (inline code or a fenced line) — a whole call,
 *    `{"args": […]}`, may be a write and is held to the classifier further down;
 *  - prose: an inline-code `repos/…` path, optionally followed by ` with ` / ` and ` and an
 *    inline-code `"-f", "k=v", …` list, and by `filter `<jq>``.
 * Each prose read is classified as `api -X GET <path> [-f k=v …] [--jq <filter>]`, with and without
 * `--paginate`, after its placeholders are filled.
 */

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');
const DOCS = [
  'src/prompt/workflows/deploy.prompt',
  'src/local/skills/deploy-qa/SKILL.md',
  'src/local/skills/qa-issue/SKILL.md',
] as const;
const readDoc = (doc: string) => readFileSync(resolve(REPO_ROOT, doc), 'utf8');

const FULL_SHA = (digit: string) => digit.repeat(40);
const SHORT_SHA = 'abc1234';

/**
 * Placeholder → value. A branch gets a value with a `/` on purpose, so an inline `?branch=<target>`
 * is refused. A short-SHA placeholder gets 7 hex digits, so a compare that uses one fails the
 * full-SHA check. An unknown placeholder fails the test: map it here consciously.
 */
const FILL: Record<string, string> = {
  'owner/repo': 'acme/widgets',
  repo: 'acme/widgets',
  path: 'repos/acme/widgets/pulls',
  key: 'per_page',
  value: '100',
  filter: '.',
  'pr-number': '12',
  'run-id': '123456',
  'job id': '654321',
  id: '123456',
  n: '1',
  N: '1',
  'CD workflow': 'deploy.yml',
  target: 'deploy/dev',
  branch: 'deploy/dev',
  source: 'deploy/dev',
  base: 'deploy/dev',
  integrationBranch: 'deploy/dev',
  head_sha: FULL_SHA('a'),
  after_sha: FULL_SHA('b'),
  after: FULL_SHA('b'),
  before: FULL_SHA('c'),
  sha: FULL_SHA('d'),
  head: FULL_SHA('9'),
  runningSha: FULL_SHA('e'),
  mergeSha: FULL_SHA('f'),
  target_sha: FULL_SHA('1'),
  source_sha: FULL_SHA('2'),
  'short sha': SHORT_SHA,
  'comment id': '123456',
  title: 'Add x',
  body: 'Closes #7',
  comment: 'nit: name it',
  file: 'src/a.ts',
  line: '12',
  PR_NODE_ID: 'PR_kwDOAAAAAA',
  THREAD_ID: 'PRRT_kwDOAAAAAA',
};

function fill(text: string): string {
  return text.replace(/<([^<>]+)>/g, (_, name: string) => {
    if (/7$/.test(name)) return SHORT_SHA;
    const value = FILL[name];
    if (value === undefined) throw new Error(`unknown placeholder <${name}> in ${JSON.stringify(text)}`);
    return value;
  });
}

interface DocRead {
  line: number;
  /** The read as the doc writes it, for failure messages. */
  source: string;
  path: string;
  pairs: string[];
  jq: string | null;
  /** Set when the doc gives the whole argv (a JSON array). */
  args: string[] | null;
}

const ARGV_RE = /\["(?:api|run|pr|issue)"(?:,\s*"[^"]*")*\]/g;
/** A whole `mcp__dev-tools__gh` input, `{"args": ["…", …]}`, each element a JSON string (escapes included). */
const DEV_TOOLS_CALL_RE = /\{"args":\s*\[(?:\s*"(?:[^"\\]|\\.)*"\s*,?)*\s*\]\}/g;

/** Every GitHub read the text prescribes. */
function extractReads(text: string): DocRead[] {
  const reads: DocRead[] = [];
  text.split('\n').forEach((lineText, index) => {
    const line = index + 1;
    for (const match of lineText.replace(DEV_TOOLS_CALL_RE, '').matchAll(ARGV_RE)) {
      const args = JSON.parse(fill(match[0])) as string[];
      reads.push({ line, source: match[0], path: args[3] ?? '', pairs: [], jq: null, args });
    }
    let current: DocRead | null = null;
    let last = 0;
    for (const span of lineText.matchAll(/`([^`]+)`/g)) {
      const between = lineText.slice(last, span.index);
      last = (span.index ?? 0) + span[0].length;
      const code = span[1];
      if (code.startsWith('[')) {
        current = null; // an argv array, taken whole above
      } else if (code.startsWith('repos/')) {
        current = { line, source: code, path: fill(code), pairs: [], jq: null, args: null };
        reads.push(current);
      } else if (code.startsWith('"-f"')) {
        const pairs = JSON.parse(`[${fill(code)}]`) as string[];
        if (current !== null && /^\s*(with|and)\s*$/.test(between)) {
          current.pairs.push(...pairs);
          current.source += ` with ${code}`;
        } else {
          // A paging or query example on its own: check it against a plain listing.
          reads.push({ line, source: code, path: FILL.path, pairs, jq: null, args: null });
        }
      } else if (current !== null && /filter\s*$/.test(between)) {
        current.jq = code;
      }
    }
  });
  return reads;
}

function argvOf(read: DocRead): string[] {
  if (read.args !== null) return read.args;
  return ['api', '-X', 'GET', read.path, ...read.pairs, ...(read.jq === null ? [] : ['--jq', read.jq])];
}

/** Why the read would not pass the classifier as written; empty when it would. */
function problems(read: DocRead): string[] {
  const found: string[] = [];
  const argv = argvOf(read);
  const variants = argv[0] === 'api' ? [argv, [...argv, '--paginate']] : [argv];
  for (const variant of variants) {
    const result = classifyGhArgv(variant);
    if (!result.ok) found.push(`refused (${result.code}): ${result.reason}`);
    else if (result.kind !== 'read') found.push(`classifies as ${result.kind}`);
  }
  if (argv.some((word) => word.includes('%'))) found.push('uses % encoding');
  const endpoint = argv.find((word) => word.startsWith('repos/')) ?? '';
  const segments = endpoint.split('?')[0].split('/');
  if (segments[3] === 'compare' && !/^[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/.test(segments[4] ?? '')) {
    found.push('compare without two full 40-character SHAs');
  }
  return found;
}

describe('every GitHub read the deploy and QA docs prescribe classifies as a dev-tools gh read', () => {
  for (const doc of DOCS) {
    it(doc, () => {
      const reads = extractReads(readDoc(doc));
      expect(reads.length).toBeGreaterThan(5);
      const failures = reads.flatMap((read) => problems(read).map((p) => `${doc}:${read.line} ${read.source} — ${p}`));
      expect(failures).toEqual([]);
    });
  }

  it('extracts the reads that matter, with their -f pairs and filters', () => {
    const deploy = extractReads(readDoc(DOCS[0]));
    const deployQa = extractReads(readDoc(DOCS[1]));
    const qaIssue = extractReads(readDoc(DOCS[2]));
    const has = (reads: DocRead[], path: RegExp, pair?: string) =>
      reads.some((r) => path.test(argvOf(r).join(' ')) && (pair === undefined || argvOf(r).includes(pair)));
    // deploy.prompt: the argv example, the CI poll's three lists, the CD listing by branch.
    expect(deploy.some((r) => r.args !== null)).toBe(true);
    expect(has(deploy, /\/commits\/a{40}\/check-runs /, 'filter=latest')).toBe(true);
    expect(has(deploy, /\/commits\/a{40}\/status /)).toBe(true);
    expect(has(deploy, /\/actions\/runs .*--jq /, `head_sha=${FULL_SHA('a')}`)).toBe(true);
    expect(has(deploy, /\/actions\/runs /, 'branch=deploy/dev')).toBe(true);
    expect(has(deploy, /\/compare\/1{40}\.\.\.2{40} --jq /)).toBe(true);
    // deploy-qa: the argv template, the CD workflow runs by branch, both compares, the closed PRs by base.
    expect(deployQa.some((r) => r.args !== null)).toBe(true);
    expect(has(deployQa, /\/actions\/workflows\/deploy\.yml\/runs /, 'branch=deploy/dev')).toBe(true);
    expect(has(deployQa, /\/compare\/b{40}\.\.\.e{40} --jq \.status/)).toBe(true);
    expect(has(deployQa, /\/compare\/c{40}\.\.\.b{40} .*--jq /, 'page=1')).toBe(true);
    expect(has(deployQa, /\/pulls /, 'base=deploy/dev')).toBe(true);
    // qa-issue: the argv template, the job log read, the compare, the open-PR listing.
    expect(qaIssue.some((r) => r.args !== null && r.args[0] === 'api')).toBe(true);
    expect(has(qaIssue, /^run view -R acme\/widgets --job 654321 --log$/)).toBe(true);
    expect(has(qaIssue, /\/compare\/f{40}\.\.\.e{40} --jq \.status/)).toBe(true);
    expect(has(qaIssue, /\/pulls /, 'state=open')).toBe(true);
  });

  it('fails a doc that reintroduces a refused form', () => {
    const bad = (line: string) => extractReads(line).flatMap(problems);
    // A branch (it holds a `/`) inside a ?query.
    expect(bad('a GitHub read of `repos/<owner/repo>/actions/runs?head_sha=<after_sha>&branch=<target>`')).not.toEqual(
      [],
    );
    // % encoding, in the path or in a -f value.
    expect(bad('a GitHub read of `repos/<owner/repo>/git/ref/heads/deploy%2Fdev`')).not.toEqual([]);
    expect(bad('a GitHub read of `repos/<owner/repo>/pulls` with `"-f", "base=deploy%2Fdev"`')).not.toEqual([]);
    // compare with short SHAs, as placeholders or literals, and in an argv array.
    expect(bad('a GitHub read of `repos/<owner/repo>/compare/<before7>...<after7>`')).not.toEqual([]);
    expect(bad('a GitHub read of `repos/<owner/repo>/compare/abc1234...def5678`')).not.toEqual([]);
    expect(bad('`["api", "-X", "GET", "repos/<owner/repo>/compare/<short sha>...<after>"]`')).not.toEqual([]);
    // A credential path, and a write in an argv array.
    expect(bad('a GitHub read of `repos/<owner/repo>/actions/secrets`')).not.toEqual([]);
    expect(bad('`["api", "repos/<owner/repo>/issues/<n>/comments", "-f", "body=x"]`')).not.toEqual([]);
    // The same reads written the allowed way pass.
    expect(
      bad(
        'a GitHub read of `repos/<owner/repo>/actions/runs` with `"-f", "head_sha=<after_sha>", "-f", "branch=<target>"`',
      ),
    ).toEqual([]);
    expect(bad('a GitHub read of `repos/<owner/repo>/compare/<before>...<after>` (filter `.status`)')).toEqual([]);
  });

  it('refuses an unknown placeholder instead of guessing a value', () => {
    expect(() => extractReads('a GitHub read of `repos/<owner/repo>/pulls/<pull>`')).toThrow(
      /unknown placeholder <pull>/,
    );
  });
});

/**
 * The skills also prescribe whole `mcp__dev-tools__gh` calls, as the tool's input `{"args": […]}`:
 * every such call must be one the classifier allows (a doc that teaches a refused argv leaves the
 * step refused in every session that follows it). Writes are allowed here; reads are not required.
 */
const DEV_TOOLS_DOCS = [
  'src/local/skills/github-pr/SKILL.md',
  'src/local/skills/zcheck/SKILL.md',
  'src/prompt/workflows/pr-review.prompt',
  'src/prompt/workflows/jira-create-pr.prompt',
  ...DOCS,
] as const;

interface DevToolsCall {
  line: number;
  source: string;
  args: string[];
}

/** Every `mcp__dev-tools__gh` call the text prescribes, its placeholders filled. */
function extractDevToolsCalls(text: string): DevToolsCall[] {
  const calls: DevToolsCall[] = [];
  text.split('\n').forEach((lineText, index) => {
    for (const match of lineText.matchAll(DEV_TOOLS_CALL_RE)) {
      const { args } = JSON.parse(fill(match[0])) as { args: string[] };
      calls.push({ line: index + 1, source: match[0], args });
    }
  });
  return calls;
}

describe('every mcp__dev-tools__gh call the skills and prompts prescribe is one the classifier allows', () => {
  for (const doc of DEV_TOOLS_DOCS) {
    it(doc, () => {
      const failures = extractDevToolsCalls(readDoc(doc)).flatMap((call) => {
        const result = classifyGhArgv(call.args);
        return result.ok ? [] : [`${doc}:${call.line} ${call.source} — refused (${result.code}): ${result.reason}`];
      });
      expect(failures).toEqual([]);
    });
  }

  it('extracts the github-pr calls: the four PR reads, then reply and resolve-thread', () => {
    const calls = extractDevToolsCalls(readDoc(DEV_TOOLS_DOCS[0]));
    expect(calls).toHaveLength(7);
    const results = calls.map((call) => classifyGhArgv(call.args));
    expect(results.map((r) => (r.ok ? r.kind : r.code))).toEqual([
      'read',
      'read',
      'read',
      'read',
      'write',
      'read',
      'write',
    ]);
    expect(calls.slice(0, 4).map((call) => call.args.find((word) => word.startsWith('repos/')))).toEqual([
      'repos/acme/widgets/pulls/12',
      'repos/acme/widgets/pulls/12/reviews',
      'repos/acme/widgets/pulls/12/comments',
      'repos/acme/widgets/pulls/12/files',
    ]);
    expect(calls[4].args).toContain('repos/acme/widgets/pulls/12/comments/123456/replies');
    expect(calls[6].args).toContain('id=PRRT_kwDOAAAAAA');
    expect(results[6].ok && results[6].summary).toMatch(/resolveReviewThread/);
  });

  it('the workflows that open or review a PR prescribe those calls', () => {
    const writes = (doc: string) =>
      extractDevToolsCalls(readDoc(doc)).flatMap((call) => {
        const result = classifyGhArgv(call.args);
        return result.ok && result.kind === 'write' ? [call.args] : [];
      });
    for (const doc of ['src/prompt/workflows/deploy.prompt', 'src/prompt/workflows/jira-create-pr.prompt']) {
      expect(
        writes(doc).map((args) => args.slice(0, 2)),
        doc,
      ).toEqual([['pr', 'create']]);
    }
    const [review, ...others] = writes('src/prompt/workflows/pr-review.prompt');
    expect(others).toEqual([]);
    expect(review).toContain('repos/acme/widgets/pulls/12/reviews');
    expect(review).toContain(`commit_id=${FULL_SHA('d')}`);
    // gh reads every -f before every -F, so the fields of one line comment go through one of them (gh api fields.go).
    const flags = review.flatMap((word, i) => (word.startsWith('comments[]') ? [review[i - 1]] : []));
    expect(flags.length).toBeGreaterThan(3);
    expect(new Set(flags)).toEqual(new Set(['-F']));
  });

  it('the merges the workflows and skills spell as a command are ones the tool allows', () => {
    const merges = (doc: string) => [...readDoc(doc).matchAll(/`gh (pr merge [^`]*)`/g)].map((m) => m[1]);
    const argv = (command: string) =>
      command
        .replace(/<(?:pr-number|number|번호)>/, '12')
        .replace(/<(?:owner\/repo|OWNER\/REPO)>/, 'acme/widgets')
        .replace(/<(?:head_sha|sha|SHA)>/, FULL_SHA('a'))
        .split(' ');
    const deploy = merges('src/prompt/workflows/deploy.prompt');
    const skill = merges('src/local/skills/z/SKILL.md');
    const review = merges('src/prompt/workflows/pr-review.prompt');
    expect([deploy.length, skill.length, review.length]).toEqual([1, 1, 1]);
    // pr-review leaves the repository and its method to the sentence around the command.
    for (const command of [deploy[0], skill[0], `${review[0]} -R <owner/repo> --squash`]) {
      expect(classifyGhArgv(argv(command)), command).toMatchObject({ ok: true, kind: 'write' });
    }
  });

  it('fails a doc that prescribes a refused call', () => {
    const refused = (line: string) => extractDevToolsCalls(line).filter((call) => !classifyGhArgv(call.args).ok).length;
    expect(refused('`{"args": ["pr", "merge", "<pr-number>", "-R", "<owner/repo>"]}`')).toBe(1);
    expect(refused('`{"args": ["issue", "create", "-R", "<owner/repo>", "--body-file", "/etc/passwd"]}`')).toBe(1);
    expect(
      refused(
        '`{"args": ["api", "graphql", "-f", "query=mutation { mergePullRequest(input: { pullRequestId: \\"x\\" }) { clientMutationId } }"]}`',
      ),
    ).toBe(1);
    // A run read without -R: there is no checkout.
    expect(refused('`{"args": ["run", "view", "<run-id>", "--log-failed"]}`')).toBe(1);
    expect(refused('`{"args": ["run", "view", "<run-id>", "-R", "<owner/repo>", "--log-failed"]}`')).toBe(0);
  });
});
