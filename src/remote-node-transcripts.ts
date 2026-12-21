/**
 * RN-8 (#1539) — where the main host reads a card's conversation (its CLI transcript): the cost and usage readers and
 * the restart redelivery ask here. Not remote code: a slot the daemon fills with the node cards' mirror at boot, with
 * both remote-node switches on (`src/remote-node/conversation-mirror.ts`, loaded only then), and the one rule:
 *
 * - a main card (no `nodePlacement`): this host's own CLI folder, as always;
 * - a node card: its node's mirror on this host, only when proven complete (the node sealed the last turn that wrote
 *   it, and the bytes here are the sealed ones — checked in this process, N5) and holding the card's latest point (its
 *   context anchor — so a copy that turns run without a mirror left behind is not read); otherwise nothing is read
 *   here, with the reason. What is read is no longer than what was proven (N6).
 *
 * Without the mirror (a switch off) nothing changes: every card is read in this host's folder, as before RN-8 (a node
 * card's conversation is not there — nothing of it is found). With both switches on and a mirror that failed to start,
 * a node card is not read at all (`unavailableNodeCardMirror`, N9) — never this host's own file of the same session.
 *
 * (`NodeCardMirror` repeats the shape of `ConversationMirror` rather than importing its type: this module is loaded
 * with no switch on, and the golden reads every relative import of `src/remote-node/` from outside it as a load.)
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { decodeContextAnchor } from '@soma/slack/context-anchor';

/** One proven file: no byte past `size` is read; a new `start` means the copy began again from its first byte. */
export interface ProvenFile {
  readonly size: number;
  readonly start: string;
}

/** A node's proof of one session: complete (where, and each file), or why not. */
export type NodeCardProof =
  | { readonly complete: true; readonly configDir: string; readonly files: ReadonlyMap<string, ProvenFile> }
  | { readonly complete: false; readonly reason: string };

/** The node cards' mirror, as the readers see it (`ConversationMirror`). */
export interface NodeCardMirror {
  /** From the check made in this process (none yet: not proven). `holds`: an entry the copy must have. */
  proven(nodeId: string, sessionId: string, holds?: string): NodeCardProof;
  /** The same, once the check of the record is made. */
  prove(nodeId: string, sessionId: string, holds?: string): Promise<NodeCardProof>;
  /** Heard after a node turn's seal (or its lack) judged a session, or a check finished: readers read a proven one. */
  onSettled(listener: (nodeId: string, sessionId: string, complete: boolean) => void): void;
}

let mirror: NodeCardMirror | undefined;

/**
 * Review R2 of #1680 (L2) — the mirror's one project folder (`conversation-mirror.ts` keeps a node's copies in
 * `projects/node/`): a node card's transcript is read and forked from exactly `projects/node/<id>.jsonl`, never found by
 * a search across project folders (which takes the newest file of that id anywhere).
 */
export const MIRROR_PROJECT = 'node';

/** The daemon installs the mirror at boot (both switches on); undefined removes it (tests). */
export function setNodeCardMirror(next: NodeCardMirror | undefined): void {
  mirror = next;
}

/** N9 — the mirror the daemon installs when both switches are on and the real one failed to start: nothing proven. */
export function unavailableNodeCardMirror(reason: string): NodeCardMirror {
  const proof: NodeCardProof = { complete: false, reason };
  return { proven: () => proof, prove: async () => proof, onSettled: () => undefined };
}

/** Where a card's conversation is read: this host's CLI folder, a node's proven mirror (a CLI config folder), or not. */
export type TranscriptSource =
  | { readonly kind: 'main' }
  | { readonly kind: 'mirror'; readonly configDir: string; readonly files: ReadonlyMap<string, ProvenFile> }
  | { readonly kind: 'unavailable'; readonly reason: string };

interface CardLike {
  readonly nodePlacement?: unknown;
  readonly sessionId?: string;
  readonly contextAnchor?: string;
}

/** The node card's question to the mirror, or the answer when there is none to ask. */
function question(
  card: CardLike | undefined,
  sessionId: string | undefined,
): { nodeId: string; sessionId: string; holds?: string } | TranscriptSource {
  const placement = card?.nodePlacement as { readonly nodeId?: unknown } | null | undefined;
  // A main card — or any card while the mirror is not installed (a switch off): this host's folder, as before RN-8.
  if (placement === undefined || placement === null || !mirror) return { kind: 'main' };
  if (typeof placement.nodeId !== 'string' || !sessionId) {
    return { kind: 'unavailable', reason: 'the card has no conversation on its node yet' };
  }
  const anchor = decodeContextAnchor(card?.contextAnchor);
  const holds = anchor && anchor.sid === sessionId ? anchor.uuid : undefined;
  return { nodeId: placement.nodeId, sessionId, ...(holds ? { holds } : {}) };
}

