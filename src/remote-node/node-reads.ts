/**
 * RN-7 (#1538, .prd/42 §3 · §4, R9 · R21, D7) — the main side's reader of a node card's folder: its code changes (the
 * collect, `code-changes/service.ts`), its work branches and head commits (the PR reconcile), a file of it (the 변경점
 * file view) and the bytes of a file it sent to Slack (its artifacts). The node answers facts about its own folder
 * (`packages/soma-agent/src/node-reads.ts`); this side decides who may ask, before anything is sent:
 *
 * - the card is placed on a node that is registered and not deleted, and the card's owner is the node's owner — a
 *   node's facts are about its owner's own folders only, so another person's card is never read through it;
 * - the card's folder is strictly below the node's work root, and the query names it relative to that root — every
 *   path in a query is relative to the folder (no path of this host, no step out, nothing absolute);
 * - a checkout or a file asked for is inside the folder.
 *
 * RN-9 (#1540) — a card that works in a chosen checkout (`nodePlacement.checkout`) is read there: its folder here is the
 * checkout (its code changes, work branches, file view), each query names it as `checkout {root, path}` under a root the
 * node's owner still allows (`allowedRootOf` — none: the card is not read), and only an agent from
 * `NODE_CHECKOUT_AGENT_VERSION` on is asked; an artifact is read in the checkout or in the card's own folder (its
 * uploads).
 *
 * The answer is decoded strictly (`@soma/remote-node/node-reads`); an offline node is {@link NodeOfflineError}
 * ("노드 오프라인") — never an empty answer — and the node's refusal is {@link NodeReadRefusedError} with its reason.
 * Loaded only by the services, and only with both remote-node switches on (`services.ts`: `nodeCardReads`).
 */
import * as path from 'node:path';
import type { CheckoutInput, CheckoutRead, PrHead } from '@soma/remote-node/checkout-changes';
import type { Checkout } from '@soma/remote-node/checkout-dirs';
import { agentAtLeast, NODE_CHECKOUT_AGENT_VERSION, NODE_READS_AGENT_VERSION } from '@soma/remote-node/control-frames';
import { isNodeRelativePath } from '@soma/remote-node/frames';
import {
  decodeCheckoutDirsAnswer,
  decodeCheckoutReadAnswer,
  decodeCheckoutsAnswer,
  decodeContainsAnswer,
  encodeNodeReadQuery,
  MAX_NODE_FILE_BYTES,
  MAX_SKIP_COMMITS,
  type NodeReadCheckout,
  type NodeReadQuery,
} from '@soma/remote-node/node-reads';
import {
  assertNodePlacement,
  NodeOfflineError,
  type NodePlacement,
  NodeReadRefusedError,
  NodeReadsUnsupportedError,
} from '../agent-runtime/node-placement';
import type { NodeCardCollect } from '../code-changes/service';
import { NodeReadError } from './hub';
import { allowedRootOf } from './registry';

/** The most bytes the 변경점 file view asks a node for (a file larger is refused, said so). */
export const MAX_NODE_VIEW_BYTES = 1024 * 1024;

/** What the reader asks of the hub. */
export interface NodeReadHub {
  isOnline(nodeId: string): boolean;
  /** Whether the node's agent answers reads (review R1 of #1611); absent: as online. */
  answersReads?(nodeId: string): boolean;
  /** RN-9 — whether the node is online with an agent that works in checkouts (absent: none does). */
  worksInCheckouts?(nodeId: string): boolean;
  /** Review C1b — `authorize` runs when the frame is sent (a read that waited for a slot included): a throw, not sent. */
  read(
    nodeId: string,
    query: string,
    options?: { readonly maxBytes?: number; readonly authorize?: () => void },
  ): Promise<Buffer>;
}

/** What the reader reads of a node's registry row. */
export interface NodeReadRow {
  readonly owner: string;
  readonly workRoot: string;
  readonly revokedAt?: string;
  /** The agent version of the node's last hello (review R2 of #1611, G4). */
  readonly agentVersion?: string;
  /** RN-9 — the roots its owner allows a card's chosen checkout under. */
  readonly allowedRoots?: readonly string[];
}

