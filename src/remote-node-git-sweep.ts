/**
 * The start's sweep of node turns' git tokens (#1531; review round 1 of #1549, P1 ④) — run by the daemon at every
 * start, whatever the registration switch says.
 *
 * A node turn's GitHub token lives an hour unless revoked; no turn outlives the main side, so every token a previous
 * run left usable is revoked at the next start. That must not depend on `remoteNodes.registration`: an operator who
 * turns the switch off and restarts would otherwise leave them live. So the sweep reads the ledger only — apart from
 * the remote services, which load lazily behind the switch — and loads the ledger's code only when a ledger is on disk
 * (live file or `.bak`): a host that never ran a node turn loads nothing of the remote code.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The ledger of node turns' git tokens, in `DATA_DIR` (`src/remote-node/git-credentials.ts`). */
export const NODE_GIT_TOKEN_LEDGER_FILE = 'remote-node-git-tokens.json';

/** GitHub as the sweep uses it (the shape of `GitTokenAuthority`; named here so this module imports no remote code). */
export interface NodeGitSweepAuthority {
  mint(
    repo: { owner: string; name: string },
    permissions: Readonly<Record<string, 'read' | 'write'>>,
  ): Promise<{ token: string; expiresAt: number }>;
  revoke(token: string): Promise<void>;
}

export interface NodeGitSweepOptions {
  /** Default: this host's GitHub App. */
  readonly authority?: NodeGitSweepAuthority;
  /** The tokens issued at or before it are swept (default: now — the call is the start). */
  readonly startedAt?: number;
}

/**
 * Revoke what the ledger in `dataDir` still holds usable from before this start: what GitHub revoked and what it refused
 * (those stay pending and are tried again on a timer), and `unrecoverable` when neither ledger copy can be read.
 * Undefined when there is no ledger — nothing was loaded.
 */
export async function sweepNodeGitTokensAtStart(
  dataDir: string,
  options: NodeGitSweepOptions = {},
): Promise<{ revoked: number; pending: number; unrecoverable?: string } | undefined> {
  const startedAt = options.startedAt ?? Date.now();
  const file = path.join(dataDir, NODE_GIT_TOKEN_LEDGER_FILE);
  if (!fs.existsSync(file) && !fs.existsSync(`${file}.bak`)) return undefined;
  const { sweepGitTokenLedger } = await import('./remote-node/git-credentials');
  return sweepGitTokenLedger(dataDir, { ...options, startedAt });
}