function sourceOf(proof: NodeCardProof): TranscriptSource {
  return proof.complete
    ? { kind: 'mirror', configDir: proof.configDir, files: proof.files }
    : { kind: 'unavailable', reason: proof.reason };
}

/** Where to read the conversation `sessionId` (default: the card's current one) of `card`, from the checks made. */
export function transcriptSourceOf(card: CardLike | undefined, sessionId = card?.sessionId): TranscriptSource {
  const q = question(card, sessionId);
  if ('kind' in q) return q;
  return sourceOf((mirror as NodeCardMirror).proven(q.nodeId, q.sessionId, q.holds));
}

/** {@link transcriptSourceOf}, once the mirror checked the record (a copy after a restart is checked before a read). */
export async function transcriptSourceOfAsync(
  card: CardLike | undefined,
  sessionId = card?.sessionId,
): Promise<TranscriptSource> {
  const q = question(card, sessionId);
  if ('kind' in q) return q;
  return sourceOf(await (mirror as NodeCardMirror).prove(q.nodeId, q.sessionId, q.holds));
}

/**
 * The card's transcript text through `read` (`readTranscriptText`: a session id and, for a node card, the mirror's
 * config folder and the proven size — no byte past it), or undefined when it is not read here.
 */
export function readCardTranscript(
  card: CardLike | undefined,
  read: (sessionId: string, configDir?: string, limitBytes?: number, project?: string) => string | undefined,
): string | undefined {
  const sessionId = card?.sessionId;
  if (!sessionId) return undefined;
  const source = transcriptSourceOf(card, sessionId);
  if (source.kind === 'unavailable') return undefined;
  if (source.kind === 'main') return read(sessionId);
  const proven = source.files.get(`${sessionId}.jsonl`);
  return proven ? read(sessionId, source.configDir, proven.size, MIRROR_PROJECT) : undefined;
}

/** A node's view of one session for the cost and usage readers (N6): its proven files, or null when not proven. */
export async function provenView(
  nodeId: string,
  sessionId: string,
): Promise<{ files: ReadonlyMap<string, ProvenFile> } | null> {
  if (!mirror) return null;
  const proof = await mirror.prove(nodeId, sessionId);
  return proof.complete ? { files: proof.files } : null;
}

/** RN-8b (#1626) — whether the node cards' mirror is on this host (both remote-node switches on). */
export function nodeCardMirrorInstalled(): boolean {
  return mirror !== undefined;
}

/**
 * RN-8b (#1626, A50) — the one sentence a node card's feature that reads its conversation (rewind, restore) answers
 * while the node's copy is not proven: never read, never a success. The mirror's own reason follows it.
 */
export const NODE_CARD_MIRROR_UNPROVEN_TEXT = '노드 카드의 대화 미러가 아직 증명되지 않음';

/** {@link NODE_CARD_MIRROR_UNPROVEN_TEXT} with the mirror's reason. */
export function mirrorUnprovenText(reason: string): string {
  return `${NODE_CARD_MIRROR_UNPROVEN_TEXT} — ${reason}`;
}

/** RN-8b — thrown where a node card's conversation is asked for and its copy is not proven; its message is the answer. */
export class NodeCardMirrorUnprovenError extends Error {
  constructor(readonly reason: string) {
    super(mirrorUnprovenText(reason));
    this.name = 'NodeCardMirrorUnprovenError';
  }
}

/**
 * RN-8b — what a feature that reads a card's conversation (rewind, restore, the summary fork) may read:
 * - `readable`: a main card's in this host's folder, as always — or a node card's proven copy (its transcript only, no
 *   byte past the proven size);
 * - `unsupported`: a node card on a host with no mirror (a remote-node switch off) — the feature answers as before RN-8b;
 * - `unproven`: a node card whose copy is not proven, with the mirror's reason — nothing is read, nothing succeeds.
 */
export type CardTranscriptAccess =
  | { readonly kind: 'readable'; readonly read: (sessionId: string) => string | undefined }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'unproven'; readonly reason: string };

