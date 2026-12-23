/**
 * scripts/setup-git-auth.sh gives git the token the same way the bot does (`src/github/git-credentials-manager.ts`): a
 * 0600 file and one helper, no token in the configuration or in an address. Run with real git in a scratch HOME.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GIT_CREDENTIAL_HELPER, GIT_TOKEN_FILE, GitCredentialsManager } from '../../src/github/git-credentials-manager';

vi.setConfig({ testTimeout: 60_000 });

const SCRIPT = path.resolve(__dirname, '..', 'setup-git-auth.sh');
const TOKEN = 'ghp_TESTTOKEN0000000000000000000000000001';
const NEXT = 'ghp_TESTTOKEN0000000000000000000000000002';

let root: string;
let home: string;
let env: NodeJS.ProcessEnv;
const savedToken = process.env.GITHUB_TOKEN;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-auth-')));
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
});
afterEach(() => {
  if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = savedToken;
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (args: string[], input?: string) => spawnSync('git', args, { env, input, encoding: 'utf8' });
const setGlobal = (...args: string[]) => expect(git(['config', '--global', ...args]).status).toBe(0);
const globalConfig = () => git(['config', '--global', '--list']).stdout;
const login = (host: string) => git(['credential', 'fill'], `protocol=https\nhost=${host}\n\n`).stdout;
/** As the container runs it: sourced, and the next command follows only when it succeeds. */
const setup = (token: string | undefined) =>
  spawnSync('bash', ['-c', `source ${SCRIPT} && echo "next:$GITHUB_TOKEN"`], {
    env: { ...env, ...(token === undefined ? {} : { GITHUB_TOKEN: token }) },
    encoding: 'utf8',
  });

