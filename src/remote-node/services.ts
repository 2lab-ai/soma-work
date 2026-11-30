/**
 * The main side's remote-node services (#1529), one set per data directory: the registration tokens, the node
 * registry, the connection hub and the audit ledger — and (#1531) the turn tokens, the git credentials with their
 * ledger, and the node-turn port. The routes and the `agent install` command share the daemon's set
 * (`getRemoteNodeServices`), which exists only once the registration switch is on and something loaded it.
 *
 * A node's deletion revokes its turn tokens and its git tokens (the hub's `onNodeRevoked`); a start of the services
 * revokes every git token the ledger still holds as live (`gitTokensSwept`). The node-turn port is the test harness's
 * until RN-5: nothing in production hands it to the options builder.
 */

import { getClaudeChildProcessRegistry } from '../agent-runtime/claude-child-process-registry';
import type { NodeTurnsPort } from '../agent-runtime/node-placement';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { appendRemoteNodeAudit, type RemoteNodeAuditRecord } from './audit';
import { GitCredentials, type GitTokenAuthority, githubAppTokenAuthority } from './git-credentials';
import { type HubLimits, type HubTiming, RemoteNodeHub } from './hub';
import { createNodeTurns } from './node-turns';
import { RegistrationTokens } from './registration-tokens';
import { RemoteNodeRegistry } from './registry';
import { TurnTokens } from './turn-tokens';

const logger = new Logger('RemoteNodes');

export interface RemoteNodeServices {
  readonly dataDir: string;
  readonly tokens: RegistrationTokens;
  readonly registry: RemoteNodeRegistry;
  readonly hub: RemoteNodeHub;
  /** The live turn tokens of node turns (#1531). */
  readonly turnTokens: TurnTokens;
  /** Node turns' git tokens and their ledger (#1531). */
  readonly gitCredentials: GitCredentials;
  /** The node-turn port (#1531) — the test harness hands it to the options builder; production does not (RN-5). */
  readonly nodeTurns: NodeTurnsPort;
  /** The start's revocation of git tokens a previous run left live: how many GitHub revoked. */
  readonly gitTokensSwept: Promise<number>;
  /** Append to the audit ledger; a ledger that cannot be written is logged, never thrown to the caller. */
  audit(record: RemoteNodeAuditRecord): boolean;
}

export interface RemoteNodeServicesOptions {
  readonly dataDir: string;
  readonly now?: () => number;
  readonly hub?: Partial<HubTiming>;
  readonly limits?: Partial<HubLimits>;
  /**
   * A node reported a turn's CLI session cleared (`turn-ended {cleared: true}`, C6). Default: release that session's
   * hold in the daemon's child registry (RN-1 `confirmRemoteExit` — an unconfirmed remote exit holds its session until
   * then; time never releases it).
   */
  readonly onTurnCleared?: (sessionKey: string, turnId: string) => void;
  /** GitHub for the git credentials (default: this host's GitHub App, built on first use). */
  readonly gitAuthority?: GitTokenAuthority;
  /** The models a node turn may call besides its own (default: the model catalog). */
  readonly llmModels?: () => readonly string[];
}

function releaseHeldSession(sessionKey: string, turnId: string): void {
  if (!getClaudeChildProcessRegistry().confirmRemoteExit(sessionKey, turnId)) {
    logger.info('A node cleared a turn the child registry was not holding', { sessionKey });
  }
}

export function createRemoteNodeServices(options: RemoteNodeServicesOptions): RemoteNodeServices {
  const now = options.now ?? Date.now;
  const audit = (record: RemoteNodeAuditRecord): boolean => {
    try {
      appendRemoteNodeAudit(record, options.dataDir, new Date(now()));
      return true;
    } catch (error) {
      logger.error('Remote node audit ledger could not be written', {
        action: record.action,
        code: (error as NodeJS.ErrnoException)?.code,
      });
      return false;
    }
  };
  const registry = new RemoteNodeRegistry({ dataDir: options.dataDir, now });
  const turnTokens = new TurnTokens();
  const gitCredentials = new GitCredentials({
    dataDir: options.dataDir,
    authority: options.gitAuthority ?? githubAppTokenAuthority(),
    isTurnLive: (binding) => turnTokens.isLive(binding),
    now,
  });
  const hub = new RemoteNodeHub({
    registry,
    audit,
    now,
    ...(options.hub ? { timing: options.hub } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    onTurnCleared: options.onTurnCleared ?? releaseHeldSession,
    // V2.4: a deleted node's turns lose their LLM path and their git tokens now.
    onNodeRevoked: (nodeId) => {
      turnTokens.revokeNode(nodeId);
      void gitCredentials
        .revokeNode(nodeId)
        .catch((error: Error) =>
          logger.error('Revoking a deleted node’s git tokens failed', { nodeId, error: error?.name }),
        );
    },
  });
  // No turn outlives the main side: what a previous run left live is revoked now (a failure is retried next start).
  const gitTokensSwept = gitCredentials.revokeLiveAtStartup().catch((error: Error) => {
    logger.error('The git token ledger could not be swept at start', { error: error?.name });
    return 0;
  });
  return {
    dataDir: options.dataDir,
    tokens: new RegistrationTokens({ dataDir: options.dataDir, now }),
    registry,
    hub,
    turnTokens,
    gitCredentials,
    nodeTurns: createNodeTurns({
      hub,
      tokens: turnTokens,
      git: gitCredentials,
      ...(options.llmModels ? { models: options.llmModels } : {}),
    }),
    gitTokensSwept,
    audit,
  };
}

let shared: RemoteNodeServices | undefined;

/** The daemon's services, on `DATA_DIR`. */
export function getRemoteNodeServices(): RemoteNodeServices {
  shared ??= createRemoteNodeServices({ dataDir: DATA_DIR });
  return shared;
}