/** A card as the reader sees it: its owner and its placement (a live session, or an archived one). */
export interface NodeCardLike {
  readonly ownerId?: string;
  readonly nodePlacement?: unknown;
}

/** One node card's reads. Paths in and out are the node's (the card's `workDir` and below), never this host's. */
export interface NodeCardReader {
  readonly nodeId: string;
  /** The card's folder on the node (its placement's `workDir`) — RN-9: its chosen checkout, when it has one. */
  readonly folder: string;
  online(): boolean;
  /**
   * Whether the node's agent answers reads: one from before RN-7 is never sent one (review R1 of #1611) — online by its
   * live hello, offline by the last hello its row keeps (review R2, G4); no hello kept: no.
   */
  answersReads(): boolean;
  /** The folder's checkouts (the folder itself included), as node paths. */
  listCheckoutDirs(): Promise<{ dirs: string[]; complete: boolean }>;
  /** One checkout read by the node with the shared reader; undefined when the folder holds none there. */
  checkoutChanges(input: CheckoutInput): Promise<CheckoutRead | undefined>;
  /** The folder's work branches on GitHub (the PR reconcile's question). */
  findCheckouts(): Promise<Checkout[]>;
  /** The same, with whether the node's scan read every folder (review R2 of #1611, G1). */
  workBranches(): Promise<{ checkouts: Checkout[]; complete: boolean }>;
  /** Whether the checkout at `dir` holds the commit `sha`. */
  containsCommit(dir: string, sha: string): Promise<boolean>;
  /** The bytes of `rel` (relative to the folder), at most `max`. */
  readFile(rel: string, max?: number): Promise<Buffer>;
  /**
   * R9 — the bytes of a file the card sent to Slack (its artifacts), by its node path; null when the file is not inside
   * the card's folder, or the node cannot give it (offline, refused, too large).
   */
  artifactBytes(filePath: string): Promise<Buffer | null>;
}

/** The reader of a card — or {@link NodeReadRefusedError} (thrown at once) for a card that may not be read. */
export type NodeCardReads = (card: NodeCardLike) => NodeCardReader;

export interface NodeCardReadsDeps {
  readonly hub: NodeReadHub;
  readonly nodes: (nodeId: string) => NodeReadRow | undefined;
}

const SHA = /^[0-9a-f]{40,64}$/;

/** `dir` relative to `folder` for a query: `.` for the folder itself, undefined for anything not inside it. */
function inside(folder: string, dir: string): string | undefined {
  if (typeof dir !== 'string' || !path.posix.isAbsolute(dir)) return undefined;
  const rel = path.posix.relative(folder, path.posix.normalize(dir));
  if (rel === '') return '.';
  return isNodeRelativePath(rel) ? rel : undefined;
}

/** A PR head as the query carries it: only the fields that are there and on their shape. */
function prHead(head: PrHead): PrHead {
  return {
    ...(typeof head.repo === 'string' && head.repo ? { repo: head.repo } : {}),
    ...(typeof head.headRepo === 'string' && head.headRepo ? { headRepo: head.headRepo } : {}),
    ...(typeof head.headSha === 'string' && SHA.test(head.headSha) ? { headSha: head.headSha } : {}),
  };
}

