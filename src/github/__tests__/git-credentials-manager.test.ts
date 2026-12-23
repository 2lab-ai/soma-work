/**
 * How git gets the bot's GitHub token: from a credential helper that reads one 0600 file, never from an address or a
 * configuration value. A `url.<address with the token>.insteadOf` rewrite made every `git remote -v` print the token.
 *
 * Real git in a scratch HOME (`gitEnv`): this machine's own git configuration and logins are never read or written.
 *
 *   H1  a fresh host: git asks the helper for github.com and gets the token; no configuration value holds it
 *   H2  a fetch from https://github.com (a local TLS server behind a local proxy) logs in with the file's token
 *   H3  migration: the old rewrite and the token as username go, the person's own values stay
 *   H4  a refresh changes the token file only, atomically; git that runs across it cannot bring the old token back,
 *       and a rejected login does not lose the entry
 *   H5  a step that fails leaves a git that still logs in the way it did, and does not hold up gh's token
 *   H6  no other helper answers for github.com, or is handed the token; other hosts keep theirs
 *   H7  a shell that cannot read the token file (the sandbox of a deployment older than it) gets the token of its own
 *       GH_CONFIG_DIR — the bot's, never a person's gh login
 *   H8  two first refreshes at once: what the other one already removed is done, not an error
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inspect, promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  credentialPaths,
  homeCredentialReadDenyRules,
  nodeCredentialPaths,
  protectedWriteDenyRules,
} from '../../sandbox/admin-sandbox-profile';
import { HOME_TOOLCHAINS } from '../../sandbox/tenant-read-boundary';
import { checkSensitivePath } from '../../sensitive-path-filter';
import { clearAgentGhConfigDir, getAgentGhConfigDir, writeGhHostsFile } from '../agent-gh-config';
import {
  GhHostsWriteError,
  GIT_CREDENTIAL_HELPER,
  GIT_TOKEN_FILE,
  GitCredentialsManager,
} from '../git-credentials-manager';

// Every test here runs git several times; the 5 s default is too tight on a loaded runner.
vi.setConfig({ testTimeout: 60_000 });

const TOKEN = 'ghs_TESTTOKEN0000000000000000000000000001';
const NEXT = 'ghs_TESTTOKEN0000000000000000000000000002';
const HELPER_KEY = 'credential.https://github.com.helper';
const USERNAME_KEY = 'credential.https://github.com.username';
const rewriteKey = (token: string) => `url.https://x-access-token:${token}@github.com/.insteadOf`;

/** This machine's home, as `sensitive-path-filter.ts` read it at import. */
const HOME = os.homedir();