/**
 * {@link CardTranscriptAccess} of `card`, once the mirror checked its record (a copy kept across a main restart is
 * checked before it is read — N5). `read` is `readTranscriptText` (a session id, and for a node card the mirror's
 * config folder and the proven size).
 */
export async function cardTranscriptAccess(
  card: CardLike | undefined,
  read: (sessionId: string, configDir?: string, limitBytes?: number, project?: string) => string | undefined,
): Promise<CardTranscriptAccess> {
  const placement = card?.nodePlacement;
  if (placement !== undefined && placement !== null && !mirror) return { kind: 'unsupported' };
  const asked = await askAsync(card);
  if (asked.source.kind === 'main') return { kind: 'readable', read: (sessionId) => read(sessionId) };
  const { source, q, of } = asked;
  if (source.kind === 'unavailable' || !q || !of) {
    return { kind: 'unproven', reason: source.kind === 'unavailable' ? source.reason : 'not proven' };
  }
  const own = card?.sessionId;
  return {
    kind: 'readable',
    read: (sessionId) => {
      const name = `${sessionId}.jsonl`;
      const proven = sessionId === own ? source.files.get(name) : undefined;
      if (!proven) return undefined;
      const text = read(sessionId, source.configDir, proven.size, MIRROR_PROJECT);
      // Review R1 of #1680 (K1) — the proof was taken before other work was awaited: a node turn that took the session
      // since then rewrites the copy. Checked right after the read (no await between): refused with the mirror's reason.
      const lost = proofLost(of.proven(q.nodeId, q.sessionId, q.holds), name, proven);
      if (lost) throw new NodeCardMirrorUnprovenError(lost);
      return text;
    },
  };
}

/** The proof of a node card's session, asked of the installed mirror, with the question to ask it again. */
async function askAsync(card: CardLike | undefined): Promise<{
  source: TranscriptSource;
  q?: { nodeId: string; sessionId: string; holds?: string };
  of?: NodeCardMirror;
}> {
  const q = question(card, card?.sessionId);
  if ('kind' in q) return { source: q };
  const of = mirror as NodeCardMirror;
  return { source: sourceOf(await of.prove(q.nodeId, q.sessionId, q.holds)), q, of };
}

/**
 * Review R1 of #1680 (K1) — why bytes read of `name` up to the proven size are no longer the proven copy's, or
 * undefined when they still are: the session is not proven now (a turn holds it, its last turn had no seal …), or the
 * copy was started again from its first byte (a new `start`) or is shorter. Appended and sealed again on the same
 * `start`, the proven prefix is unchanged: still the copy's.
 */
function proofLost(now: NodeCardProof, name: string, read: ProvenFile): string | undefined {
  if (!now.complete) return now.reason;
  const file = now.files.get(name);
  return !file || file.start !== read.start || file.size < read.size ? 'the copy changed while it was read' : undefined;
}

/**
 * RN-8b (#1626) — where the summary fork (`SummaryService.execute` → `dispatchOneShot` `resume` + `forkSession`) of a
 * card reads its conversation:
 * - `main`: this host's CLI folder, as before — a main card, and a node card on a host with no mirror;
 * - `staged`: a node card's proven transcript, copied (exactly the proven bytes, the copy opened without following a
 *   link) into a fresh CLI config folder of its own under the project folder of a fresh `cwd` — the CLI finds the
 *   resumed session there and writes its fork there, never into the mirror (its proof is its exact files) nor this
 *   host's own folder. `release` removes it all once the one query is over;
 * - `unproven`: a copy not proven (checked first: a main restart's copy too), or one that no longer holds the proven
 *   bytes — no fork, no summary.
 * Decision (`.prd/41` §RN-8b): the fork runs on the main host — a tool-less one-shot over the conversation, metered to
 * the owner as before — so it needs no node, no wire, and works with the node offline.
 */
export type NodeCardForkSource =
  | { readonly kind: 'main' }
  | { readonly kind: 'staged'; readonly configDir: string; readonly cwd: string; readonly release: () => void }
  | { readonly kind: 'unproven'; readonly reason: string };

/** The prefix of a staged fork's folder (in the OS's temp folder). */
const STAGE_PREFIX = 'soma-node-fork-';

/**
 * Review R1 of #1680 (K4) — how old a staged fork's folder must be before the boot sweep removes it: well past the
 * summary fork's own bound (60 s, `stream-executor`), so another instance on the same host forking now keeps its own.
 */
