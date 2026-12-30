/**
 * The main side's remote-node services (#1529), one set per data directory: the registration tokens, the node
 * registry, the connection hub and the audit ledger — and (#1531) the turn tokens, the git credentials with their
 * ledger, and the node-turn port. The routes and the `agent install` command share the daemon's set
 * (`getRemoteNodeServices`), which exists only once the registration switch is on and something loaded it.
 *
 * A node's deletion kills its turn tokens at once (the hub's `onNodeRevoked`, before its connections end) and revokes
 * its git tokens through GitHub (`revokeNodeGitTokens` — the delete route waits for GitHub's answer and reports what is
 * still pending; the ledger retries those on its own). The services sweep nothing when they load: the start's sweep is
 * the daemon's, whatever the switch says (`src/remote-node-git-sweep.ts`) — a sweep here, loaded later, could revoke a
 * token a running turn holds. Production hands the node-turn port to the options builder only through the dispatch
 * gate (#1534, `src/remote-node-dispatch.ts`: `remoteNodes.dispatch` on, an admin's placement). Every node turn is
 * recorded in the audit ledger (`turn.start`: speaker, owner, node, session) before it starts, and a turn someone
 * other than the node's owner speaks in reaches the node only once the owner was told (`notifyOwner`, V5.6). The node
 * cards' processes (RN-6, #1537) are read from their nodes through each live turn (`nodeProcesses` — the dashboard's
 * node source, installed by the daemon with both switches on). A node card's folder is read from its node over the
 * control connection (RN-7, #1538 — `nodeCardReads`: its code changes, PR heads, files and artifacts), only with both
 * remote-node switches on.
 */

import { redactSecrets } from '@soma/common/logger';
import { getClaudeChildProcessRegistry } from '../agent-runtime/claude-child-process-registry';
import type { NodeTurnsPort } from '../agent-runtime/node-placement';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { noteNodeTurnLink, notifyNodeOwner } from '../remote-node-dispatch';
import type { NodeCheckouts, UserNodeDirectory } from '../remote-node-placement';
import { isNodeDispatchOn } from '../remote-nodes-config';
import { defaultAgentBundlePath, readAgentBundle } from './agent-bundle';
import { type AgentUpdateTiming, NodeAgentUpdates } from './agent-updates';
import { appendRemoteNodeAudit, type RemoteNodeAuditRecord } from './audit';
import type { ConversationMirror } from './conversation-mirror';
import { GitCredentials, type GitTokenAuthority, githubAppTokenAuthority, type RevokeOutcome } from './git-credentials';
import { type HubLimits, type HubTiming, RemoteNodeHub } from './hub';
import type { NodeProcessHost } from './node-processes';
import type { NodeCardReads } from './node-reads';
import { createNodeTurns, type NodeTurnNotice } from './node-turns';
import { RegistrationTokens } from './registration-tokens';
import { MAX_ALLOWED_ROOTS, NodeAllowedRootRefusedError, RemoteNodeRegistry } from './registry';
import { TurnTokens } from './turn-tokens';

const logger = new Logger('RemoteNodes');

/** RN-9 (review P3-3) — the words when a root change cannot be put on the audit ledger (and so is not made). */
const AUDIT_REFUSED_TEXT = '감사 기록을 남기지 못해 허용 루트를 바꾸지 않았습니다 — 잠시 뒤 다시 해 보세요';