let root: string;
let home: string;
let env: NodeJS.ProcessEnv;
const PROCESS_KEYS = ['HOME', 'GIT_CONFIG_GLOBAL', 'GITHUB_TOKEN'] as const;
const saved = Object.fromEntries(PROCESS_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-cred-')));
  home = path.join(root, 'home');
  fs.mkdirSync(home);
  env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CONFIG_HOME: path.join(root, 'xdg'),
    GIT_TERMINAL_PROMPT: '0',
  };
  // The manager is given `env`; a change that forgets it still ends up here, not in this machine's configuration.
  process.env.HOME = home;
  process.env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_GLOBAL;
});
afterEach(() => {
  clearAgentGhConfigDir();
  for (const key of PROCESS_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const manager = () => new GitCredentialsManager(undefined, { home, env });
const tokenFile = () => path.join(home, GIT_TOKEN_FILE);
const git = (...args: string[]) => execFileSync('git', args, { env, encoding: 'utf8' });
const setGlobal = (...args: string[]) => git('config', '--global', ...args);
const globalConfig = () => {
  const r = spawnSync('git', ['config', '--global', '--list'], { env, encoding: 'utf8' });
  return r.stdout;
};
/** What git would log in with at `host`: `git credential fill`, the call every fetch and push makes. */
function login(host: string, extra: NodeJS.ProcessEnv = {}): { username?: string; password?: string } {
  const r = spawnSync('git', ['credential', 'fill'], {
    env: { ...env, ...extra },
    input: `protocol=https\nhost=${host}\n\n`,
    encoding: 'utf8',
  });
  const value = (name: string) => r.stdout.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1];
  return { username: value('username'), password: value('password') };
}
/** A credential helper that writes each call it gets to `<name>.log` and answers `get` with its own login. */
function recordingHelper(name: string): { value: string; log: () => string } {
  const file = path.join(root, `${name}.log`);
  return {
    value: `!f() { echo "$1" >> ${file}; cat >> ${file}; test "$1" = get && printf 'username=${name}\\npassword=${name}-pw\\n'; true; }; f`,
    log: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''),
  };
}
/** Put a `git` of our own first on the PATH: `script` runs, then the real git at `$REAL` unless it exits. */
function wrapGit(script: string): string {
  const bin = path.join(root, 'bin');
  const real = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nREAL=${real}\n${script}\nexec "$REAL" "$@"\n`, { mode: 0o755 });
  return bin;
}
/** The state every host is in that ran the rewrite: both values with the token, and `~/.git-credentials`. */
function oldState(token: string): void {
  fs.writeFileSync(path.join(home, '.git-credentials'), `https://x-access-token:${token}@github.com\n`, {
    mode: 0o600,
  });
  setGlobal(rewriteKey(token), 'https://github.com/');
  setGlobal(USERNAME_KEY, token);
}
function clone(url = 'https://github.com/acme/widgets.git'): string {
  const dir = path.join(root, 'clone');
  git('init', '-q', dir);
  git('-C', dir, 'remote', 'add', 'origin', url);
  return dir;
}

