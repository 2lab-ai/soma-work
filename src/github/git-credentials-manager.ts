import { atomicWriteFile } from '@soma/common/atomic-write';
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Logger } from '../logger';
import { clearAgentGhConfigDir, writeAgentGhHosts } from './agent-gh-config';

const logger = new Logger('GitCredentialsManager');

/**
 * The one file git reads the bot's token from, in the home directory: git's own `key=value` answer, mode 0600. Next to
 * `~/.gitconfig` and with the same reach — a sandboxed shell reads it (`tenant-read-boundary.ts`), no session writes
 * it (`admin-sandbox-profile.ts`) — because an agent's `git push` runs in that shell. Not `~/.git-credentials`: every
 * sandbox closes that file, and it holds the person's logins to other hosts. Not under `DATA_DIR`: two deployments of
 * one user share one global git configuration, so the path in it is the same for both.
 */
export const GIT_TOKEN_FILE = '.soma-work-git-credential';

/**
 * What git runs to get the login for https://github.com. It lives in the configuration value itself, so every shell
 * that can start git has it. It only answers `get`: git also reports each login as good (`store`) or refused (`erase`),
 * and a helper that acts on those (git's own `store`) puts back the old token when a fetch ends after a refresh, loses
 * the entry on one 401 until the next refresh, and prints a lock error in a sandbox, where the file is read-only.
 *
 * Second choice, when the file cannot be read: the bot's own login in the `hosts.yml` of the shell's `GH_CONFIG_DIR`. A
 * deployment on this host from before the file does not open it to its sandboxes. Of that file only the two lines
 * directly under `github.com:` count, and only when they name the bot: a person's login, another host, or an account gh
 * lists but does not use is no answer.
 *
 * scripts/setup-git-auth.sh writes the same value; its test compares the two.
 */
export const GIT_CREDENTIAL_HELPER =
  `!f() { test "$1" = get || return 0; cat ~/${GIT_TOKEN_FILE} 2>/dev/null || ` +
  `awk '/^[^ ]/{h=($0=="github.com:");d=0;next} ` +
  `h{i=match($0,/[^ ]/);if(!d)d=i;if(i==d&&$1=="user:")u=$2;if(i==d&&$1=="oauth_token:")t=$2} ` +
  `END{if(u=="x-access-token"&&t~/^[A-Za-z0-9_.-]+$/)print "username=x-access-token\\npassword=" t}' ` +
  `"$GH_CONFIG_DIR/hosts.yml" 2>/dev/null; }; f`;

const GITHUB = 'credential.https://github.com';
/** Every key whose helpers git asks for github.com, as a git config pattern. */
const GITHUB_HELPER_KEYS = '^credential(\\.https://github\\.com/?)?\\.helper$';

// What an earlier version (and setup-git-auth.sh) left in the configuration: the token as the username, and an address
// with the token in place of https://github.com/ — every `git remote -v` printed it. Patterns valid in JavaScript and in
// git (POSIX). The length tells a token from the login of a managed user, which can start the same way (`ghs_acme`).
const TOKEN_FORM = '^(gh[oprsu]_[A-Za-z0-9._-]{20,}|github_pat_[A-Za-z0-9_]{20,}|v1\\.[0-9a-f]{40}|[0-9a-f]{40})$';
const OLD_LOGIN = '(x-access-token:[^@/]*|[^:@/]+:x-oauth-basic)@github\\.com';
const OLD_REWRITE_KEY = new RegExp(`^url\\.https://${OLD_LOGIN}/\\.insteadof$`);
const OLD_CREDENTIALS_LINE = new RegExp(`^https://${OLD_LOGIN}/?$`);

/**
 * git's credentials were written, the agents' gh `hosts.yml` was not: agent shells read the env token until a retry
 * writes it (#834 review).
 */
export class GhHostsWriteError extends Error {
  constructor(readonly reason: unknown) {
    super(`Failed to write the agent gh hosts.yml: ${(reason as Error)?.message ?? String(reason)}`);
    this.name = 'GhHostsWriteError';
  }
}

