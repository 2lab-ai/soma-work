/**
 * The admin sandbox profile, and the write protection every model session gets
 * (env-access WU2, #1210 — `.prd/25-env-access-architecture.md` §0, §1).
 *
 * Admins run in a sandbox too, a wide one for the network: every domain, gh's TLS check through trustd,
 * local servers. Its files are a sandboxed session's like anyone's: it writes its work area and its own temp
 * directory, and reads only that and the code it runs (`tenant-read-boundary.ts`). What no model writes — admin or not, sandbox on or
 * off — is the deployment (its code, configuration and data: rewriting them runs the model's code as
 * the bot, outside any sandbox) and the files that something outside the sandbox later runs or trusts
 * (launch agents, shell startup files, ssh's authorized keys, git and CLI settings).
 *
 * Pure: callers pass the paths.
 */

import * as path from 'node:path';
import { DEV_DOMAIN_ALLOWLIST } from './dev-domain-allowlist';

/**
 * The permission rule that puts every domain on the sandbox's network allowlist (Claude Code
 * 2.1.186+). It also lets the WebFetch tool fetch any domain — admins could already.
 */
export const ADMIN_ALL_DOMAINS_RULE = 'WebFetch(domain:*)';

export interface AdminSandboxProfile {
  network: { allowedDomains: string[]; allowLocalBinding: true };
  /** macOS: trustd lookups, so gh and other Go tools can check TLS certificates in the sandbox. */
  enableWeakerNetworkIsolation: true;
  /** Added to `settings.permissions.allow`. */
  allowRules: string[];
}

/**
 * No home directory is writable, caches included: the bot runs code from them outside every sandbox
 * (the npm cache holds the MCP servers it starts with `npx -y`). Nor is a cache moved by environment:
 * the CLI's environment is also its MCP servers' (astra R2). A sandboxed install that must write a
 * cache names one the session can write itself (`npm install --cache /tmp/{uid}/npm`). Nor is the bot's
 * temp directory writable: every admin shared it, and the bot keeps its own files there.
 */
export function adminSandboxProfile(): AdminSandboxProfile {
  return {
    network: {
      allowedDomains: [...new Set([...DEV_DOMAIN_ALLOWLIST, 'localhost', '127.0.0.1'])],
      allowLocalBinding: true,
    },
    enableWeakerNetworkIsolation: true,
    allowRules: [ADMIN_ALL_DOMAINS_RULE],
  };
}

/** Files and directories under the home directory that run, or are trusted, outside the sandbox. */
const HOME_STARTUP_FILES = [
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.gitconfig',
  // The bot's GitHub login, which its git trusts (`src/github/git-credentials-manager.ts`).
  '.soma-work-git-credential',
  '.claude/settings.json',
  '.claude/settings.local.json',
];
const HOME_STARTUP_DIRS = ['Library/LaunchAgents', '.ssh', '.config/git', '.config/fish'];

/**
 * `Edit` deny rules (they cover Write and NotebookEdit, and the CLI merges their paths into the
 * sandbox `denyWrite`) for every protected root as a whole — the deployment's configuration
 * directory, the running code's root, the bot's own directory, the data and plugin directories, each
 * spelling of each — and the home directory's startup and trust files. No exception for a session
 * working inside a root: what it would write there is code or configuration the bot runs. Absolute
 * (`//`) rule paths.
 */
export function protectedWriteDenyRules(paths: { roots: readonly string[]; home: string }): string[] {
  const edit = (p: string) => `Edit(/${path.normalize(p)})`;
  const tree = (dir: string) => [edit(dir), `Edit(/${path.normalize(dir)}/**)`];
  return [
    ...new Set([
      ...paths.roots.flatMap(tree),
      ...HOME_STARTUP_FILES.map((file) => edit(path.join(paths.home, file))),
      ...HOME_STARTUP_DIRS.flatMap((dir) => tree(path.join(paths.home, dir))),
    ]),
  ];
}

/**
 * Credential files under the home directory: ssh keys, the gh login, cloud and registry logins. No model
 * reads them — host commands go through server-tools' `ssh_exec`, which runs outside the sandbox
 * (.prd/25-env-access-architecture.md §1). Not `~/.npmrc` (npm reads it to install) and not the
 * keychain files (the TLS check reads them; keychain items stay behind the keychain service).
 */
const CREDENTIAL_PATHS = [
  '.ssh',
  '.config/gh',
  '.config/gcloud',
  '.aws',
  '.azure',
  '.kube',
  '.docker/config.json',
  '.netrc',
  '.git-credentials',
  '.gnupg',
];

export function credentialPaths(home: string): string[] {
  return CREDENTIAL_PATHS.map((p) => path.join(home, p));
}

/** `Read` deny rules (they cover Grep and Glob) for {@link credentialPaths}, each path and what is under it. */
export function credentialReadDenyRules(home: string): string[] {
  return credentialPaths(home).flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`]);
}

/**
 * What a turn on a remote node does not read of the node's home, by `~` (review round 1 of #1564): this host does not name
 * that home, the node's CLI expands `~` to its own. The credential files, and the bot's own GitHub login — a node may
 * also run the bot. The bot's sessions there read that file because their git needs it (`tenant-read-boundary.ts`); a node
 * turn's git has a helper of its own (`turn-proxy.ts`), which clears every other one. `~/.gitconfig` is not closed: git
 * does not start without it, and it holds no token.
 */
export function nodeCredentialPaths(): string[] {
  return [...CREDENTIAL_PATHS, '.soma-work-git-credential'].map((p) => `~/${p}`);
}

/** The `Read` deny rules (they cover Grep and Glob) for {@link nodeCredentialPaths}. */
export function homeCredentialReadDenyRules(): string[] {
  return nodeCredentialPaths().flatMap((p) => [`Read(${p})`, `Read(${p}/**)`]);
}

/**
 * The sandbox is off only for an admin who turned it off, on a host whose operator allows that
 * (`SOMA_SANDBOX_OFF_ALLOWED`). Otherwise the setting is stored but the session stays sandboxed.
 */
export function isSandboxOffInEffect(input: {
  isAdmin: boolean;
  requested: boolean;
  hostAllows: boolean;
  /** An environment user (`env:<name>`) always runs without a sandbox: that is what it is for. */
  environmentUser?: boolean;
}): boolean {
  if (input.environmentUser) return true;
  return input.isAdmin && input.requested && input.hostAllows;
}