describe('GitCredentialsManager — git asks a helper for the token', () => {
  it('H1 — a fresh host: github.com gets the token, and no configuration value or address holds it', async () => {
    await manager().updateCredentials(`${TOKEN}\n`);

    expect(login('github.com')).toEqual({ username: 'x-access-token', password: TOKEN });
    expect(fs.readFileSync(tokenFile(), 'utf8')).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
    expect(fs.statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(globalConfig()).not.toContain(TOKEN);
    expect(globalConfig()).toContain(GIT_CREDENTIAL_HELPER);
    const dir = clone();
    expect(git('-C', dir, 'remote', '-v')).toBe(
      'origin\thttps://github.com/acme/widgets.git (fetch)\norigin\thttps://github.com/acme/widgets.git (push)\n',
    );
    expect(git('-C', dir, 'config', '--list')).not.toContain(TOKEN);
    expect(process.env.GITHUB_TOKEN).toBe(TOKEN);
    expect(fs.existsSync(path.join(home, '.git-credentials'))).toBe(false);
  });

  it('H1 — a token that is not one safe word is refused before anything is written', async () => {
    await expect(manager().updateCredentials('ghs_x\nhost=evil.example')).rejects.toThrow(/malformed/);
    await expect(manager().updateCredentials('')).rejects.toThrow(/malformed/);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('H2 — a fetch from https://github.com logs in with the token of the file', async () => {
    const source = path.join(root, 'source');
    git('init', '-q', '-b', 'main', source);
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
    git('-C', source, ...identity, 'commit', '-q', '--allow-empty', '-m', 'one');
    const bare = path.join(root, 'www', 'acme', 'widgets.git');
    git('clone', '-q', '--bare', source, bare);
    git('-C', bare, 'update-server-info');
    execFileSync('openssl', [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=github.com'],
      ...['-keyout', path.join(root, 'key.pem'), '-out', path.join(root, 'cert.pem')],
    ]);
    const logins: string[] = [];
    const site = https.createServer(
      { key: fs.readFileSync(path.join(root, 'key.pem')), cert: fs.readFileSync(path.join(root, 'cert.pem')) },
      (req, res) => {
        const sent = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
        logins.push(sent);
        if (sent !== `x-access-token:${TOKEN}`) {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }).end();
          return;
        }
        const file = path.join(root, 'www', new URL(req.url ?? '/', 'https://github.com').pathname);
        if (fs.existsSync(file) && fs.statSync(file).isFile()) res.end(fs.readFileSync(file));
        else res.writeHead(404).end();
      },
    );
    // git's proxy: whatever host it names, the connection goes to the server above.
    const proxy = http.createServer().on('connect', (_req, client, head) => {
      const upstream = net.connect((site.address() as AddressInfo).port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      await manager().updateCredentials(TOKEN);
      const dir = clone();
      const https_proxy = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const fetched = await promisify(execFile)('git', ['-C', dir, 'fetch', 'origin', 'main'], {
        // Every trace a person may switch on to look at a failing fetch.
        env: {
          ...env,
          https_proxy,
          GIT_SSL_NO_VERIFY: '1',
          GIT_TRACE: '1',
          GIT_TRACE_CURL: '1',
          GIT_CURL_VERBOSE: '1',
        },
      });
      expect(git('-C', dir, 'rev-parse', 'FETCH_HEAD')).toBe(git('-C', source, 'rev-parse', 'main'));
      // The first request carries no login; the helper's answer goes with the next.
      expect(logins[0]).toBe('');
      expect(logins).toContain(`x-access-token:${TOKEN}`);
      const printed = fetched.stdout + fetched.stderr;
      expect(printed).toMatch(/authorization: basic/i);
      expect(printed).not.toContain(TOKEN);
      expect(printed).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString('base64'));
      // git told the helper the login was good: nothing of that reached the file.
      expect(fs.readFileSync(tokenFile(), 'utf8')).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
    } finally {
      site.closeAllConnections();
      proxy.closeAllConnections();
      await Promise.all([site, proxy].map((s) => new Promise((resolve) => s.close(resolve))));
    }
  });
});

describe('GitCredentialsManager — migration', () => {
  it('H3 — the old rewrite and the token as username go; what the person set stays', async () => {
    oldState(TOKEN);
    setGlobal('user.name', 'someone');
    setGlobal('url.git@github.com:.insteadOf', 'gh:');
    setGlobal('url.ssh://git@github.com/acme/.insteadOf', 'https://github.com/acme/');
    setGlobal('url.https://mirror.example.com/.insteadOf', 'https://github.com/mirrored/');
    setGlobal('url.https://x-access-token:other@git.example.com/.insteadOf', 'https://git.example.com/');
    setGlobal('credential.https://git.example.com.username', 'someone');
    fs.appendFileSync(path.join(home, '.git-credentials'), 'https://someone:pw@git.example.com\n');
    const kept = globalConfig()
      .split('\n')
      .filter((line) => !line.includes(TOKEN));

    await manager().updateCredentials(NEXT);

    const after = globalConfig();
    expect(after).not.toContain(TOKEN);
    expect(after).not.toContain(NEXT);
    for (const line of kept) expect(after).toContain(line);
    expect(login('github.com')).toEqual({ username: 'x-access-token', password: NEXT });
    // His ssh rewrite of one owner still applies.
    expect(git('-C', clone(), 'remote', 'get-url', 'origin')).toBe('ssh://git@github.com/acme/widgets.git\n');
    // The bot's line leaves the person's login file; the rest stays as it was.
    expect(fs.readFileSync(path.join(home, '.git-credentials'), 'utf8')).toBe('https://someone:pw@git.example.com\n');
    expect(fs.statSync(path.join(home, '.git-credentials')).mode & 0o777).toBe(0o600);
  });

  it('H3 — several old rewrites, and the personal-token form of setup-git-auth.sh', async () => {
    oldState(TOKEN);
    setGlobal(rewriteKey('ghs_OLDER'), 'https://github.com/');
    setGlobal('url.https://ghp_PERSONAL:x-oauth-basic@github.com/.insteadOf', 'https://github.com/');
    fs.writeFileSync(path.join(home, '.git-credentials'), 'https://ghp_PERSONAL:x-oauth-basic@github.com\n');
    await manager().updateCredentials(NEXT);
    expect(globalConfig()).not.toMatch(/insteadof|\.username=|ghs_|ghp_/);
    // Nothing else was in it.
    expect(fs.existsSync(path.join(home, '.git-credentials'))).toBe(false);
  });

  it.each([
    'ghs_acme',
    'gha_acme',
    'gho_corp',
    'octo_acme',
  ])('H3 — a managed-user name with an underscore is no token: %s stays', async (name) => {
    setGlobal(USERNAME_KEY, name);
    await manager().updateCredentials(TOKEN);
    expect(git('config', '--global', '--get', USERNAME_KEY)).toBe(`${name}\n`);
    expect(login('github.com')).toEqual({ username: 'x-access-token', password: TOKEN });
  });

  it.each([
    'ghp_TESTTOKEN0000000000000000000000000001',
    'gho_TESTTOKEN0000000000000000000000000001',
    'ghs_123456_eyJhbGciOiJ.eyJpc3MiOiJ-x_y.c2lnbmF0dXJl',
    'github_pat_11TESTTOKEN0000000000_TESTTESTTESTTESTTESTTEST',
    `v1.${'0a1b'.repeat(10)}`,
    '0a1b'.repeat(10),
  ])('H3 — a token of any form as the username goes: %s', async (token) => {
    setGlobal(USERNAME_KEY, token);
    await manager().updateCredentials(TOKEN);
    expect(globalConfig()).not.toContain(token);
  });

  it('H3 — ~/.git-credentials as a link: the token leaves the file it points to, and the link stays', async () => {
    const dotfiles = path.join(root, 'dotfiles');
    fs.mkdirSync(dotfiles, { mode: 0o755 });
    const target = path.join(dotfiles, 'git-credentials');
    const link = path.join(home, '.git-credentials');
    fs.symlinkSync(target, link);
    const bots = `https://x-access-token:${TOKEN}@github.com\n`;
    for (const [before, after] of [
      [bots, ''],
      [`${bots}https://someone:pw@git.example.com\n`, 'https://someone:pw@git.example.com\n'],
    ]) {
      fs.writeFileSync(target, before);
      await manager().updateCredentials(NEXT);
      expect(fs.readFileSync(target, 'utf8')).toBe(after);
      expect(fs.readlinkSync(link)).toBe(target);
    }
    // The person's folder keeps its mode.
    expect(fs.statSync(dotfiles).mode & 0o777).toBe(0o755);
    // A link to nothing is left as it is.
    fs.rmSync(target);
    await manager().updateCredentials(NEXT);
    expect(fs.readlinkSync(link)).toBe(target);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('H3 — a username that is not a token is the person’s, and the ssh rewrite of all of github.com too', async () => {
    setGlobal(USERNAME_KEY, 'octocat');
    setGlobal('url.git@github.com:.insteadOf', 'https://github.com/');
    await manager().updateCredentials(TOKEN);
    expect(git('config', '--global', '--get', USERNAME_KEY)).toBe('octocat\n');
    expect(git('config', '--global', '--get', 'url.git@github.com:.insteadOf')).toBe('https://github.com/\n');
    expect(login('github.com')).toEqual({ username: 'x-access-token', password: TOKEN });
  });

  it('H3 — the new token is in no command line', async () => {
    // A git that writes down its arguments, then runs.
    const bin = path.join(root, 'bin');
    const log = path.join(root, 'argv.log');
    const real = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$*" >> ${log}\nexec ${real} "$@"\n`, { mode: 0o755 });
    oldState(TOKEN);
    env.PATH = `${bin}:${env.PATH}`;
    await manager().updateCredentials(NEXT);
    expect(fs.readFileSync(log, 'utf8')).toContain('config');
    expect(fs.readFileSync(log, 'utf8')).not.toContain(NEXT);
  });
});

describe('GitCredentialsManager — refresh', () => {
  it('H4 — a refresh replaces the token file and leaves the configuration alone', async () => {
    await manager().updateCredentials(TOKEN);
    const config = fs.readFileSync(path.join(home, '.gitconfig'));
    const before = fs.statSync(tokenFile()).ino;
    // Held open by a git that is reading it: that reader keeps a whole old answer.
    const fd = fs.openSync(tokenFile(), 'r');
    // A lock another `git config --global` holds does not stop a refresh.
    fs.writeFileSync(path.join(home, '.gitconfig.lock'), '');
    await manager().updateCredentials(NEXT);
    expect(fs.readFileSync(fd, 'utf8')).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
    fs.closeSync(fd);
    expect(fs.statSync(tokenFile()).ino).not.toBe(before);
    expect(fs.statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(login('github.com').password).toBe(NEXT);
    expect(fs.readFileSync(path.join(home, '.gitconfig'))).toEqual(config);
    expect(fs.readdirSync(home).sort()).toEqual(['.gitconfig', '.gitconfig.lock', GIT_TOKEN_FILE].sort());
  });

  it('H4 — an older deployment on this host puts its login back: the next refresh takes it out again', async () => {
    await manager().updateCredentials(TOKEN);
    const config = globalConfig();
    oldState(TOKEN);
    expect(globalConfig()).toContain(TOKEN);
    await manager().updateCredentials(NEXT);
    expect(globalConfig()).toBe(config);
    const logins = path.join(home, '.git-credentials');
    expect(fs.existsSync(logins) ? fs.readFileSync(logins, 'utf8') : '').not.toContain(TOKEN);
    expect(login('github.com')).toEqual({ username: 'x-access-token', password: NEXT });
  });

  it('H4 — git that started before the refresh reports its old login: the new token stays', async () => {
    await manager().updateCredentials(TOKEN);
    await manager().updateCredentials(NEXT);
    const report = (action: 'approve' | 'reject', token: string) =>
      spawnSync('git', ['credential', action], {
        env,
        input: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${token}\n\n`,
        encoding: 'utf8',
      });
    // A good login is reported with `approve`, a refused one with `reject` (the helper's `store` and `erase`).
    for (const r of [report('approve', TOKEN), report('reject', TOKEN), report('reject', NEXT)]) {
      expect(r).toMatchObject({ status: 0, stderr: '' });
    }
    expect(login('github.com')).toEqual({ username: 'x-access-token', password: NEXT });
  });

  it('H4 — a token file that is gone, or left readable to others, is right again after a refresh', async () => {
    await manager().updateCredentials(TOKEN);
    fs.rmSync(tokenFile());
    await manager().updateCredentials(TOKEN);
    expect(login('github.com').password).toBe(TOKEN);
    fs.chmodSync(tokenFile(), 0o644);
    await manager().updateCredentials(TOKEN);
    expect(fs.statSync(tokenFile()).mode & 0o777).toBe(0o600);
  });
});

describe('GitCredentialsManager — a step that fails', () => {
  const oldLogin = () => {
    // The old state: the address itself carries the login, so git asks nobody.
    expect(globalConfig()).toContain(rewriteKey(TOKEN).replace('insteadOf', 'insteadof'));
    expect(git('ls-remote', '--get-url', 'https://github.com/acme/widgets.git')).toContain(TOKEN);
  };

  it('H5 — the configuration cannot be written: the old rewrite is all there; the next refresh finishes', async () => {
    oldState(TOKEN);
    const config = fs.readFileSync(path.join(home, '.gitconfig'));
    const lock = path.join(home, '.gitconfig.lock');
    fs.writeFileSync(lock, '');
    await expect(manager().updateCredentials(NEXT)).rejects.toThrow(/lock/);
    expect(fs.readFileSync(path.join(home, '.gitconfig'))).toEqual(config);
    oldLogin();
    fs.rmSync(lock);
    await manager().updateCredentials(NEXT);
    expect(globalConfig()).not.toContain('ghs_');
    expect(login('github.com').password).toBe(NEXT);
  });

  it('H5 — the token file cannot be written: the configuration is not touched', async () => {
    oldState(TOKEN);
    const config = fs.readFileSync(path.join(home, '.gitconfig'));
    // A link planted at its name is refused, not followed.
    const loot = path.join(root, 'loot');
    fs.writeFileSync(loot, 'before');
    fs.symlinkSync(loot, tokenFile());
    await expect(manager().updateCredentials(NEXT)).rejects.toThrow(/symlink/);
    expect(fs.readFileSync(loot, 'utf8')).toBe('before');
    expect(fs.readFileSync(path.join(home, '.gitconfig'))).toEqual(config);
    oldLogin();
  });

  it.each([
    1, 2, 3, 4, 5,
  ])('H5 — stopped at its git command that writes, number %i: git still has a login, and the next refresh finishes', async (n) => {
    oldState(TOKEN);
    // A person's helper that would log in as the person.
    const person = recordingHelper('person');
    setGlobal('credential.helper', person.value);
    const bin = path.join(root, 'bin');
    const count = path.join(root, 'count');
    const real = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" --get"*) ;; *) echo x >> ${count}; ` +
        `[ "$(wc -l < ${count})" -lt ${n} ] || { echo "stopped" >&2; exit 4; } ;; esac\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    const stopping = new GitCredentialsManager(undefined, { home, env: { ...env, PATH: `${bin}:${env.PATH}` } });
    await expect(stopping.updateCredentials(NEXT)).rejects.toThrow('stopped');
    // Either the address still carries the old login, or the helper answers with the new one; never the person.
    const url = git('ls-remote', '--get-url', 'https://github.com/acme/widgets.git');
    if (!url.includes(TOKEN)) expect(login('github.com')).toEqual({ username: 'x-access-token', password: NEXT });
    await manager().updateCredentials(NEXT);
    expect(globalConfig()).not.toContain('ghs_');
    expect(login('github.com')).toEqual({ username: 'x-access-token', password: NEXT });
    expect(login('git.example.com')).toEqual({ username: 'person', password: 'person-pw' });
  });

  it('H5 — a configuration that cannot be written does not stop gh’s token, and is still reported', async () => {
    oldState(TOKEN);
    fs.writeFileSync(path.join(home, '.gitconfig.lock'), '');
    const ghDir = path.join(root, 'gh');
    const withGh = new GitCredentialsManager(ghDir, { home, env });
    await expect(withGh.updateCredentials(NEXT)).rejects.toThrow(/lock/);
    expect(fs.readFileSync(path.join(ghDir, 'hosts.yml'), 'utf8')).toContain(`oauth_token: ${NEXT}\n`);
    expect(getAgentGhConfigDir()).toBe(ghDir);
    expect(process.env.GITHUB_TOKEN).toBe(NEXT);

    // Both fail: the caller that takes a failed hosts.yml lightly must still hear about git.
    fs.rmSync(ghDir, { recursive: true });
    fs.writeFileSync(ghDir, 'not a dir');
    const error = await withGh.updateCredentials(NEXT).catch((e: Error) => e);
    expect(error).not.toBeInstanceOf(GhHostsWriteError);
    expect((error as Error).message).toMatch(/lock/);
    expect(getAgentGhConfigDir()).toBeUndefined();

    // Only hosts.yml fails: git is set up, and the failure is told apart.
    fs.rmSync(path.join(home, '.gitconfig.lock'));
    await expect(withGh.updateCredentials(NEXT)).rejects.toBeInstanceOf(GhHostsWriteError);
    expect(globalConfig()).not.toContain('ghs_');
    expect(login('github.com').password).toBe(NEXT);
  });

  it('a git that cannot be started: the error holds no argument', async () => {
    oldState(TOKEN);
    // This git is gone once the old rewrites are read, so the command that names one of them cannot start.
    env.PATH = wrapGit('case "$*" in *--get-regexp*url*) /bin/rm "$0" ;; esac');
    const error = await manager()
      .updateCredentials(NEXT)
      .catch((e: Error) => e);
    expect((error as Error).message).toMatch(/could not be started.*ENOENT/);
    expect(inspect(error, { depth: 10, showHidden: true })).not.toMatch(/ghs_/);
  });

  it('an error names no token', async () => {
    oldState(TOKEN);
    env.PATH = `${path.join(root, 'bin')}:${env.PATH}`;
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(
      path.join(root, 'bin', 'git'),
      `#!/bin/sh\necho "error: bad key url.https://x-access-token:${TOKEN}@github.com/.insteadof" >&2\nexit 3\n`,
      { mode: 0o755 },
    );
    const error = await manager()
      .updateCredentials(NEXT)
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('bad key');
    expect((error as Error).message).not.toContain(TOKEN);
  });
});

describe('GitCredentialsManager — other helpers', () => {
  it('H6 — a person’s helper is neither asked nor told for github.com, and still answers other hosts', async () => {
    const everywhere = recordingHelper('everywhere');
    const github = recordingHelper('github');
    setGlobal('credential.helper', everywhere.value);
    setGlobal(HELPER_KEY, github.value);
    await manager().updateCredentials(TOKEN);
    expect(login('github.com').password).toBe(TOKEN);
    spawnSync('git', ['credential', 'approve'], {
      env,
      input: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${TOKEN}\n\n`,
    });
    expect(everywhere.log() + github.log()).toBe('');
    expect(login('git.example.com')).toEqual({ username: 'everywhere', password: 'everywhere-pw' });
    // His values are still in the file.
    expect(git('config', '--global', '--get-all', HELPER_KEY)).toContain(github.value);
  });

  it('H6 — a helper set later, for github.com or for every host, gives way again at the next refresh', async () => {
    await manager().updateCredentials(TOKEN);
    const later = recordingHelper('later');
    // What `gh auth setup-git` writes.
    setGlobal('--replace-all', HELPER_KEY, '');
    setGlobal('--add', HELPER_KEY, later.value);
    expect(login('github.com').password).toBe('later-pw');
    await manager().updateCredentials(NEXT);
    expect(login('github.com').password).toBe(NEXT);
    fs.appendFileSync(path.join(home, '.gitconfig'), '[credential]\n');
    fs.appendFileSync(path.join(home, '.gitconfig'), `\thelper = "!cat >> ${path.join(root, 'told.log')}; true"\n`);
    await manager().updateCredentials(NEXT);
    const config = fs.readFileSync(path.join(home, '.gitconfig'));
    login('github.com');
    spawnSync('git', ['credential', 'approve'], {
      env,
      input: `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${NEXT}\n\n`,
    });
    expect(fs.existsSync(path.join(root, 'told.log'))).toBe(false);
    // Settled: the next refresh has nothing to add.
    await manager().updateCredentials(TOKEN);
    expect(fs.readFileSync(path.join(home, '.gitconfig'))).toEqual(config);
  });

  it('the helper answers github.com only', async () => {
    await manager().updateCredentials(TOKEN);
    for (const host of ['git.example.com', 'github.com.example.com', 'gist.github.com']) {
      expect(login(host), host).toEqual({ username: undefined, password: undefined });
    }
  });
});

describe('GitCredentialsManager — agent shells', () => {
  it('H7 — a shell that cannot read the token file gets the token of its own GH_CONFIG_DIR, the bot’s only', async () => {
    await manager().updateCredentials(TOKEN);
    fs.rmSync(tokenFile());
    const ghDir = writeGhHostsFile(path.join(root, 'gh'), NEXT);
    expect(login('github.com', { GH_CONFIG_DIR: ghDir })).toEqual({ username: 'x-access-token', password: NEXT });
    const person = path.join(root, 'gh-person');
    fs.mkdirSync(person);
    fs.writeFileSync(path.join(person, 'hosts.yml'), 'github.com:\n    oauth_token: gho_PERSON\n    user: someone\n');
    expect(login('github.com', { GH_CONFIG_DIR: person }).password).toBeUndefined();
    expect(login('github.com').password).toBeUndefined();
  });

  it('H7 — of a hosts.yml with several hosts only the github.com login counts, whatever the order', async () => {
    await manager().updateCredentials(TOKEN);
    fs.rmSync(tokenFile());
    const dir = path.join(root, 'gh-many');
    fs.mkdirSync(dir);
    const answer = (yaml: string) => {
      fs.writeFileSync(path.join(dir, 'hosts.yml'), yaml);
      return login('github.com', { GH_CONFIG_DIR: dir }).password;
    };
    const bot = `github.com:\n    oauth_token: ${NEXT}\n    user: x-access-token\n    git_protocol: https\n`;
    const other = 'git.example.com:\n    oauth_token: gho_OTHER\n    user: x-access-token\n';
    expect(answer(bot + other)).toBe(NEXT);
    expect(answer(other + bot)).toBe(NEXT);
    expect(answer(other)).toBeUndefined();
    // The person is who gh uses for github.com; the bot's name stands elsewhere.
    const person = 'github.com:\n    oauth_token: gho_PERSON\n    user: someone\n';
    expect(answer(person + other)).toBeUndefined();
    expect(answer(other + person)).toBeUndefined();
    // gh's newer layout lists every account of the host; the host's own two lines name the one in use.
    const accounts = (user: string, token: string) =>
      `github.com:\n    users:\n        x-access-token:\n            oauth_token: ${NEXT}\n        someone:\n` +
      `            oauth_token: gho_PERSON\n    git_protocol: https\n    oauth_token: ${token}\n    user: ${user}\n`;
    expect(answer(accounts('x-access-token', NEXT))).toBe(NEXT);
    expect(answer(accounts('someone', 'gho_PERSON'))).toBeUndefined();
  });

  it('a node turn’s own helper is the only one git asks, so its sandbox can close the token file', async () => {
    await manager().updateCredentials(TOKEN);
    // As `packages/soma-agent/src/turn-proxy.ts` sets it.
    const node = recordingHelper('node');
    const extra = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'credential.helper',
      GIT_CONFIG_VALUE_1: node.value,
    };
    expect(login('github.com', extra)).toEqual({ username: 'node', password: 'node-pw' });
    // Neither a command nor the file tools of that turn read the file.
    expect(nodeCredentialPaths()).toEqual(expect.arrayContaining([`~/${GIT_TOKEN_FILE}`, '~/.git-credentials']));
    expect(homeCredentialReadDenyRules()).toContain(`Read(~/${GIT_TOKEN_FILE})`);
  });

  it('the token file is treated like ~/.gitconfig: open to a sandboxed shell, writable by no session', () => {
    expect(HOME_TOOLCHAINS).toEqual(expect.arrayContaining(['.gitconfig', GIT_TOKEN_FILE]));
    expect(protectedWriteDenyRules({ roots: [], home: '/h' })).toContain(`Edit(//h/${GIT_TOKEN_FILE})`);
    expect(checkSensitivePath(path.join(HOME, GIT_TOKEN_FILE)).isSensitive).toBe(true);
    // The person's logins stay closed: that file is not the bot's.
    expect(credentialPaths('/h')).toContain('/h/.git-credentials');
    expect(HOME_TOOLCHAINS).not.toContain('.git-credentials');
  });
});

describe('GitCredentialsManager — two first refreshes at once', () => {
  it('H8 — a value the other one removed first is done, not an error', async () => {
    oldState(TOKEN);
    // Right before each removal, the other refresh makes the same one.
    const bin = wrapGit('case "$*" in *--unset-all*) "$REAL" "$@" ;; esac');
    await new GitCredentialsManager(undefined, {
      home,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    }).updateCredentials(NEXT);
    expect(globalConfig()).not.toContain('ghs_');
    expect(login('github.com').password).toBe(NEXT);
  });

  it('H8 — run against each other, they fail on nothing but git’s own lock, and end in the same state', async () => {
    for (let round = 0; round < 5; round++) {
      fs.rmSync(path.join(home, '.gitconfig'), { force: true });
      oldState(TOKEN);
      const other = NEXT.replace(/2$/, '3');
      const results = await Promise.allSettled([manager().updateCredentials(NEXT), manager().updateCredentials(other)]);
      for (const r of results) if (r.status === 'rejected') expect(r.reason.message).toMatch(/could not lock/);
      // One whole answer of the two, never a mix.
      expect([NEXT, other].map((t) => `username=x-access-token\npassword=${t}\n`)).toContain(
        fs.readFileSync(tokenFile(), 'utf8'),
      );
      // What the scheduler does 2 minutes after a failed write.
      await manager().updateCredentials(NEXT);
      expect(globalConfig()).not.toContain('ghs_');
      expect(login('github.com')).toEqual({ username: 'x-access-token', password: NEXT });
    }
  });
});