export const NODE_FORK_STAGE_STALE_MS = 10 * 60_000;

/**
 * Review R1 of #1680 (K4) — a main process that died during a node card's fork left its staged copy (a 0700 folder with
 * the proven transcript) behind; the daemon removes such leftovers at boot. Only entries of {@link STAGE_PREFIX} that
 * are real folders (never a link, never a file), this user's, and older than {@link NODE_FORK_STAGE_STALE_MS}. Never
 * throws; returns how many it removed. `stageRoot` · `now` · `uid` (tests).
 */
export function sweepStaleNodeForkStages(opts: { stageRoot?: string; now?: number; uid?: number } = {}): number {
  const root = opts.stageRoot ?? os.tmpdir();
  const now = opts.now ?? Date.now();
  const uid = opts.uid ?? process.getuid?.();
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(STAGE_PREFIX)) continue;
    const at = path.join(root, name);
    try {
      const st = fs.lstatSync(at);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (now - st.mtimeMs <= NODE_FORK_STAGE_STALE_MS) continue;
      fs.rmSync(at, { recursive: true, force: true });
      removed++;
    } catch {
      // Gone meanwhile, or not ours to remove: left as it is.
    }
  }
  return removed;
}

/** Bytes copied at a time when a proven transcript is staged for a fork. */
const STAGE_CHUNK_BYTES = 1024 * 1024;

/** {@link NodeCardForkSource} of `card`. `stageRoot` (tests): where the staged folders are made (default: the OS's). */
export async function nodeCardForkSource(
  card: CardLike | undefined,
  opts: { stageRoot?: string } = {},
): Promise<NodeCardForkSource> {
  const placement = card?.nodePlacement;
  if (placement === undefined || placement === null || !mirror) return { kind: 'main' };
  const { source, q, of } = await askAsync(card);
  if (source.kind === 'main') return { kind: 'main' };
  if (source.kind === 'unavailable' || !q || !of) {
    return { kind: 'unproven', reason: source.kind === 'unavailable' ? source.reason : 'not proven' };
  }
  const sessionId = card?.sessionId as string;
  const proven = source.files.get(`${sessionId}.jsonl`);
  // Review R2 of #1680 (L2) — exactly the proven file (a plain file, not a link), never a search.
  const from = path.join(source.configDir, 'projects', MIRROR_PROJECT, `${sessionId}.jsonl`);
  if (!proven || !isPlainFile(from)) {
    return { kind: 'unproven', reason: 'the proven copy holds no transcript of this session' };
  }
  const root = fs.mkdtempSync(path.join(opts.stageRoot ?? os.tmpdir(), STAGE_PREFIX));
  const release = () => fs.rmSync(root, { recursive: true, force: true });
  try {
    const cwd = path.join(root, 'cwd');
    fs.mkdirSync(cwd, { mode: 0o700 });
    const configDir = path.join(root, 'config');
    const project = path.join(configDir, 'projects', fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(project, { recursive: true, mode: 0o700 });
    await copyPrefix(from, path.join(project, `${sessionId}.jsonl`), proven.size);
    // Review R1 of #1680 (K1) — the copy took awaits: checked against the proof once it is staged (a node turn that
    // took the session meanwhile rewrites the copy). Not the proven bytes any more → no fork, with the reason.
    const lost = proofLost(await of.prove(q.nodeId, q.sessionId, q.holds), `${sessionId}.jsonl`, proven);
    if (lost) {
      release();
      return { kind: 'unproven', reason: lost };
    }
    return { kind: 'staged', configDir, cwd, release };
  } catch (error) {
    release();
    return { kind: 'unproven', reason: `the proven copy could not be staged (${(error as Error)?.message ?? error})` };
  }
}

function isPlainFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/** The first `size` bytes of `from` (opened without following a link) into a new `to`; fewer bytes there throw. */
async function copyPrefix(from: string, to: string, size: number): Promise<void> {
  const source = await fs.promises.open(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const target = await fs.promises.open(to, 'wx', 0o600);
    try {
      const buffer = Buffer.alloc(Math.min(STAGE_CHUNK_BYTES, Math.max(size, 1)));
      for (let at = 0; at < size; ) {
        const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, size - at), at);
        if (bytesRead === 0) throw new Error('the copy is shorter than what was proven');
        await target.write(buffer, 0, bytesRead);
        at += bytesRead;
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}
