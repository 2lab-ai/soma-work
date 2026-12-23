import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * The three legacy shell entrypoints and `provision-agent.ts` are compatibility
 * shims now. These tests pin the two halves of that: that they *route* to
 * `somawork setup`, and — the half that actually matters — that none of the
 * removed credential-collection machinery survived anywhere in them.
 */

const repoRoot = path.resolve(__dirname, '..', '..');
const read = (relative: string): string => fs.readFileSync(path.join(repoRoot, relative), 'utf8');

const SHELL_SHIMS = ['scripts/setup-wizard.sh', 'scripts/setup-wizard-macos.sh', 'scripts/new-deploy-setup.sh'];
const ALL_SHIMS = [...SHELL_SHIMS, 'scripts/provision-agent.ts'];

/**
 * Byte patterns from the deleted flows.
 *
 * `read -r`/`ask(` are the terminal credential prompts; the token names are the
 * variables they populated; the OAuth port and callback path are the local HTTP
 * server; `configurationToken` is the long-lived Slack credential the old
 * provisioner stored in a tracked `config.json`; `curl -fsSL` is the installer
 * pipeline; `/opt/soma-work` is the old materialization root.
 */
const REMOVED_MACHINERY: ReadonlyArray<[label: string, pattern: RegExp]> = [
  ['a terminal credential prompt', /\bread -r\b/],
  ['the provisioner prompt helper', /\bask\(/],
  ['SLACK_BOT_TOKEN collection', /SLACK_BOT_TOKEN\s*[:=]/],
  ['SLACK_APP_TOKEN collection', /SLACK_APP_TOKEN\s*[:=]/],
  ['SLACK_SIGNING_SECRET collection', /SLACK_SIGNING_SECRET\s*[:=]/],
  ['a manual xapp- paste', /Paste App-Level Token/i],
  ['the OAuth callback server', /oauth\/callback|createServer|OAUTH_CALLBACK_PORT/],
  ['a stored configuration token', /config\.configurationToken\s*=/],
  ['a curl installer', /curl\s+-fsSL/],
  ['/opt materialization', /\/opt\/soma-work/],
  ['a private state file', /\.new-deploy-state|\.setup-wizard-state/],
];

describe('legacy setup entrypoints', () => {
  it.each(SHELL_SHIMS)('%s prints one deprecation line and execs somawork setup', (relative) => {
    const body = read(relative);
    const deprecationLines = body.split('\n').filter((line) => /^\s*echo .*deprecated/.test(line));
    expect(deprecationLines).toHaveLength(1);
    expect(deprecationLines[0]).toContain('>&2');
    expect(body).toMatch(/exec somawork setup/);
  });

  it('new-deploy-setup.sh derives a profile only from the unambiguous historical env argument', () => {
    const body = read('scripts/new-deploy-setup.sh');
    expect(body).toContain('exec somawork setup --profile preview');
    expect(body).toContain('exec somawork setup --profile production');
    // Anything other than dev/main falls through to runtime discovery rather
    // than being guessed into a profile.
    expect(body).toMatch(/\*\)\s+exec somawork setup ;;/);
  });

  it('provision-agent.ts provisions nothing and exits nonzero', () => {
    const body = read('scripts/provision-agent.ts');
    expect(body).toContain('somawork setup');
    expect(body).toContain('process.exitCode = 1');
    expect(body).not.toMatch(/apps\.manifest\.create/);
  });

  it.each(ALL_SHIMS)('%s retains none of the removed credential machinery', (relative) => {
    const body = read(relative);
    for (const [label, pattern] of REMOVED_MACHINERY) {
      // The doc comments name what was removed; only *code* may not match, so
      // comment lines are stripped before the scan.
      const code = body
        .split('\n')
        .filter((line) => !/^\s*(#|\*|\/\/|\/\*)/.test(line))
        .join('\n');
      expect(pattern.test(code), `${relative} still contains ${label}`).toBe(false);
    }
  });

  it('every shim stays small enough that it cannot be hiding a second implementation', () => {
    for (const relative of ALL_SHIMS) {
      expect(read(relative).split('\n').length, relative).toBeLessThan(80);
    }
  });
});

describe('scripts/setup — the repository address', () => {
  /**
   * Run the lines of a step between two markers (never the whole step: the rest touches services and /opt) in a
   * scratch repository whose origin is `address`, on a host that rewrites github.com to an address with a token.
   */
  function runLines(file: string, from: string, to: string, address: string, stubs: string, after = ''): string {
    const body = read(file);
    expect(body.indexOf(from), from).toBeGreaterThan(0);
    const lines = body.slice(body.indexOf(from), body.indexOf(to, body.indexOf(from)));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-address-'));
    try {
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_GLOBAL: path.join(root, '.gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
        REPO_DIR: path.join(root, 'repo'),
      };
      for (const args of [
        ['init', '-q', env.REPO_DIR],
        ['-C', env.REPO_DIR, 'config', 'remote.origin.url', address],
        ['config', '--global', 'url.https://x-access-token:ghs_HOST@github.com/.insteadOf', 'https://github.com/'],
      ]) {
        expect(spawnSync('git', args, { env }).status).toBe(0);
      }
      const script = `${stubs}\nf() {\n${lines}\n${after}\n}\nf`;
      const r = spawnSync('bash', ['-c', script], { env, encoding: 'utf8', cwd: root });
      return r.stdout + r.stderr;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it.each([
    'https://github.com/acme/fork.git',
    'https://x-access-token:ghs_OWN@github.com/acme/fork.git',
  ])('00-welcome.sh prints and stores the address the clone states, without a login (%s)', (address) => {
    const out = runLines(
      'scripts/setup/00-welcome.sh',
      'local remote_url',
      '# --- Legacy service cleanup ---',
      address,
      'error() { echo "$@"; }; success() { echo "$@"; }; set_state() { echo "state:$1=$2"; }',
    );
    expect(out).toContain('Repository: https://github.com/acme/fork.git');
    expect(out).toContain('state:repo_url=https://github.com/acme/fork.git\n');
    expect(out).toContain('state:owner_repo=acme/fork\n');
    expect(out).not.toContain('ghs_');
  });

  it.each([
    ['from the clone', '', 'https://x-access-token:ghs_OWN@github.com/acme/fork.git'],
    ['from the clone, rewritten by the host', '', 'https://github.com/acme/fork.git'],
    ['stored by an older run', 'https://x-access-token:ghs_STATE@github.com/acme/fork.git', 'https://github.com/x/y'],
  ])('07-deploy-dirs.sh clones from an address without a login (%s)', (_what, stored, address) => {
    const out = runLines(
      'scripts/setup/07-deploy-dirs.sh',
      'local repo_url',
      'git clone "$clean_url"',
      address,
      `get_state() { echo "${stored}"; }; info() { :; }; dir=x`,
      'echo "clone:$clean_url"; case "$repo_url" in *ghs_HOST*) echo "rewritten by the host" ;; esac',
    );
    expect(out).toBe('clone:https://github.com/acme/fork.git\n');
  });
});