/** A `git` command that ended with an exit code other than 0. */
class GitExitError extends Error {
  constructor(
    readonly code: number | null,
    stderr: string,
  ) {
    // A key git names in its message can be an address with a login in it.
    super(`Git command failed with code ${code}: ${stderr.replace(/\/\/[^/\s]*@/g, '//***@')}`);
    this.name = 'GitExitError';
  }
}

/**
 * Gives git (and the agents' gh) the bot's GitHub token. git asks {@link GIT_CREDENTIAL_HELPER} for it; no address and
 * no configuration value holds it, so nothing git prints does either.
 */
export class GitCredentialsManager {
  private readonly home: string;

  /**
   * @param ghConfigDir a bot-owned gh config dir: every refresh writes the token's `hosts.yml` there and agent shells
   *   get it as `GH_CONFIG_DIR` (#834). Unset (a PAT setup), gh keeps reading the env.
   * @param host the home directory and the environment git runs with (tests: a scratch home).
   */
  constructor(
    private readonly ghConfigDir?: string,
    private readonly host: { home?: string; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.home = host.home ?? os.homedir();
  }

  /**
   * Hand git, the env and the agents' gh a new token. A refresh writes the token file and nothing else of git's. The
   * first one on a host also sets up the configuration, in an order where each step leaves a git that logs in: the
   * file, then the helper (git still uses the login in the old address), then the old username and address go.
   *
   * The configuration comes last, because it is what another program can block (a stale `.gitconfig.lock`) and the
   * token itself does not need it. A part that fails does not stop the others from getting the token; it is thrown at
   * the end, and the scheduler comes back for the rest.
   */
  async updateCredentials(token: string): Promise<void> {
    try {
      const cleanToken = token.trim();
      // Written into git's answer format, one line per value.
      if (!/^[A-Za-z0-9_.-]+$/.test(cleanToken)) throw new Error('refusing to write a malformed GitHub token');

      let fileError: unknown;
      try {
        // Renamed into place: a git that is reading the file has the whole old answer or the whole new one.
        atomicWriteFile(path.join(this.home, GIT_TOKEN_FILE), `username=x-access-token\npassword=${cleanToken}\n`);
      } catch (error) {
        fileError = error;
      }

      // Update environment variable for immediate use
      process.env.GITHUB_TOKEN = cleanToken;
      const ghError = await this.updateGhHosts(cleanToken);

      // Without the file the helper has no answer: the old configuration stays as it is.
      if (fileError) throw fileError;
      await this.useHelper();
      await this.removeOldUsername();
      await this.removeOldRewrites();
      this.removeOldCredentialsLine();
      // Last: a caller may take this one lightly, so it must mean that git is set up.
      if (ghError) throw ghError;

      logger.debug('Git credentials updated successfully with refreshed GitHub App token');
    } catch (error) {
      logger.error('Failed to update Git credentials:', error);
      throw error;
    }
  }

  /**
   * gh's credential for agent shells (#834): re-read by gh on every call, so it outlives the turn's env copy. A failed
   * write stops serving the dir — gh must not keep reading a token that will expire; new turns fall back to the token
   * just put in the env — and is returned as {@link GhHostsWriteError}, for the caller to throw once git has its token,
   * so the refresh scheduler retries the write.
   */
  private async updateGhHosts(token: string): Promise<GhHostsWriteError | undefined> {
    if (!this.ghConfigDir) return undefined;
    try {
      await writeAgentGhHosts(this.ghConfigDir, token);
      return undefined;
    } catch (error) {
      clearAgentGhConfigDir();
      const failure = new GhHostsWriteError(error);
      logger.warn(failure.message);
      return failure;
    }
  }

  /**
   * Make {@link GIT_CREDENTIAL_HELPER} the only helper git asks for github.com. An empty value first drops the ones
   * before it: a keychain or `gh` login would push as a person, and git also hands every good login to each helper on
   * the list, which would copy the token there. The person's helpers stay in the file and answer his other hosts.
   */
  private async useHelper(): Promise<void> {
    const helpers = (await this.configEntries(GITHUB_HELPER_KEYS)).map(({ value }) => value);
    const reset = helpers.lastIndexOf('');
    const asked = helpers.slice(reset + 1);
    if (reset >= 0 && asked.length > 0 && asked.every((helper) => helper === GIT_CREDENTIAL_HELPER)) return;

    // Two values that must take effect together: written under a name no address has, then renamed in one step.
    const pending = `credential.https://soma-work-${process.pid}-${randomBytes(4).toString('hex')}.invalid`;
    try {
      await this.git(['config', '--global', '--add', `${pending}.helper`, '']);
      await this.git(['config', '--global', '--add', `${pending}.helper`, GIT_CREDENTIAL_HELPER]);
      await this.git(['config', '--global', '--rename-section', pending, GITHUB]);
    } catch (error) {
      await this.git(['config', '--global', '--remove-section', pending]).catch(() => undefined);
      throw error;
    }
  }

  private async removeOldUsername(): Promise<void> {
    const set = await this.configEntries('^credential\\.https://github\\.com\\.username$');
    if (!set.some(({ value }) => value !== undefined && new RegExp(TOKEN_FORM).test(value))) return;
    await this.unset(`${GITHUB}.username`, TOKEN_FORM);
  }

  /** The person's own rewrites (ssh, other hosts, other addresses) are not of this form and stay. */
  private async removeOldRewrites(): Promise<void> {
    for (const { key, value } of await this.configEntries('^url\\.https://.*@github\\.com/\\.insteadof$')) {
      if (value !== 'https://github.com/' || !OLD_REWRITE_KEY.test(key)) continue;
      await this.unset(key, '^https://github\\.com/$');
    }
  }

  /**
   * Remove the values of `key` that match. Exit code 5, nothing to remove, is done too: another deployment of this user
   * can take the same value out between our read and our write.
   */
  private async unset(key: string, values: string): Promise<void> {
    try {
      await this.git(['config', '--global', '--unset-all', key, values]);
    } catch (error) {
      if (!(error instanceof GitExitError && error.code === 5)) throw error;
    }
  }

  /**
   * Take the token an earlier version wrote out of `~/.git-credentials`. Nothing reads that line any more, so a file
   * that cannot be changed does not hold up the refresh. When it is a link (a dotfiles folder), the token is in the file
   * it points to: that one is cleaned, and the link stays.
   */
  private removeOldCredentialsLine(): void {
    const file = path.join(this.home, '.git-credentials');
    try {
      if (!fs.existsSync(file)) return;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      const kept = lines.filter((line) => !OLD_CREDENTIALS_LINE.test(line));
      if (kept.length === lines.length) return;
      if (kept.every((line) => line === '') && !fs.lstatSync(file).isSymbolicLink()) fs.rmSync(file);
      else atomicWriteFile(fs.realpathSync(file), kept.join('\n'), { tightenExistingDir: false });
    } catch (error) {
      logger.warn('An old GitHub token could not be taken out of ~/.git-credentials', {
        error: (error as Error)?.message,
      });
    }
  }

  /** The entries of the global configuration whose key matches `pattern`, in file order. */
  private async configEntries(pattern: string): Promise<{ key: string; value: string | undefined }[]> {
    let out: string;
    try {
      out = await this.git(['config', '--global', '-z', '--get-regexp', pattern]);
    } catch (error) {
      // 1: no such key (or no configuration yet).
      if (error instanceof GitExitError && error.code === 1) return [];
      throw error;
    }
    return out
      .split('\0')
      .filter((entry) => entry !== '')
      .map((entry) => {
        const end = entry.indexOf('\n');
        return end < 0 ? { key: entry, value: undefined } : { key: entry.slice(0, end), value: entry.slice(end + 1) };
      });
  }

  /** Run git and return its output. */
  private async git(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const git = spawn('git', args, { env: { ...(this.host.env ?? process.env), HOME: this.home } });
      let stdout = '';
      let stderr = '';

      // Node's own error lists the arguments (`spawnargs`), and one of them can be a key with a token in it. First of the
      // listeners: a git that could not be started has no streams to listen to.
      git.on('error', (error: NodeJS.ErrnoException) => {
        reject(new Error(`git could not be started (${error.code ?? error.name})`));
      });

      git.stdout?.on('data', (data) => {
        stdout += data.toString();
      });

      git.stderr?.on('data', (data) => {
        stderr += data.toString();
      });

      git.on('close', (code) => {
        if (code === 0) resolve(stdout);
        else reject(new GitExitError(code, stderr));
      });
    });
  }
}
