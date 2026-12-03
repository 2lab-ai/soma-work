/**
 * The base env of every CLI a node runs (#1528, .prd/42 §5): the agent's own minimal env (an allowlist — what a
 * process needs to find tools, a home and a locale), then the node's settings, then the LLM slot RN-4a fills. Nothing
 * else of the agent's env reaches the CLI. The session keys the main side sends are merged on top by the executor of
 * `@soma/remote-node`, which drops the forbidden ones again.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_ENV_ALLOWLIST,
  NodeConfigError,
  nodeCliEnv,
  pathWithin,
  readNodeConfig,
  runnablePath,
} from '../node-env';
import { agentPaths } from '../paths';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-env-'));
  dirs.push(dir);
  return dir;
}

describe('node CLI env', () => {
  const agentEnv = {
    PATH: '/opt/homebrew/bin:/usr/bin:/bin',
    HOME: '/Users/someone',
    USER: 'someone',
    LOGNAME: 'someone',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TMPDIR: '/var/folders/x/T/',
    AWS_SECRET_ACCESS_KEY: 'agent-aws-secret',
    GITHUB_TOKEN: 'agent-github-token',
    ANTHROPIC_API_KEY: 'agent-own-anthropic-key',
    CLAUDE_CODE_OAUTH_TOKEN: 'agent-oauth',
    SOMA_AGENT_HOME: '/Users/someone/.soma-agent',
    NODE_OPTIONS: '--require /tmp/evil.js',
    RANDOM_SETTING: 'x',
  };

  it('keeps only the allowlisted keys of the agent env', () => {
    const env = nodeCliEnv(agentEnv, {});
    expect(env).toEqual({
      PATH: agentEnv.PATH,
      HOME: agentEnv.HOME,
      USER: agentEnv.USER,
      LOGNAME: agentEnv.LOGNAME,
      SHELL: agentEnv.SHELL,
      LANG: agentEnv.LANG,
      LC_ALL: agentEnv.LC_ALL,
      TMPDIR: agentEnv.TMPDIR,
    });
    for (const key of Object.keys(env)) expect(AGENT_ENV_ALLOWLIST).toContain(key);
  });

  it('adds the node settings, then the LLM slot (endpoint and key) over them', () => {
    const env = nodeCliEnv(agentEnv, {
      cliEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_BASE_URL: 'http://overridden' },
      llm: { baseUrl: 'http://127.0.0.1:9999', apiKey: 'sk-node-mock' },
    });
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:9999');
    expect(env.ANTHROPIC_API_KEY).toBe('sk-node-mock');
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('reads the node settings from config.json, and an absent file as none', () => {
    const paths = agentPaths(tmp());
    expect(readNodeConfig(paths)).toEqual({});
    fs.mkdirSync(paths.home, { recursive: true });
    fs.writeFileSync(
      paths.config,
      JSON.stringify({ cliEnv: { A: '1' }, llm: { baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }, registry: 'http://r' }),
    );
    expect(readNodeConfig(paths)).toEqual({
      cliEnv: { A: '1' },
      llm: { baseUrl: 'http://127.0.0.1:1', apiKey: 'k' },
      registry: 'http://r',
    });
  });

  it('refuses a config.json it cannot read rather than running with none', () => {
    const paths = agentPaths(tmp());
    fs.mkdirSync(paths.home, { recursive: true });
    fs.writeFileSync(paths.config, '{ not json');
    expect(() => readNodeConfig(paths)).toThrow(/config/);
    fs.writeFileSync(paths.config, JSON.stringify({ cliEnv: { A: 1 } }));
    expect(() => readNodeConfig(paths)).toThrow(/cliEnv/);
  });
});

/**
 * Bot review of #1564 at 718a1319 (P1): the node's CLI runs programs by name outside the sandbox (its own git, its hooks'
 * and MCP servers' programs) — so its PATH holds no folder a turn can write: not a relative or empty entry (the card's
 * folder), not one inside the work root or the temp folders an owner's sandbox-off turn writes, nor one holding them
 * (as written or as it really is).
 */
