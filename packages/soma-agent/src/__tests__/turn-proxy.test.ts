/**
 * The node's side of a turn's LLM and git paths (#1531, .prd/42 §1 · §5, R7 · R8): one loopback proxy per agent,
 * bound to 127.0.0.1 only. A request carrying a live turn's token goes to the main side over that turn's data
 * connection (`api` frames); the git credential helper and the gh wrapper the CLI's env points at ask the main side
 * over the same connection (`rpc`), and the token they get lives in memory and in the helper's output only.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ApiFrame,
  fromWireData,
  type RpcCallFrame,
  type TurnChannelFrame,
  toWireData,
} from '@soma/remote-node/frames';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTurnProxy, TURN_PROXY_HOST, type TurnProxy } from '../turn-proxy';

const TOKEN = 'swtt_turn_token_for_tests_0123456789abcdef';
const OTHER = 'swtt_some_other_turn_token_0123456789abcdef';
const GIT_TOKEN = 'ghs_scoped_installation_token_value_1531';

let root: string;
let runDir: string;
let proxy: TurnProxy;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'turn-proxy-')));
  runDir = path.join(root, 'run');
  fs.mkdirSync(runDir, { mode: 0o700 });
  proxy = await startTurnProxy({ runDir, log: () => undefined });
});

afterEach(async () => {
  await proxy.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A turn whose main side is this test: every frame the proxy sends is kept; `answer` plays the main side. */
function fakeTurn(token = TOKEN, answer?: (frame: TurnChannelFrame, reply: (f: TurnChannelFrame) => void) => void) {
  const sent: TurnChannelFrame[] = [];
  const turn = proxy.addTurn(token, {
    send(frame) {
      sent.push(frame);
      if (answer) setImmediate(() => answer(frame, (f) => turn.deliver(f)));
      return true;
    },
    isClosed: false,
  });
  return { turn, sent };
}