export function createNodeCardReads(deps: NodeCardReadsDeps): NodeCardReads {
  return (card) => {
    if (card?.nodePlacement === undefined || card.nodePlacement === null) {
      throw new NodeReadRefusedError('the card is not placed on a node');
    }
    let placement: NodePlacement;
    try {
      placement = assertNodePlacement(card.nodePlacement);
    } catch (error) {
      throw new NodeReadRefusedError((error as Error).message);
    }
    const nodeId = placement.nodeId;
    const row = deps.nodes(nodeId);
    if (!row || row.revokedAt !== undefined) throw new NodeReadRefusedError('the card’s node is not registered');
    // A personal node's facts are its owner's own: another person's card is never read through it (R16).
    if (!card.ownerId || row.owner !== card.ownerId) {
      throw new NodeReadRefusedError('the card is not its node owner’s');
    }
    const cardFolder = path.posix.normalize(placement.workDir);
    const relFolder = path.posix.isAbsolute(row.workRoot)
      ? path.posix.relative(path.posix.normalize(row.workRoot), cardFolder)
      : '';
    if (!isNodeRelativePath(relFolder)) {
      throw new NodeReadRefusedError('the card folder is not inside the node’s work root');
    }
    // RN-9 — a card in a chosen checkout is read there, under a root the node's owner still allows (else not at all).
    // Review C1: the root is resolved again for every query sent — a root removed after the reader was made (between
    // the checkout discovery and the changes read) stops the next read, nothing sent.
    const chosen = placement.checkout;
    const allowedCheckout = (): NodeReadCheckout | undefined => {
      if (chosen === undefined) return undefined;
      const now = deps.nodes(nodeId);
      if (!now || now.revokedAt !== undefined) throw new NodeReadRefusedError('the card’s node is not registered');
      if (now.owner !== card.ownerId) throw new NodeReadRefusedError('the card is not its node owner’s');
      const root = allowedRootOf(now, chosen);
      if (root === undefined) {
        throw new NodeReadRefusedError('the card’s checkout lies under no root its node’s owner allows any more');
      }
      return { root, path: chosen.path };
    };
    const checkout = allowedCheckout();
    const folder = checkout?.path ?? cardFolder;
    const scope = checkout !== undefined ? { checkout } : {};
    const nodePath = (rel: string) => (rel === '.' ? folder : path.posix.join(folder, rel));
    const checkoutOf = (dir: string) => {
      const rel = inside(folder, dir);
      if (rel === undefined) throw new NodeReadRefusedError('the checkout is not inside the card folder');
      return rel;
    };

    const ask = async (asked: NodeReadQuery, maxBytes?: number): Promise<Buffer> => {
      // Review C1 — a checkout query names the root allowed now (re-resolved here, per dispatch), or is not sent.
      let query = asked;
      if (asked.checkout !== undefined) {
        const now = allowedCheckout();
        if (now === undefined) throw new NodeReadRefusedError('the card has no chosen checkout');
        query = { ...asked, checkout: now };
      }
      const text = encodeNodeReadQuery(query);
      if (!deps.hub.isOnline(nodeId)) throw new NodeOfflineError();
      // RN-9 — a read of a checkout only to an agent that works in checkouts (an older one refuses the field).
      if (query.checkout !== undefined && deps.hub.worksInCheckouts?.(nodeId) !== true) {
        throw new NodeReadsUnsupportedError();
      }
      // Review C1b — authorized again when the frame is sent (a read that waits for a slot of the node's share): the
      // root named must still be the one allowed then, else the read is refused, not sent.
      const named = query.checkout;
      const authorize =
        named !== undefined
          ? () => {
              if (allowedCheckout()?.root !== named.root) {
                throw new NodeReadRefusedError('the card’s checkout root changed while the read waited');
              }
            }
          : undefined;
      try {
        return await deps.hub.read(nodeId, text, {
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(authorize ? { authorize } : {}),
        });
      } catch (error) {
        if (error instanceof NodeReadError && error.kind === 'offline') throw new NodeOfflineError();
        if (error instanceof NodeReadError && error.kind === 'unsupported') throw new NodeReadsUnsupportedError();
        if (error instanceof NodeReadError && error.kind === 'refused') throw new NodeReadRefusedError(error.message);
        throw error;
      }
    };

    return {
      nodeId,
      folder,
      online: () => deps.hub.isOnline(nodeId),
      answersReads: () => {
        const online = deps.hub.isOnline(nodeId);
        const reads = online
          ? (deps.hub.answersReads?.(nodeId) ?? true)
          : agentAtLeast(deps.nodes(nodeId)?.agentVersion ?? '', NODE_READS_AGENT_VERSION);
        if (!reads || checkout === undefined) return reads;
        // RN-9 — a checkout card's reads name its checkout: an agent from 0.4.0 on (live hello, else the row's last).
        return online
          ? deps.hub.worksInCheckouts?.(nodeId) === true
          : agentAtLeast(deps.nodes(nodeId)?.agentVersion ?? '', NODE_CHECKOUT_AGENT_VERSION);
      },
      async listCheckoutDirs() {
        const answer = decodeCheckoutDirsAnswer(await ask({ kind: 'checkout-dirs', folder: relFolder, ...scope }));
        return { dirs: answer.dirs.map(nodePath), complete: answer.complete };
      },
      async checkoutChanges(input) {
        const dir = checkoutOf(input.dir);
        const skip = input.commits ? [...input.commits.skip].filter((s) => SHA.test(s)).slice(-MAX_SKIP_COMMITS) : [];
        const heads = (input.prHeads ?? []).map(prHead).filter((h) => Object.keys(h).length > 0);
        const read = decodeCheckoutReadAnswer(
          await ask({
            kind: 'checkout-read',
            folder: relFolder,
            dir,
            ...scope,
            ...(input.sessionStartedAt !== undefined
              ? { startedAt: Math.max(0, Math.floor(input.sessionStartedAt)) }
              : {}),
            ...(input.commits ? { commits: { since: Math.max(0, Math.floor(input.commits.since)), skip } } : {}),
            ...(heads.length ? { prHeads: heads } : {}),
            ...(input.pulls?.length
              ? { pulls: input.pulls.map(({ id, url, repo, number }) => ({ id, url, repo, number })) }
              : {}),
          }),
        );
        if (!read) return undefined;
        // The collect's PR patch budget runs here: the node read the PRs whole (a callback does not cross the wire).
        if (input.trimPulls) for (const p of read.pulls ?? []) if (input.trimPulls(p.files)) p.patchesDropped = true;
        return read;
      },
      async workBranches() {
        const found = decodeCheckoutsAnswer(await ask({ kind: 'checkouts', folder: relFolder, ...scope }));
        return {
          checkouts: found.checkouts.map((c) => ({
            dir: nodePath(c.dir),
            owner: c.owner,
            name: c.name,
            branch: c.branch,
            sha: c.sha,
          })),
          complete: found.complete,
        };
      },
      async findCheckouts() {
        return (await this.workBranches()).checkouts;
      },
      async containsCommit(dir, sha) {
        const rel = checkoutOf(dir);
        return decodeContainsAnswer(await ask({ kind: 'contains', folder: relFolder, dir: rel, sha, ...scope }));
      },
      async readFile(rel, max = MAX_NODE_VIEW_BYTES) {
        if (typeof rel !== 'string' || !isNodeRelativePath(rel)) {
          throw new NodeReadRefusedError('the path is not inside the card folder');
        }
        return ask({ kind: 'file', folder: relFolder, path: rel, max, ...scope }, max);
      },
      async artifactBytes(filePath) {
        // RN-9 — in the checkout (where the CLI works) or in the card's own folder (its uploads).
        const inCheckout = checkout !== undefined ? inside(checkout.path, filePath) : undefined;
        const rel = inCheckout ?? inside(cardFolder, filePath);
        if (rel === undefined || rel === '.') return null;
        const query = { kind: 'file' as const, folder: relFolder, path: rel, max: MAX_NODE_FILE_BYTES };
        return ask(inCheckout !== undefined ? { ...query, ...scope } : query, MAX_NODE_FILE_BYTES).catch(() => null);
      },
    };
  };
}

/** The code-changes collect of a node card (`code-changes/service.ts`): its folder the one root, its node the reader. */
export function nodeCardCollect(reader: NodeCardReader): NodeCardCollect {
  return {
    folder: reader.folder,
    online: () => reader.online(),
    answersReads: () => reader.answersReads(),
    listCheckoutDirs: () => reader.listCheckoutDirs(),
    checkoutChanges: (input) => reader.checkoutChanges(input),
  };
}