export interface RemoteNodeServices {
  readonly dataDir: string;
  readonly tokens: RegistrationTokens;
  readonly registry: RemoteNodeRegistry;
  readonly hub: RemoteNodeHub;
  /** The live turn tokens of node turns (#1531). */
  readonly turnTokens: TurnTokens;
  /** Node turns' git tokens and their ledger (#1531). */
  readonly gitCredentials: GitCredentials;
  /** The node-turn port (#1531) — production hands it to the options builder only through the dispatch gate (#1534). */
  readonly nodeTurns: NodeTurnsPort;
  /**
   * Revoke a deleted node's git tokens through GitHub: resolves once GitHub answered for each — what it revoked, and
   * what it refused (kept `revoke_pending` and retried on a timer). Rejects when the ledger cannot be read.
   */
  revokeNodeGitTokens(nodeId: string): Promise<RevokeOutcome>;
  /** Append to the audit ledger; a ledger that cannot be written is logged, never thrown to the caller. */
  audit(record: RemoteNodeAuditRecord): boolean;
  /**
   * #1535 (RN-3) — the nodes as the user surfaces see them (the registry and the hub, synchronously): the daemon installs
   * it with both switches on (`setUserNodeDirectory`).
   */
  readonly userNodes: UserNodeDirectory;
  /**
   * RN-8 (#1539) — the node cards' conversation mirror: loaded once, when first asked (the daemon asks at boot), and
   * only with both remote-node switches on — undefined otherwise, its module never loaded. From then on the node-turn
   * port asks a mirroring node's spawns for it.
   */
  readonly conversationMirror: () => Promise<ConversationMirror | undefined>;
  /**
   * RN-7 (#1538) — the reader of a node card's folder on its node (its code changes, PR heads, files, artifacts), over
   * the control connection, turn or no turn. Only with both remote-node switches on: undefined with `dispatch` off (the
   * web server builds the services with registration alone — a switch off changes nothing), and its module is loaded
   * only then, when it is first asked for.
   */
  readonly nodeCardReads: () => Promise<NodeCardReads | undefined>;
  /**
   * RN-6 (#1537) — the node cards' processes, read from their nodes through each live turn (the 프로세스 tab, the card's
   * badge, pause and resume): the dashboard's node source. Its 5-second rounds run once `start()`ed. Only with both
   * remote-node switches on: undefined with `dispatch` off (the web server builds the services with registration
   * alone), and its module is loaded only then — when it is first asked for (one host for the services).
   */
  readonly nodeProcesses: () => Promise<NodeProcessHost | undefined>;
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
  /** How long the main side waits for a node's answer to its own `rpc` calls (tests; default 60 s). */
  readonly nodeRpcTimeoutMs?: number;
  /** #1534 (V5.6) — tell a node's owner of a turn someone else started (default: the daemon's, `notifyNodeOwner`). */
  readonly notifyOwner?: (notice: NodeTurnNotice) => Promise<void>;
  /**
   * The dispatch switch (default: this host's `remoteNodes`, `isNodeDispatchOn`) — RN-6's node process source, RN-7's
   * node card reads and RN-8's conversation mirror need it.
   */
  readonly dispatch?: boolean;
  /**
   * RN-10a (#1675) — the agent bundle whose version nodes are offered (default the runtime root's
   * `dist/agent/soma-agent.mjs`, the one the routes serve).
   */
  readonly agentBundlePath?: string;
  /** RN-10a — the update offers' waits (tests). */
  readonly agentUpdateTiming?: Partial<AgentUpdateTiming>;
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
  // RN-10a (#1675) — a node whose agent is older than the bundle served here is offered it (registration alone is enough:
  // the hub is up whenever nodes can connect). The version is the one the served bytes name.
  const agentBundlePath = options.agentBundlePath ?? defaultAgentBundlePath();
  const updates = new NodeAgentUpdates({
    served: () => {
      const bundle = readAgentBundle(agentBundlePath);
      return bundle?.version ? { version: bundle.version, sha256: bundle.sha256, size: bundle.size } : undefined;
    },
    audit,
    now,
    ...(options.agentUpdateTiming ? { timing: options.agentUpdateTiming } : {}),
  });
  const hub = new RemoteNodeHub({
    registry,
    audit,
    now,
    updates,
    ...(options.hub ? { timing: options.hub } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    onTurnCleared: options.onTurnCleared ?? releaseHeldSession,
    // V2.4: a deleted node's turns lose their LLM path now — and with it any new git token (issued only while the turn
    // token lives). The tokens already given are revoked through GitHub by the delete (`revokeNodeGitTokens`).
    onNodeRevoked: (nodeId) => turnTokens.revokeNode(nodeId),
    // The node's control `turn-ended` is the turn's first end signal when its data connection outlives it.
    onTurnEnded: (nodeId, sessionKey, turnId) => nodeTurns.endTurn({ nodeId, sessionKey, turnId }),
    // RN-10b (#1676) — a node turn's connection dropped or came back: the card and the thread show it (the daemon
    // installs who, only with dispatch on).
    onTurnLink: (_nodeId, sessionKey, _turnId, event, windowMs) => noteNodeTurnLink(sessionKey, event, windowMs),
  });
  // RN-8 — only with both switches on, loaded lazily (golden: `services.node-mirror.test.ts`).
  let mirror: ConversationMirror | undefined;
  let mirrorLoad: Promise<ConversationMirror | undefined> | undefined;
  const loadConversationMirror = (): Promise<ConversationMirror | undefined> => {
    if (!(options.dispatch ?? isNodeDispatchOn())) return Promise.resolve(undefined);
    mirrorLoad ??= import('./conversation-mirror').then(({ createConversationMirror }) => {
      mirror = createConversationMirror({ dataDir: options.dataDir });
      return mirror;
    });
    return mirrorLoad;
  };
  const nodeTurns = createNodeTurns({
    hub,
    // #1533 — the node's row: its work root (the card's folder goes relative to it) and the owner's sandbox switch.
    nodes: (id) => registry.get(id),
    tokens: turnTokens,
    git: gitCredentials,
    ...(options.llmModels ? { models: options.llmModels } : {}),
    ...(options.nodeRpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.nodeRpcTimeoutMs } : {}),
    notifyOwner: options.notifyOwner ?? notifyNodeOwner,
    // #1534 — every node turn on the record before it starts: who spoke, on whose node. Not written: not started.
    record: (turn) => {
      const kept = audit({
        action: 'turn.start',
        actor: turn.speaker,
        nodeId: turn.nodeId,
        owner: turn.owner,
        session: turn.sessionKey,
        reason: turn.ownerTurn ? 'owner-turn' : 'admin-turn',
      });
      if (!kept) throw new Error('the audit ledger could not be written');
    },
    // RN-8 — a mirroring node's spawns ask for the mirror once it is installed; the node is asked by its live hello.
    mirror: () => mirror,
    agentVersion: (id) => hub.agentVersionOf(id),
  });
  // RN-9 (#1540, D6) — a node's allowed roots and its cards' checkouts, judged on the node's facts (the judgment loaded
  // only when a user surface asks — both switches on — never with registration alone).
  const factsSource = {
    isOnline: (id: string) => hub.isOnline(id),
    worksInCheckouts: (id: string) => hub.worksInCheckouts(id),
    pathFacts: (id: string, params: Readonly<Record<string, string>>) => hub.pathFacts(id, params),
  };
  const ownersNode = (id: string, userId: string) => {
    const node = registry.get(id);
    if (!node || node.revokedAt !== undefined) return { ok: false as const, reason: '그런 노드가 등록부에 없습니다' };
    if (node.owner !== userId) {
      return {
        ok: false as const,
        reason: '허용 루트는 노드 주인만 정합니다 — 관리자도 남의 노드의 허용 루트는 바꾸지 못합니다',
      };
    }
    return { ok: true as const, node };
  };
  const rootRefusal = (error: unknown) => {
    if (!(error instanceof NodeAllowedRootRefusedError)) throw error;
    return {
      ok: false as const,
      reason: /at most/.test(error.message)
        ? `허용 루트는 노드마다 ${MAX_ALLOWED_ROOTS}개까지입니다 — 먼저 \`node root remove <경로>\`로 하나를 지우세요`
        : /not an allowed root/.test(error.message)
          ? '그 경로는 이 노드의 허용 루트가 아닙니다 (`node root`로 보기)'
          : '허용 루트를 바꾸지 못했습니다',
    };
  };
  const checkouts: NodeCheckouts = {
    works: (id) => hub.worksInCheckouts(id),
    addRoot: async (id, userId, root) => {
      const owned = ownersNode(id, userId);
      if (!owned.ok) return owned;
      const { judgeAllowedRoot } = await import('./node-checkouts');
      const verdict = await judgeAllowedRoot(factsSource, owned.node, root);
      if (!verdict.ok) return verdict;
      // Review P3-3 — the record first (what the registry would refuse is refused before it): a root nobody can trace
      // is not added.
      const roots = owned.node.allowedRoots ?? [];
      if (roots.includes(verdict.root)) return { ok: true, node: owned.node, root: verdict.root };
      if (roots.length >= MAX_ALLOWED_ROOTS) return rootRefusal(new NodeAllowedRootRefusedError('at most'));
      if (!audit({ action: 'node.root-add', actor: userId, nodeId: id, reason: verdict.root })) {
        return { ok: false, reason: AUDIT_REFUSED_TEXT };
      }
      try {
        const node = registry.addAllowedRoot(id, userId, verdict.root);
        return { ok: true, node, root: verdict.root };
      } catch (error) {
        return rootRefusal(error);
      }
    },
    removeRoot: (id, userId, root) => {
      const owned = ownersNode(id, userId);
      if (!owned.ok) return owned;
      if (!(owned.node.allowedRoots ?? []).includes(root)) {
        return rootRefusal(new NodeAllowedRootRefusedError('not an allowed root of the node'));
      }
      // Review P3-3 — the record first: a root nobody can trace is not taken back.
      if (!audit({ action: 'node.root-remove', actor: userId, nodeId: id, reason: root })) {
        return { ok: false, reason: AUDIT_REFUSED_TEXT };
      }
      try {
        const node = registry.removeAllowedRoot(id, userId, root);
        return { ok: true, node };
      } catch (error) {
        return rootRefusal(error);
      }
    },
    check: async (id, path) => {
      const node = registry.get(id);
      if (!node || node.revokedAt !== undefined) return { ok: false, reason: '그런 노드가 등록부에 없습니다' };
      const { judgeCheckout } = await import('./node-checkouts');
      return judgeCheckout(factsSource, node, path);
    },
    record: (entry) =>
      audit({
        action: 'card.checkout',
        actor: entry.actor,
        nodeId: entry.nodeId,
        session: entry.session,
        reason: entry.path ?? 'reset',
      }),
  };
  // RN-7 — only with both switches on: with dispatch off no card runs on a node, and the module is never loaded
  // (golden: `services.node-reads.test.ts`).
  let nodeCardReads: Promise<NodeCardReads> | undefined;
  const loadNodeCardReads = async (): Promise<NodeCardReads | undefined> => {
    if (!(options.dispatch ?? isNodeDispatchOn())) return undefined;
    nodeCardReads ??= import('./node-reads').then(({ createNodeCardReads }) =>
      createNodeCardReads({ hub, nodes: (id) => registry.get(id) }),
    );
    return nodeCardReads;
  };
  // RN-6 — only with both switches on: with dispatch off no card runs on a node, nothing is installed and the module is
  // never loaded (golden: `services.node-processes.test.ts`).
  let nodeProcessHost: Promise<NodeProcessHost> | undefined;
  const nodeProcesses = async (): Promise<NodeProcessHost | undefined> => {
    if (!(options.dispatch ?? isNodeDispatchOn())) return undefined;
    nodeProcessHost ??= import('./node-processes').then(
      ({ NodeProcessHost }) =>
        new NodeProcessHost({
          callers: () => nodeTurns.liveCallers(),
          // An agent before 0.1.1 ends a turn's channel on `processes`: never ask it (the turn would fail).
          answers: (id) => hub.answersProcesses(id),
          nodeName: (id) => registry.get(id)?.name,
          redact: (text) => String(redactSecrets(text)),
          now,
          logger,
        }),
    );
    return nodeProcessHost;
  };
  return {
    dataDir: options.dataDir,
    tokens: new RegistrationTokens({ dataDir: options.dataDir, now }),
    registry,
    hub,
    turnTokens,
    gitCredentials,
    nodeTurns,
    revokeNodeGitTokens: (nodeId) => gitCredentials.revokeNode(nodeId),
    audit,
    userNodes: {
      get: (id) => registry.get(id),
      ownedBy: (userId) =>
        registry
          .active()
          .filter((n) => n.owner === userId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
      isOnline: (id) => hub.isOnline(id),
      // RN-10a (A52) — no turn on an agent below the protocol floor.
      takesTurns: (id) => hub.takesTurns(id),
      updating: (id, within) => hub.updating(id, within),
      leftBehind: (sessionKey, id) => hub.leftBehindOf(sessionKey, id),
      releaseLeftBehind: (sessionKey) => hub.leftBehindOf(sessionKey, undefined, true),
      setSandbox: (id, userId, off) => registry.setSandbox(id, userId, { off }),
      checkouts,
    },
    nodeCardReads: loadNodeCardReads,
    nodeProcesses,
    conversationMirror: loadConversationMirror,
  };
}

let shared: RemoteNodeServices | undefined;

/** The daemon's services, on `DATA_DIR`. */
export function getRemoteNodeServices(): RemoteNodeServices {
  shared ??= createRemoteNodeServices({ dataDir: DATA_DIR });
  return shared;
}
