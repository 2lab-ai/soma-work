/**
 * The main side's remote-node services (#1529), one set per data directory: the registration tokens, the node
 * registry, the connection hub and the audit ledger. The routes and the `agent install` command share the daemon's
 * set (`getRemoteNodeServices`), which exists only once the registration switch is on and something loaded it.
 */
import { getClaudeChildProcessRegistry } from '../agent-runtime/claude-child-process-registry';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { appendRemoteNodeAudit, type RemoteNodeAuditRecord } from './audit';
import { type HubLimits, type HubTiming, RemoteNodeHub } from './hub';
import { RegistrationTokens } from './registration-tokens';
import { RemoteNodeRegistry } from './registry';

const logger = new Logger('RemoteNodes');

export interface RemoteNodeServices {
  readonly dataDir: string;
  readonly tokens: RegistrationTokens;
  readonly registry: RemoteNodeRegistry;
  readonly hub: RemoteNodeHub;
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
  return {
    dataDir: options.dataDir,
    tokens: new RegistrationTokens({ dataDir: options.dataDir, now }),
    registry,
    hub: new RemoteNodeHub({
      registry,
      audit,
      now,
      ...(options.hub ? { timing: options.hub } : {}),
      ...(options.limits ? { limits: options.limits } : {}),
      onTurnCleared: options.onTurnCleared ?? releaseHeldSession,
    }),
    audit,
  };
}

let shared: RemoteNodeServices | undefined;

/** The daemon's services, on `DATA_DIR`. */
export function getRemoteNodeServices(): RemoteNodeServices {
  shared ??= createRemoteNodeServices({ dataDir: DATA_DIR });
  return shared;
}