describe('runnablePath — the CLI PATH holds no folder a turn writes', () => {
  // Every folder of the fixture in its own tree: the stand-in temp root is one of them, so where the OS keeps its temp
  // folder (`/tmp` on Linux) changes nothing (bot review at 328de021).
  it('drops relative and empty entries, and folders inside or above a writable root (both spellings)', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-path-')));
    const work = path.join(root, 'home', 'soma-work');
    const temp = path.join(root, 'temp');
    fs.mkdirSync(path.join(work, 'tools', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'home', 'bin'), { recursive: true });
    fs.mkdirSync(temp);
    fs.symlinkSync(path.join(work, 'tools', 'bin'), path.join(root, 'home', 'linked-bin'));
    // Standing where a relative entry lands nowhere writable: it is dropped for being relative, not for where it lands.
    const cwd = process.cwd();
    process.chdir('/usr');
    try {
      const entries = [
        '.',
        '',
        'bin',
        path.join(work, 'tools', 'bin'),
        path.join(root, 'home', 'linked-bin'),
        path.join(root, 'home'),
        '/',
        path.join(temp, 'x', 'bin'),
        path.join(root, 'home', 'bin'),
        '/usr/bin',
      ];
      expect(runnablePath(entries.join(':'), [work, temp])).toBe(
        [path.join(root, 'home', 'bin'), '/usr/bin'].join(':'),
      );
      expect(runnablePath(undefined, [work])).toBeUndefined();
    } finally {
      process.chdir(cwd);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Review round 3 of #1564: an owner's sandbox-off turn writes the whole work root, so a PATH program that is a link
  // into it (or into the temp folder) is one a turn could replace: its folder leaves the CLI's PATH.
  it('drops a PATH folder holding a program linked into a writable root', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-link-')));
    const work = path.join(root, 'soma-work');
    const linked = path.join(root, 'linked-bin');
    const plain = path.join(root, 'plain-bin');
    for (const folder of [work, linked, plain]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(work, 'git'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync(path.join(work, 'git'), path.join(linked, 'git'));
    fs.writeFileSync(path.join(plain, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync('/usr/bin/true', path.join(plain, 'true-link'));
    // Bot review at f3af6e14 (P1): a link whose target is not there yet — a turn could make it there.
    const dangling = path.join(root, 'dangling-bin');
    fs.mkdirSync(dangling);
    fs.symlinkSync(path.join(work, 'tools', 'not-yet', 'git'), path.join(dangling, 'git'));
    // … and one through a dangling link of a folder.
    const chained = path.join(root, 'chained-bin');
    fs.mkdirSync(chained);
    fs.symlinkSync(path.join(root, 'later-link', 'git'), path.join(chained, 'git'));
    fs.symlinkSync(path.join(work, 'later'), path.join(root, 'later-link'));
    // Bot review at 1c1eb4b4 (P1): a link chain through the work root to a safe place (a turn could replace the link in
    // the middle), and a link that never resolves (a cycle in the work root).
    const through = path.join(root, 'through-bin');
    fs.mkdirSync(through);
    fs.symlinkSync('/usr/bin/true', path.join(work, 'git-link'));
    fs.symlinkSync(path.join(work, 'git-link'), path.join(through, 'git'));
    const cyclic = path.join(root, 'cyclic-bin');
    fs.mkdirSync(cyclic);
    fs.symlinkSync(path.join(work, 'loop'), path.join(work, 'loop'));
    fs.symlinkSync(path.join(work, 'loop'), path.join(cyclic, 'git'));
    try {
      expect(runnablePath([linked, plain, dangling, chained, through, cyclic, '/usr/bin'].join(':'), [work])).toBe(
        [plain, '/usr/bin'].join(':'),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Required bot review of #1564 at 06d81e7d (P1): a hard link is another name for the same program — one inside a
  // writable root lets a turn rewrite the PATH program through it, though the program's own folder is elsewhere.
  it('drops a PATH folder holding a program that has a hard link inside a writable root', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-hardlink-')));
    const work = path.join(root, 'soma-work');
    const bin = path.join(root, 'bin');
    const plain = path.join(root, 'plain-bin');
    for (const folder of [work, bin, plain]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\n', { mode: 0o755 });
    fs.linkSync(path.join(bin, 'git'), path.join(work, 'git-alias'));
    fs.writeFileSync(path.join(plain, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    try {
      expect(runnablePath([bin, plain, '/usr/bin'].join(':'), [work])).toBe([plain, '/usr/bin'].join(':'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Required bot review of #1564 at 06d81e7d (P1): macOS file systems match names regardless of Unicode normalization —
  // `café` written precomposed and decomposed is one folder, so it is one folder for the writable-root test too.
  it.runIf(process.platform === 'darwin')(
    'on macOS a path is within a root whatever the Unicode normalization of either',
    () => {
      expect(pathWithin('/Users/x/caf\u0065\u0301/bin', '/Users/x/caf\u00e9')).toBe(true);
      expect(pathWithin('/Users/x/caf\u00e9/bin', '/Users/x/caf\u0065\u0301')).toBe(true);
      expect(pathWithin('/Users/x/cafe/bin', '/Users/x/caf\u00e9')).toBe(false);
    },
  );

  // Bot review at 38427036 (P1): the whole class of links on a PATH entry's way — the CLI gets each folder as the file
  // system resolves it now, so no link a turn could make or swap later stays on its PATH: one resolving into the work
  // root goes, one resolving elsewhere is handed over resolved, one that does not resolve goes.
  it('hands the CLI each PATH folder resolved: an intermediate folder link into the work root goes, one elsewhere is resolved', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-resolved-')));
    const work = path.join(root, 'soma-work');
    fs.mkdirSync(path.join(work, 'tools', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'safe', 'bin'), { recursive: true });
    fs.symlinkSync(path.join(work, 'tools'), path.join(root, 'via-work'));
    fs.symlinkSync(path.join(root, 'safe'), path.join(root, 'via-safe'));
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'via-nowhere'));
    try {
      const entries = [
        path.join(root, 'via-work', 'bin'),
        path.join(root, 'via-safe', 'bin'),
        path.join(root, 'via-nowhere', 'bin'),
        '/usr/bin',
      ];
      expect(runnablePath(entries.join(':'), [work])).toBe([path.join(root, 'safe', 'bin'), '/usr/bin'].join(':'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Bot review at 007934b6 (P1): a program link whose target climbs through a folder of the work root (`work/p/../..`) —
  // a turn could swap that folder for a link — takes its folder off the PATH, though where it lands now is safe.
  it('drops a PATH folder holding a program link that passes through the work root on its way', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-through-')));
    const work = path.join(root, 'home', 'work');
    fs.mkdirSync(path.join(work, 'p'), { recursive: true });
    fs.mkdirSync(path.join(root, 'home', 'tools'), { recursive: true });
    fs.writeFileSync(path.join(root, 'home', 'tools', 'git'), '#!/bin/sh\n', { mode: 0o755 });
    const bin = path.join(root, 'home', 'bin');
    fs.mkdirSync(bin);
    // Written as is (not normalised): the link itself climbs through `work/p`.
    fs.symlinkSync(`${work}/p/../../tools/git`, path.join(bin, 'git'));
    try {
      expect(runnablePath([bin, '/usr/bin'].join(':'), [work])).toBe('/usr/bin');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Bot review at 0c20ced4 (P1): macOS names are case-blind — a link spelled `SOMA-WORK` is the work root.
  it.skipIf(process.platform !== 'darwin')(
    'a program link into the work root spelled in another case is the work root',
    () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-case-')));
      const work = path.join(root, 'soma-work');
      fs.mkdirSync(work);
      fs.writeFileSync(path.join(work, 'git'), '#!/bin/sh\n', { mode: 0o755 });
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin);
      fs.symlinkSync(path.join(root, 'SOMA-WORK', 'git'), path.join(bin, 'git'));
      try {
        expect(runnablePath([bin, '/usr/bin'].join(':'), [work])).toBe('/usr/bin');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // Review round 4 of #1564 (astra P1): a folder whose programs could not all be looked at was kept as if none of them
  // led anywhere a turn writes — yet the CLI runs a program it knows by name from a folder it cannot list. A check that
  // fails at any step (the listing, an entry's lstat, a link's readlink) takes the folder off the PATH.
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  it.skipIf(asRoot)('drops a PATH folder whose entries cannot be listed (searchable, not readable)', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-unlisted-')));
    const work = path.join(root, 'soma-work');
    fs.mkdirSync(work);
    const hidden = path.join(root, 'hidden-bin');
    fs.mkdirSync(hidden);
    // A program the CLI could still run by name from here, a link into the work root nobody could see.
    fs.symlinkSync(path.join(work, 'git'), path.join(hidden, 'git'));
    fs.chmodSync(hidden, 0o311);
    try {
      expect(() => fs.readdirSync(hidden)).toThrow();
      expect(runnablePath([hidden, '/usr/bin'].join(':'), [work])).toBe('/usr/bin');
    } finally {
      fs.chmodSync(hidden, 0o755);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(asRoot)('drops a PATH folder whose entries cannot be looked at (listed, an entry’s lstat fails)', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-unstatted-')));
    const work = path.join(root, 'soma-work');
    fs.mkdirSync(work);
    const listed = path.join(root, 'listed-bin');
    fs.mkdirSync(listed);
    fs.symlinkSync(path.join(work, 'git'), path.join(listed, 'git'));
    // Readable, not searchable: the names are listed, each entry's lstat fails (EACCES).
    fs.chmodSync(listed, 0o644);
    try {
      expect(fs.readdirSync(listed)).toEqual(['git']);
      expect(() => fs.lstatSync(path.join(listed, 'git'))).toThrow();
      expect(runnablePath([listed, '/usr/bin'].join(':'), [work])).toBe('/usr/bin');
    } finally {
      fs.chmodSync(listed, 0o755);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Bot review of #1564 at 112fd9b1 (P1): the system folders the PATH falls back to are judged by the same rule — one
  // holding a program linked into the work root is not handed back; none safe, no PATH at all (the agent does not start).
  it('the fallback system folders are judged too: an unsafe one is left out, none safe refuses', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-fallback-')));
    const work = path.join(root, 'soma-work');
    fs.mkdirSync(work);
    const linked = path.join(root, 'sys-linked');
    const plain = path.join(root, 'sys-plain');
    fs.mkdirSync(linked);
    fs.mkdirSync(plain);
    fs.symlinkSync(path.join(work, 'git'), path.join(linked, 'git'));
    try {
      expect(runnablePath(`${work}/bin`, [work], [linked, plain].join(':'))).toBe(plain);
      expect(() => runnablePath(`${work}/bin`, [work], linked)).toThrow(NodeConfigError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Astra after review round 5 of #1564 (P1): a resolution cannot be followed past a name that is not there — with the
  // work root not made yet at the agent's start, `<work>/x/../../bin/tool` was taken for `<home>/bin/tool`, and the
  // PATH (fixed then) kept a program that later resolves through the work root. Not followed to its end: dropped.
  it('work root missing at agent start: a PATH program whose resolution cannot be followed to its end leaves the PATH', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runnable-missing-')));
    const home = path.join(root, 'home');
    const work = path.join(home, 'soma-work');
    fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, 'bin', 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    const bin = path.join(root, 'path-bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(`${work}/x/../../bin/tool`, path.join(bin, 'tool'));
    try {
      expect(fs.existsSync(work)).toBe(false);
      expect(runnablePath([bin, '/usr/bin'].join(':'), [work])).toBe('/usr/bin');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Bot review at 328de021 (P1): nothing left is no empty PATH — that would search the folder the CLI stands in (the
  // card's): the system folders instead — those that pass the same rule (bot review at 112fd9b1; on macOS `/usr/sbin`
  // holds a link through a folder nobody may look into, so it goes).
  it('a PATH of nothing but writable folders becomes the system PATH, never an empty one', () => {
    for (const given of ['/tmp/node-tools:.:', '']) {
      const fallback = runnablePath(given, ['/tmp']) ?? '';
      expect(fallback.split(':').slice(0, 2)).toEqual(['/usr/bin', '/bin']);
      for (const entry of fallback.split(':')) expect(['/usr/bin', '/bin', '/usr/sbin', '/sbin']).toContain(entry);
    }
  });
});