describe('scripts/setup-git-auth.sh', () => {
  it('git gets the token from the file through the bot’s own helper; no configuration value holds it', () => {
    const r = setup(` ${TOKEN}\n`);
    expect(r.stdout).toContain(`next:${TOKEN}`);
    expect(r.stdout.replace(`next:${TOKEN}`, '') + r.stderr).not.toContain(TOKEN);
    const file = path.join(home, GIT_TOKEN_FILE);
    expect(fs.readFileSync(file, 'utf8')).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(git(['config', '--global', '-z', '--get-all', 'credential.https://github.com.helper']).stdout).toBe(
      `\0${GIT_CREDENTIAL_HELPER}\0`,
    );
    expect(globalConfig()).not.toContain(TOKEN);
    expect(login('github.com')).toContain(`username=x-access-token\npassword=${TOKEN}\n`);
    expect(login('git.example.com')).toBe('');
    expect(fs.readdirSync(home).sort()).toEqual(['.gitconfig', GIT_TOKEN_FILE].sort());
  });

  it('what an earlier version wrote goes, what the person set stays, and a second run changes the file only', () => {
    setGlobal(`url.https://${TOKEN}:x-oauth-basic@github.com/.insteadOf`, 'https://github.com/');
    setGlobal('url.https://x-access-token:ghs_OLD@github.com/.insteadOf', 'https://github.com/');
    setGlobal('credential.https://github.com.username', TOKEN);
    setGlobal('credential.helper', '!false');
    setGlobal('url.git@github.com:.insteadOf', 'gh:');
    setGlobal('url.https://u:p@git.example.com/.insteadOf', 'https://git.example.com/');
    fs.writeFileSync(
      path.join(home, '.git-credentials'),
      `https://${TOKEN}:x-oauth-basic@github.com\nhttps://u:p@git.example.com\n`,
      { mode: 0o600 },
    );
    expect(setup(NEXT).stdout).toContain('next:');
    const config = globalConfig();
    expect(config).not.toMatch(/ghp_|ghs_|\.username=/);
    expect(config).toContain('url.git@github.com:.insteadof=gh:');
    expect(config).toContain('credential.helper=!false\n');
    expect(config).toContain('url.https://u:p@git.example.com/.insteadof=https://git.example.com/');
    expect(fs.readFileSync(path.join(home, '.git-credentials'), 'utf8')).toBe('https://u:p@git.example.com\n');
    expect(fs.statSync(path.join(home, '.git-credentials')).mode & 0o777).toBe(0o600);
    expect(login('github.com')).toContain(`password=${NEXT}\n`);

    expect(setup(TOKEN).stdout).toContain('next:');
    expect(globalConfig()).toBe(config);
    expect(login('github.com')).toContain(`password=${TOKEN}\n`);
  });

  it('the bot takes over from the script without a change to the configuration', async () => {
    setup(TOKEN);
    const config = fs.readFileSync(path.join(home, '.gitconfig'));
    await new GitCredentialsManager(undefined, { home, env }).updateCredentials('ghs_FROM_THE_BOT');
    expect(login('github.com')).toContain('password=ghs_FROM_THE_BOT\n');
    expect(fs.readFileSync(path.join(home, '.gitconfig'))).toEqual(config);
  });

  it('a configuration that cannot be written: the old login stays, a warning says so, the container goes on', () => {
    const rewrite = `url.https://${TOKEN}:x-oauth-basic@github.com/.insteadOf`;
    setGlobal(rewrite, 'https://github.com/');
    fs.writeFileSync(path.join(home, '.gitconfig.lock'), '');
    const r = setup(NEXT);
    expect(r.stdout).toContain('Warning: Git could not be configured');
    expect(r.stdout).toContain('next:');
    expect(git(['config', '--global', '--get', rewrite]).stdout).toBe('https://github.com/\n');
  });

  it('a folder in the place of the token file: the old login stays, and no token is left in it', () => {
    const rewrite = `url.https://${TOKEN}:x-oauth-basic@github.com/.insteadOf`;
    setGlobal(rewrite, 'https://github.com/');
    fs.mkdirSync(path.join(home, GIT_TOKEN_FILE));
    expect(setup(NEXT).stdout).toContain('Warning: Git could not be configured');
    expect(fs.readdirSync(path.join(home, GIT_TOKEN_FILE))).toEqual([]);
    expect(git(['config', '--global', '--get', rewrite]).stdout).toBe('https://github.com/\n');
  });

  it('quotes around the token, as an env file may leave them, are not part of it', () => {
    for (const quoted of [`"${TOKEN}"`, `'${TOKEN}'`, ` "${TOKEN}" \n`]) {
      expect(setup(quoted).stdout).toContain(`next:${TOKEN}\n`);
      expect(login('github.com')).toContain(`password=${TOKEN}\n`);
    }
  });

  it('a rewrite something else removes at the same moment is done, not a failure', () => {
    setGlobal(`url.https://${TOKEN}:x-oauth-basic@github.com/.insteadOf`, 'https://github.com/');
    setGlobal('url.https://x-access-token:ghs_OLD@github.com/.insteadOf', 'https://github.com/');
    setGlobal('credential.https://github.com.username', TOKEN);
    const bin = path.join(root, 'bin');
    const real = spawnSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).stdout.trim();
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\ncase "$*" in *--unset-all*) ${real} "$@" ;; esac\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    env.PATH = `${bin}:${env.PATH}`;
    const r = setup(NEXT);
    expect(r.stdout).toContain('Git authentication configured successfully');
    expect(globalConfig()).not.toMatch(/ghp_|ghs_/);
  });

  it('a managed-user name in the username stays', () => {
    setGlobal('credential.https://github.com.username', 'ghs_acme');
    setup(TOKEN);
    expect(globalConfig()).toContain('credential.https://github.com.username=ghs_acme');
  });

  it('~/.git-credentials as a link: the token leaves the file it points to, and the link stays', () => {
    const target = path.join(root, 'git-credentials');
    const link = path.join(home, '.git-credentials');
    fs.symlinkSync(target, link);
    const old = `https://${TOKEN}:x-oauth-basic@github.com\n`;
    for (const [before, after] of [
      [old, ''],
      [`${old}https://u:p@git.example.com\n`, 'https://u:p@git.example.com\n'],
    ]) {
      fs.writeFileSync(target, before);
      expect(setup(NEXT).stdout).toContain('next:');
      expect(fs.readFileSync(target, 'utf8')).toBe(after);
      expect(fs.readlinkSync(link)).toBe(target);
    }
  });

  it('without a token it changes nothing', () => {
    expect(setup(undefined).stdout).toContain('No GitHub authentication configured');
    expect(fs.readdirSync(home)).toEqual([]);
  });
});