function run(command: string, args: string[], env: Record<string, string>, stdin: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

/** Every file under `dir` whose bytes contain `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) hits.push(...filesContaining(full, needle));
    else if (entry.isFile() && fs.readFileSync(full).includes(needle)) hits.push(full);
  }
  return hits;
}

describe('the node’s loopback turn proxy', () => {
  it('listens on 127.0.0.1 only', () => {
    expect(TURN_PROXY_HOST).toBe('127.0.0.1');
    expect(proxy.address).toBe('127.0.0.1');
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
  });

  it('a request without a live turn token is refused here, and nothing goes to the main side', async () => {
    const { sent } = fakeTurn();
    for (const headers of [{}, { 'x-api-key': OTHER }, { authorization: `Bearer ${OTHER}` }]) {
      const res = await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers, body: '{}' });
      expect(res.status).toBe(401);
    }
    expect(sent).toEqual([]);
  });

  it('a live turn’s request goes to the main side as api frames, and the main side’s answer comes back', async () => {
    const body = JSON.stringify({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'x'.repeat(200_000) }],
    });
    const { sent } = fakeTurn(TOKEN, (frame, reply) => {
      if (frame.ch === 'api' && frame.type === 'end') {
        reply({ ch: 'api', type: 'response', id: frame.id, status: 200, headers: { 'content-type': 'text/plain' } });
        reply({ ch: 'api', type: 'body', id: frame.id, data: toWireData(Buffer.from('from the main side')) });
        reply({ ch: 'api', type: 'end', id: frame.id });
      }
    });
    const res = await fetch(`${proxy.url}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'x-api-key': TOKEN, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('from the main side');
    const api = sent.filter((f): f is ApiFrame => f.ch === 'api');
    const request = api[0];
    expect(request).toMatchObject({ ch: 'api', type: 'request', method: 'POST', path: '/v1/messages?beta=true' });
    expect(request.type === 'request' && request.headers['x-api-key']).toBe(TOKEN);
    const pieces = api.filter((f) => f.type === 'body');
    expect(pieces.length).toBeGreaterThan(1); // 200 KB in 64 KiB pieces
    expect(
      Buffer.concat(pieces.map((f) => (f.type === 'body' ? fromWireData(f.data) : Buffer.alloc(0)))).toString(),
    ).toBe(body);
    expect(api[api.length - 1]).toEqual({ ch: 'api', type: 'end', id: request.id });
  });

  it('once the turn ended its token opens nothing', async () => {
    const { turn, sent } = fakeTurn();
    turn.end();
    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': TOKEN },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(sent).toEqual([]);
  });

  // RN-10b (review round 1 of #1679, G5) — a client that gives up: what the main side has not taken of its exchange is
  // withdrawn before the abort, so a replay after a reconnect never starts it upstream (the CLI's retry is the one).
  it('a client that goes away: its exchange is withdrawn from the turn link, then aborted', async () => {
    const withdrawn: Array<[string, number, readonly string[]]> = [];
    const sent: TurnChannelFrame[] = [];
    proxy.addTurn('swtt_withdraw_turn_token_0123456789abcdef', {
      send(frame) {
        sent.push(frame);
        return true;
      },
      withdraw(ch, id, types) {
        withdrawn.push([ch, id, types]);
        return 1;
      },
      isClosed: false,
    });
    const controller = new AbortController();
    const pending = fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'swtt_withdraw_turn_token_0123456789abcdef' },
      body: '{}',
      signal: controller.signal,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(sent.some((f) => f.ch === 'api' && f.type === 'end')).toBe(true));
    controller.abort();
    await pending;
    await vi.waitFor(() => expect(sent.some((f) => f.ch === 'api' && f.type === 'abort')).toBe(true));
    const id = (sent[0] as { id: number }).id;
    expect(withdrawn).toEqual([['api', id, ['request', 'body', 'end']]]);
  });

  it('an exchange the main side aborts fails the request (502)', async () => {
    fakeTurn(TOKEN, (frame, reply) => {
      if (frame.ch === 'api' && frame.type === 'end') reply({ ch: 'api', type: 'abort', id: frame.id, message: 'no' });
    });
    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': TOKEN },
      body: '{}',
    });
    expect(res.status).toBe(502);
  });

  describe('git credential helper and gh wrapper (D2)', () => {
    const answerGit = (frame: TurnChannelFrame, reply: (f: TurnChannelFrame) => void) => {
      if (frame.ch !== 'rpc' || frame.type !== 'call') return;
      if (frame.params.path === 'o/r.git' || frame.params.path === undefined) {
        reply({ ch: 'rpc', type: 'result', id: frame.id, result: { username: 'x-access-token', password: GIT_TOKEN } });
      } else if (frame.params.path === 'esc/ape.git') {
        reply({ ch: 'rpc', type: 'fail', id: frame.id, message: 'bad\u001b[31m words\rover\u0007 here' });
      } else {
        reply({ ch: 'rpc', type: 'fail', id: frame.id, message: 'not the session repository' });
      }
    };

    function gitEnv(env: Record<string, string>): Record<string, string> {
      return { ...env, HOME: path.join(root, 'home'), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
    }

    it('git asks the main side over rpc with the turn token, and gets the session repository token', async () => {
      fs.mkdirSync(path.join(root, 'home'));
      const { turn, sent } = fakeTurn(TOKEN, answerGit);
      const env = gitEnv(turn.env({ PATH: process.env.PATH ?? '/usr/bin:/bin' }));
      const filled = await run('git', ['credential', 'fill'], env, 'protocol=https\nhost=github.com\npath=o/r.git\n\n');
      expect(filled.stderr).toBe('');
      expect(filled.code).toBe(0);
      expect(filled.stdout).toContain('username=x-access-token\n');
      expect(filled.stdout).toContain(`password=${GIT_TOKEN}\n`);
      const calls = sent.filter((f): f is RpcCallFrame => f.ch === 'rpc' && f.type === 'call');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'git-credential',
        token: TOKEN,
        params: { protocol: 'https', host: 'github.com', path: 'o/r.git' },
      });
      // Memory and the helper's output only: nothing of it on the node's disk.
      expect(filesContaining(root, GIT_TOKEN)).toEqual([]);
      // The turn token is not on disk either (the helper reads it from its env).
      expect(filesContaining(root, TOKEN)).toEqual([]);
    }, 30_000);

    it('another repository is refused: git gets no credential', async () => {
      fs.mkdirSync(path.join(root, 'home'));
      const { turn } = fakeTurn(TOKEN, answerGit);
      const env = gitEnv(turn.env({ PATH: process.env.PATH ?? '/usr/bin:/bin' }));
      const filled = await run('git', ['credential', 'fill'], env, 'protocol=https\nhost=github.com\npath=x/y.git\n\n');
      expect(filled.code).not.toBe(0);
      expect(filled.stdout).not.toContain('password=');
    }, 30_000);

    it('#1646 — the main side’s refusal reaches git’s stderr in its own words (never a silent 403)', async () => {
      fs.mkdirSync(path.join(root, 'home'));
      const { turn } = fakeTurn(TOKEN, answerGit);
      const env = gitEnv(turn.env({ PATH: process.env.PATH ?? '/usr/bin:/bin' }));
      const filled = await run('git', ['credential', 'fill'], env, 'protocol=https\nhost=github.com\npath=x/y.git\n\n');
      expect(filled.code).not.toBe(0);
      expect(filled.stdout).not.toContain('password=');
      expect(filled.stderr).toContain('soma-agent: not the session repository');
    }, 30_000);

    it('#1646 — a refusal’s control characters never reach the terminal (ESC, CR, BEL dropped)', async () => {
      fs.mkdirSync(path.join(root, 'home'));
      const { turn } = fakeTurn(TOKEN, answerGit);
      const env = gitEnv(turn.env({ PATH: process.env.PATH ?? '/usr/bin:/bin' }));
      const filled = await run(
        'git',
        ['credential', 'fill'],
        env,
        'protocol=https\nhost=github.com\npath=esc/ape.git\n\n',
      );
      expect(filled.code).not.toBe(0);
      expect(filled.stderr).toContain('soma-agent: bad[31m wordsover here');
      expect(filled.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
    }, 30_000);

    it('#1647 — git makes no template hooks for a turn: a clone or init in the card’s folder writes no `.git/hooks`', async () => {
      const { turn } = fakeTurn();
      const env = turn.env({ PATH: '/usr/bin:/bin' });
      const count = Number(env.GIT_CONFIG_COUNT);
      const config = Array.from({ length: count }, (_, i) => [
        env[`GIT_CONFIG_KEY_${i}`],
        env[`GIT_CONFIG_VALUE_${i}`],
      ]);
      // An empty template directory: git copies no sample hooks (the CLI's sandbox refuses every write under a
      // `.git/hooks` in the card's folder — a clone with the default template fails there).
      expect(config).toContainEqual(['init.templateDir', '']);
      fs.mkdirSync(path.join(root, 'home'));
      const made = await run(
        'git',
        ['init', '-q', path.join(root, 'card', 'm1')],
        gitEnv(env as Record<string, string>),
        '',
      );
      expect(made.code).toBe(0);
      expect(fs.existsSync(path.join(root, 'card', 'm1', '.git', 'config'))).toBe(true);
      expect(fs.existsSync(path.join(root, 'card', 'm1', '.git', 'hooks'))).toBe(false);
    }, 30_000);

    describe('#1647 — the turn’s `git clone` keeps the clone’s git folder inside the clone, under a name git does not protect', () => {
      /** Run `script` with the turn's env in a fresh card folder holding `origin.git` (one commit, file `f`). */
      async function inCard(script: string[], options: { readonly pathBefore?: string } = {}) {
        fs.mkdirSync(path.join(root, 'home'), { recursive: true });
        const card = path.join(root, 'card');
        fs.mkdirSync(card, { recursive: true });
        const { turn } = fakeTurn();
        const base = process.env.PATH ?? '/usr/bin:/bin';
        const env = gitEnv(
          turn.env({ PATH: options.pathBefore ? `${options.pathBefore}:${base}` : base }) as Record<string, string>,
        );
        const seed = [
          'set -e',
          `cd '${card}'`,
          'git init -q --bare origin.git',
          'git init -q seed && cd seed && echo hi > f && git add f',
          'git -c user.name=t -c user.email=t@example.com commit -q -m seed && git push -q ../origin.git HEAD:main',
          'cd .. && mv seed ../seed-done && git -C origin.git symbolic-ref HEAD refs/heads/main',
        ];
        const ran = await run('/bin/sh', ['-c', [...seed, ...script].join('\n')], env, '');
        return { ...ran, card: fs.realpathSync(card) };
      }
      /** The git folder the clone's `.git` names — relative to the clone (review round 3, Y5). */
      const gitdirOf = (dir: string) =>
        path.resolve(
          dir,
          fs
            .readFileSync(path.join(dir, '.git'), 'utf8')
            .replace(/^gitdir: /, '')
            .trim(),
        );

      it('a plain clone: the git folder is `<clone>/.git-dir-<random>`, the clone’s status is clean; commit and `push -u` work', async () => {
        const ran = await inCard([
          'git clone -q origin.git m1',
          'cd m1',
          'git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m m1',
          'git push -q -u origin HEAD:refs/heads/m1',
          'echo "upstream=$(git rev-parse --abbrev-ref @{upstream})"',
          'echo "status=[$(git status --porcelain)]"',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        const gitdir = gitdirOf(path.join(ran.card, 'm1'));
        expect(path.dirname(gitdir)).toBe(path.join(ran.card, 'm1'));
        expect(path.basename(gitdir)).toMatch(/^\.git-dir-[0-9a-f]+$/);
        expect(fs.existsSync(path.join(gitdir, 'hooks'))).toBe(false);
        expect(ran.stdout).toContain('upstream=origin/m1');
        expect(ran.stdout).toContain('status=[]');
      }, 30_000);

      it('M1 — `git clone <url> .` into an empty folder works (the wrapper makes nothing there before git looks), and again after a failed clone', async () => {
        const ran = await inCard([
          'mkdir here && cd here',
          'if git clone -q ../missing.git . 2>/dev/null; then echo first=ok; else echo first=failed; fi',
          'echo "left=[$(ls -A)]"',
          'git clone -q ../origin.git .',
          'echo "status=[$(git status --porcelain)]"',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        expect(ran.stdout).toContain('first=failed');
        expect(ran.stdout).toContain('left=[]');
        expect(ran.stdout).toContain('status=[]');
        expect(fs.readFileSync(path.join(ran.card, 'here', 'f'), 'utf8')).toBe('hi\n');
        expect(path.dirname(gitdirOf(path.join(ran.card, 'here')))).toBe(path.join(ran.card, 'here'));
      }, 30_000);

      it('M2 — `git -C <dir> clone` and `git -c k=v clone` are wrapped too, the git folder inside the clone where git puts it', async () => {
        const ran = await inCard([
          'mkdir sub',
          'git -C sub clone -q ../origin.git viaC',
          'git -c core.autocrlf=false clone -q origin.git viac',
          'git -C sub -c core.autocrlf=false clone -q --origin up -b main ../origin.git both',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        for (const dir of [path.join('sub', 'viaC'), 'viac', path.join('sub', 'both')]) {
          const clone = path.join(ran.card, dir);
          expect(fs.statSync(path.join(clone, '.git')).isFile(), dir).toBe(true);
          expect(path.dirname(gitdirOf(clone)), dir).toBe(clone);
        }
      }, 30_000);

      it('M3 — a clone inside a repository adds nothing of its git folder to the parent: the parent sees the child folder only', async () => {
        const ran = await inCard([
          'git clone -q origin.git parent',
          'cd parent',
          'git clone -q ../origin.git child',
          'echo "parent=[$(git status --porcelain)]"',
          'echo "child=[$(git -C child status --porcelain)]"',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        // As for any nested clone: one untracked entry, the child folder — its git folder never shows on its own.
        expect(ran.stdout).toContain('parent=[?? child/]');
        expect(ran.stdout).toContain('child=[]');
      }, 30_000);

      it('X1 — the git folder is a repository of its own to the clone: `clean -fdx`, `clean -fdX` and `stash --all` keep it, `add -f .` stages none of its files', async () => {
        const ran = await inCard([
          'git clone -q origin.git m1',
          'cd m1',
          'state() { echo "$1: status=[$(git status --porcelain)] log=$(git log --format=%s -1)"; }',
          'echo junk > junk',
          'git clean -q -fdx',
          'state fdx',
          'git clean -q -fdX',
          'state fdX',
          'echo kept > untracked',
          // git says it leaves the nested repository alone (`Ignoring path .git-dir-…/`).
          'echo "stash-says=[$(git stash push -q --all 2>&1)]"',
          'state stash',
          'git stash pop -q',
          'git add -f . 2>/dev/null',
          'echo "staged=[$(git diff --cached --name-only | tr "\\n" " ")]"',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        for (const step of ['fdx', 'fdX', 'stash']) expect(ran.stdout).toContain(`${step}: status=[] log=seed`);
        expect(ran.stdout).toMatch(/stash-says=\[(Ignoring path \.git-dir-[0-9a-f]+\/)?\]/);
        const staged = /staged=\[(.*)\]/.exec(ran.stdout)?.[1]?.trim().split(' ') ?? [];
        expect(staged).toContain('untracked');
        // At most the git folder itself, as a nested repository's one entry — never a file inside it.
        expect(staged.filter((name) => /^\.git-dir-[0-9a-f]+\//.test(name))).toEqual([]);
        const gitdir = gitdirOf(path.join(ran.card, 'm1'));
        expect(fs.readFileSync(path.join(gitdir, '.git'), 'utf8')).toBe('gitdir: .\n');
      }, 30_000);

      it('X1 — a clone whose checkout failed (git keeps it): its git folder is excluded and a repository of its own too', async () => {
        const ran = await inCard([
          // A repository whose checkout fails: every file needs a smudge filter that fails.
          'git init -q --bare boom.git',
          'git init -q seed2 && cd seed2 && echo "* filter=boom" > .gitattributes && echo hi > f && git add .',
          'git -c user.name=t -c user.email=t@example.com commit -q -m seed && git push -q ../boom.git HEAD:main',
          'cd .. && mv seed2 ../seed2-done && git -C boom.git symbolic-ref HEAD refs/heads/main',
          'if git -c filter.boom.smudge=false -c filter.boom.required=true clone -q boom.git fc 2>/dev/null; then',
          '  echo clone=ok',
          'else',
          '  echo clone=failed',
          'fi',
          'cd fc',
          'echo "untracked=[$(git status --porcelain --untracked-files=all --ignored=no | grep "^??" || true)]"',
          'git clean -q -fdx',
          'echo "log=$(git log --format=%s -1)"',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        expect(ran.stdout).toContain('clone=failed');
        expect(ran.stdout).toContain('untracked=[]');
        expect(ran.stdout).toContain('log=seed');
        const gitdir = gitdirOf(path.join(ran.card, 'fc'));
        expect(fs.readFileSync(path.join(gitdir, 'info', 'exclude'), 'utf8')).toContain(`/${path.basename(gitdir)}/`);
        expect(fs.readFileSync(path.join(gitdir, '.git'), 'utf8')).toBe('gitdir: .\n');
      }, 30_000);

      /**
       * Review round 3 of #1648 (Y1) — the git that runs after the wrapper's own (the "real" one, first on PATH after
       * the wrapper's folder) breaks what the wrapper writes next into the git folder, as a full disk would: `marker`
       * leaves the git folder unwritable (its `.git` cannot be made), `exclude` leaves `info/exclude` unwritable.
       */
      /** A "real" git first on PATH after the wrapper's folder: git itself, then `then` on the git folder (`$d`). */
      function gitThen(name: string, then: string): string {
        const shim = path.join(root, `shim-${name}`);
        fs.mkdirSync(shim, { recursive: true });
        const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        fs.writeFileSync(
          path.join(shim, 'git'),
          `#!/bin/sh\n'${realGit}' "$@"\ncode=$?\nfor a in "$@"; do\n  case $a in --separate-git-dir=*) d=\${a#--separate-git-dir=}; [ -d "$d" ] && { ${then}; } ;; esac\ndone\nexit $code\n`,
          { mode: 0o755 },
        );
        return shim;
      }

      function breakingGit(mode: 'marker' | 'exclude'): string {
        return gitThen(
          mode,
          mode === 'marker'
            ? 'mkdir -p "$d/info" && chmod a-w "$d"'
            : 'mkdir -p "$d/info" && : > "$d/info/exclude" && chmod a-w "$d/info/exclude"',
        );
      }

      it.each([
        ['marker', 'its `.git` cannot be written'],
        ['exclude', 'its `info/exclude` cannot be written'],
      ] as const)('Y1 — a git folder the wrapper cannot mark (%s: %s) fails the clone, with a line that says why', async (mode) => {
        const ran = await inCard(
          [
            'if git clone -q origin.git broken; then echo clone=ok; else echo "clone=failed:$?"; fi',
            'chmod -R u+w broken 2>/dev/null || true',
          ],
          { pathBefore: breakingGit(mode) },
        );
        expect(ran.code).toBe(0);
        expect(ran.stdout).toMatch(/clone=failed:[1-9]/);
        expect(ran.stderr).toContain("soma-agent: the clone's git folder");
        expect(ran.stderr).toContain('git clean -fdx');
      }, 30_000);

      it('Y1 — the same clone with nothing broken passes: the marker is checked, not only written', async () => {
        const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const ran = await inCard(['git clone -q origin.git fine', 'echo clone=ok'], {
          pathBefore: path.dirname(realGit),
        });
        expect(ran.stderr).toBe('');
        expect(ran.stdout).toContain('clone=ok');
      }, 30_000);

      it('Y5 — the clone’s `.git` names its git folder relative to the clone: renamed, and copied, each clone works on its own', async () => {
        const ran = await inCard([
          'git clone -q origin.git orig',
          'echo "dotgit=$(cat orig/.git)"',
          'cp -R orig copy && mv orig moved',
          'for c in moved copy; do',
          '  (cd "$c" && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m "in-$c" &&',
          '    echo "$c=$(git log --format=%s -1) status=[$(git status --porcelain)]")',
          'done',
          'echo "after: moved=$(git -C moved log --format=%s -1) copy=$(git -C copy log --format=%s -1)"',
          'echo "gitdirs: $(git -C moved rev-parse --absolute-git-dir) $(git -C copy rev-parse --absolute-git-dir)"',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        expect(ran.stdout).toMatch(/^dotgit=gitdir: \.git-dir-[0-9a-f]+$/m);
        expect(ran.stdout).toContain('moved=in-moved status=[]');
        expect(ran.stdout).toContain('copy=in-copy status=[]');
        // The copy's commit went to its own git folder: the renamed original does not see it, nor the other way round.
        expect(ran.stdout).toContain('after: moved=in-moved copy=in-copy');
        const [moved, copy] = /gitdirs: (\S+) (\S+)/.exec(ran.stdout)?.slice(1) ?? [];
        expect(path.dirname(moved ?? '')).toBe(path.join(ran.card, 'moved'));
        expect(path.dirname(copy ?? '')).toBe(path.join(ran.card, 'copy'));
      }, 30_000);

      it('Y5 — a git folder git gave an absolute work tree (`core.worktree`) keeps it relative: the renamed clone still works', async () => {
        const ran = await inCard(
          [
            'git clone -q origin.git wt',
            'echo "worktree=[$(git config --file wt/.git-dir-*/config --get core.worktree || true)]"',
            'mv wt wt2 && cd wt2',
            'echo "top=$(git rev-parse --show-toplevel) status=[$(git status --porcelain)]"',
          ],
          // A git that writes the clone's absolute path as its git folder's work tree.
          { pathBefore: gitThen('worktree', 'git config --file "$d/config" core.worktree "$(dirname "$d")"') },
        );
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        expect(ran.stdout).toContain('worktree=[..]');
        expect(ran.stdout).toContain(`top=${path.join(ran.card, 'wt2')} status=[]`);
      }, 30_000);

      it.each([
        // The clone's own folder unwritable after git: the relative `.git` cannot be written in its place.
        ['pointer', 'chmod a-w "$(dirname "$d")"', "the clone's .git could not be rewritten"],
        // git gave the git folder an absolute work tree, and its config is locked: it cannot be made relative.
        [
          'worktree',
          'git config --file "$d/config" core.worktree "$(dirname "$d")" && : > "$d/config.lock"',
          'core.worktree could not be made relative',
        ],
      ] as const)(
        'Y5 (review round 4) — a rewrite the wrapper needs that fails (%s) fails the clone, with a line that says why',
        async (_mode, then, line) => {
          const ran = await inCard(
            [
              'if git clone -q origin.git rw; then echo clone=ok; else echo "clone=failed:$?"; fi',
              'chmod -R u+w rw 2>/dev/null || true',
            ],
            { pathBefore: gitThen(`y5-${_mode}`, then) },
          );
          expect(ran.code).toBe(0);
          expect(ran.stdout).toMatch(/clone=failed:[1-9]/);
          expect(ran.stderr).toContain(line);
        },
        30_000,
      );

      it('X4 — an omitted directory gets git’s own name, also one that starts with `-` (given after `--`)', async () => {
        const ran = await inCard([
          'git clone -q --bare origin.git ./-demo.git',
          'git clone -q origin.git',
          'git clone -q ./-demo.git',
          'mkdir sub && git -C sub clone -q -- ../-demo.git',
          'echo "names=[$(ls -A | tr "\\n" " ")] sub=[$(ls -A sub | tr "\\n" " ")]"',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        for (const dir of ['origin', '-demo', path.join('sub', '-demo')]) {
          const clone = path.join(ran.card, dir);
          expect(fs.readFileSync(path.join(clone, 'f'), 'utf8'), dir).toBe('hi\n');
          expect(path.dirname(gitdirOf(clone)), dir).toBe(clone);
        }
        // Nothing else: no folder named after an option, no stray git folder beside the clones.
        expect(ran.stdout).toContain('names=[-demo -demo.git origin origin.git sub ]');
        expect(ran.stdout).toContain('sub=[-demo ]');
      }, 30_000);

      it('a bare or mirror clone, its own `--separate-git-dir`, and other commands are git’s own', async () => {
        const ran = await inCard([
          'git clone -q --bare origin.git kept-bare.git',
          'git clone -q --mirror origin.git kept-mirror.git',
          'git clone -q --separate-git-dir="$PWD/own-gitdir" origin.git own',
          'git --git-dir=origin.git rev-parse --is-bare-repository',
        ]);
        expect(ran.stderr).toBe('');
        expect(ran.code).toBe(0);
        expect(fs.existsSync(path.join(ran.card, 'kept-bare.git', 'config'))).toBe(true);
        expect(fs.existsSync(path.join(ran.card, 'kept-mirror.git', 'config'))).toBe(true);
        expect(gitdirOf(path.join(ran.card, 'own'))).toBe(path.join(ran.card, 'own-gitdir'));
        expect(ran.stdout.trim()).toBe('true');
      }, 30_000);
    });

    it('gh gets the same helper token in its environment only', async () => {
      fs.mkdirSync(path.join(root, 'home'));
      const fakeBin = path.join(root, 'fake-bin');
      fs.mkdirSync(fakeBin);
      fs.writeFileSync(path.join(fakeBin, 'gh'), '#!/bin/sh\nprintf "token=%s args=%s\\n" "$GH_TOKEN" "$*"\n', {
        mode: 0o755,
      });
      const { turn } = fakeTurn(TOKEN, answerGit);
      const env = gitEnv(turn.env({ PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}` }));
      const ran = await run('gh', ['pr', 'list'], env, '');
      expect(ran.stderr).toBe('');
      expect(ran.stdout).toBe(`token=${GIT_TOKEN} args=pr list\n`);
      expect(filesContaining(path.join(root, 'run'), GIT_TOKEN)).toEqual([]);
    }, 30_000);

    // #1531 (review of a229ec29): the node's own LLM — a provider selector (Bedrock, Vertex, Foundry …), its own
    // Anthropic credentials and settings — must not reach a token-bearing turn, or its calls go around the proxy.
    it('takes the node’s own LLM provider and credentials out of a token-bearing turn’s env', () => {
      const { turn } = fakeTurn();
      const base = {
        PATH: '/usr/bin:/bin',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_USE_VERTEX: '1',
        CLAUDE_CODE_USE_FOUNDRY: '1',
        ANTHROPIC_AUTH_TOKEN: 'node-own-auth',
        ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.example',
        CLAUDE_CODE_OAUTH_TOKEN: 'node-own-oauth',
        CLAUDE_CODE_USE_NATIVE_FILE_SEARCH: '1',
      };
      const env = turn.env(base);
      for (const key of [
        'CLAUDE_CODE_USE_BEDROCK',
        'CLAUDE_CODE_USE_VERTEX',
        'CLAUDE_CODE_USE_FOUNDRY',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BEDROCK_BASE_URL',
        'CLAUDE_CODE_OAUTH_TOKEN',
      ]) {
        expect(key in env, key).toBe(true);
        expect(env[key], key).toBeUndefined();
      }
      // Not an LLM provider: left as the node set it.
      expect('CLAUDE_CODE_USE_NATIVE_FILE_SEARCH' in env).toBe(false);
      expect(env.ANTHROPIC_BASE_URL).toBe(proxy.url);
      expect(env.ANTHROPIC_API_KEY).toBe(TOKEN);
    });

    it('the CLI’s env points the LLM at the proxy with the turn token and git at the helper', () => {
      const { turn } = fakeTurn();
      const env = turn.env({ PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'node-own', ANTHROPIC_BASE_URL: 'http://x' });
      expect(env.ANTHROPIC_BASE_URL).toBe(proxy.url);
      expect(env.ANTHROPIC_API_KEY).toBe(TOKEN);
      expect(env.PATH?.split(':')[0]).toBe(path.join(runDir, 'proxy-bin'));
      const count = Number(env.GIT_CONFIG_COUNT);
      const config = Array.from({ length: count }, (_, i) => [
        env[`GIT_CONFIG_KEY_${i}`],
        env[`GIT_CONFIG_VALUE_${i}`],
      ]);
      // The helpers git knew are reset first, then ours; the path goes to it so it can name the repository.
      expect(config[0]).toEqual(['credential.helper', '']);
      expect(config.some(([k, v]) => k === 'credential.helper' && v.includes('proxy-bin/git-credential-soma'))).toBe(
        true,
      );
      expect(config).toContainEqual(['credential.useHttpPath', 'true']);
    });
  });
});

describe('a request the proxy cannot make sense of ends that request, never the agent (review round 3, P1)', () => {
  const HOST = fileURLToPath(new URL('../__fixtures__/turn-proxy-host.ts', import.meta.url));
  const QUIET = 'swtt_quiet_turn_token_0123456789abcdef';
  const ANSWERING = 'swtt_answering_turn_token_0123456789abcdef';
  const THROWING = 'swtt_throwing_turn_token_0123456789abcdef';
  const LATE = 'swtt_late_throwing_turn_token_0123456789abcdef';
  const MALFORMED = 'swtt_malformed_answers_turn_token_0123456789abcdef';

  /** POST `pathAndQuery` (sent as written — no client-side encoding) with `token`; the status, or the error's code. */
  function post(url: string, pathAndQuery: string, token: string | undefined, body = '{}'): Promise<number | string> {
    return new Promise((resolve) => {
      const target = new URL(url);
      const req = http.request(
        {
          host: target.hostname,
          port: target.port,
          method: 'POST',
          path: pathAndQuery,
          headers: { 'content-type': 'application/json', ...(token ? { 'x-api-key': token } : {}) },
          timeout: 10_000,
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
      req.end(body);
    });
  }

  it('malformed percent-encoding on every route is a 400, a throwing connection a 5xx — and the process keeps serving other turns', async () => {
    const host = spawn(process.execPath, ['--import', 'tsx', HOST, runDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let exited: number | null | undefined;
    host.on('exit', (code) => {
      exited = code;
    });
    try {
      let out = '';
      host.stdout.on('data', (chunk) => {
        out += chunk;
      });
      const url = await new Promise<string>((resolve, reject) => {
        const poll = setInterval(() => {
          if (out.includes('\n')) {
            clearInterval(poll);
            resolve(out.split('\n')[0]);
          }
        }, 5);
        host.on('exit', (code) => {
          clearInterval(poll);
          reject(new Error(`the proxy host exited (${code})`));
        });
      });
      // Without a live turn's token the relay route says so first; with one, a bad escape is the client's error.
      expect(await post(url, '/mcp-relay/%', undefined)).toBe(401);
      for (const route of ['/mcp-relay/%', '/mcp-relay/%E0%A4%A', '/git-credential?%', '/v1/messages?beta=%']) {
        expect(await post(url, route, QUIET), route).toBe(400);
      }
      // A connection that throws on send — on the first frame, or after it: that request fails, on every route.
      for (const [token, route] of [
        [THROWING, '/v1/messages'],
        [THROWING, '/mcp-relay/relay_abcdefgh1234'],
        [THROWING, '/git-credential'],
        [LATE, '/v1/messages'],
      ] as const) {
        const status = await post(url, route, token, '{"jsonrpc":"2.0","id":1,"method":"ping"}');
        expect(typeof status === 'number' && status >= 500 && status < 600, `${token} ${route}: ${status}`).toBe(true);
      }
      // … and with no body at all, so the request's end is what sends next.
      const bodiless = await post(url, '/v1/messages', LATE, '');
      expect(typeof bodiless === 'number' && bodiless >= 500 && bodiless < 600, `bodiless: ${bodiless}`).toBe(true);
      // An answer the proxy cannot use: that request ends (a 5xx, or its connection), not the process.
      for (const route of ['/mcp-relay/relay_abcdefgh1234', '/git-credential']) {
        const status = await post(url, route, MALFORMED, '{"jsonrpc":"2.0","id":1,"method":"ping"}');
        expect(status === 500 || status === 'ECONNRESET', `${route}: ${status}`).toBe(true);
      }
      // The asynchronous answers to the main side's file-read calls met a throwing send — a result and a refusal:
      // they end there, not in an unhandled rejection that ends the process.
      for (let i = 0; i < 2000 && !(out.includes('send result') && out.includes('send fail')); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(out).toContain('send result');
      expect(out).toContain('send fail');
      await new Promise((r) => setTimeout(r, 300));
      // The process is alive and another turn is served.
      expect(exited).toBeUndefined();
      expect(
        await post(url, '/mcp-relay/relay_abcdefgh1234', ANSWERING, '{"jsonrpc":"2.0","id":7,"method":"ping"}'),
      ).toBe(200);
      expect(exited).toBeUndefined();
    } finally {
      host.kill('SIGKILL');
    }
  }, 60_000);
});
