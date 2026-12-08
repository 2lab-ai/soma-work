/**
 * RN-9 (#1540, D6 · A51, .prd/42 V9.1) — the main side's judgment, when an owner allows a root (`node root add`, the
 * settings 노드 tab) or a card's owner chooses its checkout (`node folder`), on facts the node answers now (RN-5's
 * `path-facts`, asked on the control connection — `RemoteNodeHub.pathFacts`), never this host's disk (D7: the node
 * answers facts, the main side judges).
 *
 * - An allowed root: a folder whose real path is the path given — no link in it (the stored value is that real path) —
 *   and none of the places no card works in: not `/`, not the home or above it, not the agent's home (above, at or inside
 *   it), not overlapping the node's work root either way (the cards' own folders).
 * - A checkout: inside one of the node's allowed roots (the deepest that holds it), a folder whose real path is itself —
 *   no link on its way from the root — the top of a git checkout whose git folder lies inside it (a linked worktree or a
 *   submodule keeps it elsewhere, where a sandboxed turn could never commit); the root still its own real path and still
 *   none of those places.
 *
 * The node checks the checkout again on its own disk at every spawn (`packages/soma-agent/src/checkout.ts`) — what is
 * judged here is the choice, not a promise for later. An offline node, or one whose agent is older than 0.4.0, is not
 * asked at all; one that does not answer in time, or answers incompletely, is a refusal (never a guess).
 *
 * Loaded only by the services, when a user surface asks (both remote-node switches on): never with one switch alone.
 */

import { checkoutGitProblem } from '@soma/remote-node/checkout-git';
import { isCanonicalNodePath } from '@soma/remote-node/frames';
import {
  decodePathFactsAnswer,
  encodePathFactsQuery,
  type PathFact,
  type PathFactsAnswer,
  type PathFactsQuery,
} from '@soma/remote-node/path-facts';
import {
  protectedLeftOf,
  protectedPlaceOf,
  protectedPlacesOf,
  protectedTargetOf,
} from '@soma/remote-node/protected-places';
import { Logger } from '../logger';

const logger = new Logger('RemoteNodeCheckouts');

/** What the judgment asks of the node services (the hub). */
export interface NodeFactsSource {
  isOnline(nodeId: string): boolean;
  /** Online, with an agent from 0.4.0 on. */
  worksInCheckouts(nodeId: string): boolean;
  /** RN-5's query as `rpc` params → the node's answer params (rejects when there is none). */
  pathFacts(nodeId: string, params: Readonly<Record<string, string>>): Promise<Record<string, string>>;
}

/** The node as its registry row says. */
export interface CheckoutNode {
  readonly id: string;
  readonly workRoot: string;
  readonly allowedRoots?: readonly string[];
  /** The platform the node registered (`process.platform`): checkouts only on `darwin` for now (review R3 R6). */
  readonly os?: string;
}

export type RootVerdict =
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly reason: string };
export type CheckoutVerdict =
  | { readonly ok: true; readonly checkout: { readonly root: string; readonly path: string } }
  | { readonly ok: false; readonly reason: string };

/** The words when the node's agent is older than the checkouts (it would not take the questions). */
export const UPDATE_AGENT_TEXT =
  '이 노드의 에이전트는 체크아웃 고르기보다 오래됐습니다 — 그 맥에서 설치 줄(`agent install`)을 다시 실행해 에이전트를 업데이트하세요';
const OFFLINE_TEXT = '노드가 오프라인입니다 — 켜진 뒤 다시 해 보세요';
const NO_ANSWER_TEXT = '노드가 경로 사실을 답하지 않았습니다 — 잠시 뒤 다시 해 보세요';
const INCOMPLETE_TEXT = '노드의 답이 불완전합니다 — 그대로 판단하지 않았습니다. 잠시 뒤 다시 해 보세요';
/**
 * Review R3 R6 — checkouts work on macOS nodes for now: that its sandbox refuses replacing a checkout's `.git` is
 * measured there only (a real-CLI run); until a Linux measurement exists no other node gets one.
 */
export const MAC_ONLY_TEXT = '체크아웃은 아직 macOS 노드에서만 고릅니다 (checkouts work on macOS nodes for now)';
const PATH_RULE_TEXT = '노드의 절대 경로로 씁니다 — `/`로 시작하고 `.` · `..` · 빈 단계 없이 (`~`는 쓰지 않습니다)';

/** `text` as a canonical absolute node path (trailing slashes dropped), or undefined. */
export function nodePathOf(text: string): string | undefined {
  const trimmed = (text ?? '').trim();
  const stripped = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
  return stripped !== '' && isCanonicalNodePath(stripped) ? stripped : undefined;
}

/** `inner` is `outer` or below it (both canonical absolute). */
export function isWithinNodePath(outer: string, inner: string): boolean {
  if (outer === '/') return true;
  return inner === outer || inner.startsWith(`${outer}/`);
}

/** Why the node cannot be asked now, or undefined. */
function unreachable(source: NodeFactsSource, nodeId: string): string | undefined {
  if (!source.isOnline(nodeId)) return OFFLINE_TEXT;
  if (!source.worksInCheckouts(nodeId)) return UPDATE_AGENT_TEXT;
  return undefined;
}

/** One round of questions, read against what was asked — or the words for why there is no answer. */
async function ask(
  source: NodeFactsSource,
  nodeId: string,
  query: PathFactsQuery,
): Promise<{ readonly facts: PathFactsAnswer } | { readonly reason: string }> {
  let result: Record<string, string>;
  try {
    result = await source.pathFacts(nodeId, encodePathFactsQuery(query));
  } catch (error) {
    const kind = (error as { kind?: unknown } | null)?.kind;
    logger.info('A node did not answer its path facts', { nodeId, kind, error: (error as Error)?.message });
    return { reason: kind === 'unsupported' ? UPDATE_AGENT_TEXT : kind === 'offline' ? OFFLINE_TEXT : NO_ANSWER_TEXT };
  }
  try {
    return { facts: decodePathFactsAnswer(result, query) };
  } catch (error) {
    logger.warn('A node answered its path facts incompletely', { nodeId, error: (error as Error)?.message });
    return { reason: INCOMPLETE_TEXT };
  }
}

/** `p` as asked and, when it reads, as the node's file system spells it. */
function spellingsOf(p: string, fact: PathFact | undefined): string[] {
  const real = fact && typeof fact.real === 'string' ? fact.real : undefined;
  return real && real !== p ? [p, real] : [p];
}

/**
 * Why `p` (a `what`) is not a folder whose real path is itself, or undefined: a link on its way — `p` itself a link, or
 * a step above it — names the real path to use instead.
 */
function folderProblem(p: string, fact: PathFact | undefined, what: string): string | undefined {
  if (!fact) return INCOMPLETE_TEXT;
  if (typeof fact.real === 'string' && fact.real !== p) {
    return `${what} \`${p}\`의 실제 경로는 \`${fact.real}\`입니다 — 길에 링크가 있습니다. 링크 없는 실제 경로를 쓰세요`;
  }
  if ('error' in fact.lstat) {
    return fact.lstat.error === 'ENOENT'
      ? `${what} \`${p}\`가 노드에 없습니다`
      : `${what} \`${p}\`를 노드가 읽지 못했습니다 (${fact.lstat.error})`;
  }
  if (fact.lstat.kind === 'symlink') return `${what} \`${p}\`는 링크입니다 — 링크 없는 실제 경로를 쓰세요`;
  if (fact.lstat.kind !== 'directory') return `${what} \`${p}\`는 폴더가 아닙니다`;
  if (typeof fact.real !== 'string') return `${what} \`${p}\`의 실제 경로를 노드가 답하지 못했습니다`;
  return undefined;
}

/** The places no allowed root may be or overlap, as the node spells them. */
interface ClosedPlaces {
  readonly homes: readonly string[];
  readonly agentHomes: readonly string[];
  readonly workRoots: readonly string[];
}

/** Why `root` is no place to allow (or to keep allowing), or undefined. */
function rootPlaceProblem(root: string, places: ClosedPlaces): string | undefined {
  if (root === '/') return '`/`는 허용 루트가 될 수 없습니다';
  if (places.homes.some((home) => isWithinNodePath(root, home))) {
    return `허용 루트 \`${root}\`는 홈 폴더이거나 그 위입니다 — 그 아래의 폴더(예: \`~/src\`의 실제 경로)를 허용하세요`;
  }
  // Review K7 — a place the node runs or trusts outside the sandbox (startup files, launch folders, logins).
  const protectedPlace = protectedPlaceOf(root, protectedPlacesOf(places.homes));
  if (protectedPlace) {
    return `허용 루트 \`${root}\`는 노드가 샌드박스 밖에서 돌리거나 믿는 시작 · 자격 파일 자리(\`${protectedPlace}\`)이거나 그것을 품거나 그 안입니다`;
  }
  if (places.agentHomes.some((agent) => isWithinNodePath(root, agent) || isWithinNodePath(agent, root))) {
    return `허용 루트 \`${root}\`는 노드 에이전트의 홈과 겹칩니다 (그 위 · 그 자체 · 그 안)`;
  }
  if (places.workRoots.some((work) => isWithinNodePath(root, work) || isWithinNodePath(work, root))) {
    return `허용 루트 \`${root}\`는 노드의 작업 루트와 겹칩니다 — 카드 폴더가 있는 곳은 허용 루트가 될 수 없습니다`;
  }
  return undefined;
}

/**
 * RN-9 (review K7') — `p` against where the node's startup and credential places lead through links (the node names
 * those near `p`): a root inside one, a checkout holding or inside one (an rc file linked into a dotfiles checkout).
 */
function linkedPlaceProblem(p: string, facts: PathFactsAnswer, kind: 'root' | 'checkout'): string | undefined {
  const targets = facts.protectedLinks;
  if (!targets || !facts.protectedUnseen) return INCOMPLETE_TEXT;
  // Review R3 R5 — a protected place the node could not walk in full may hold a link to anywhere.
  const unseen = facts.protectedUnseen[0];
  if (unseen !== undefined) {
    return `노드가 시작 · 자격 파일 자리 \`${unseen}\`를 다 살펴보지 못했습니다(3단계 · 2048개 · 2초 안에) — 그 안의 링크가 어디로 가는지 몰라 고르지 않습니다. 그 폴더를 줄이고 다시 해 보세요`;
  }
  const what = kind === 'root' ? '허용 루트' : '체크아웃';
  // Review R6 N2 — a folder a `..` on their way leaves, strictly inside `p`: a turn there swaps it for a link.
  if (!facts.protectedLeft) return INCOMPLETE_TEXT;
  const left = protectedLeftOf(p, facts.protectedLeft);
  if (left) {
    return `${what} \`${p}\`는 노드의 시작 · 자격 파일 자리가 링크로 가는 길에 \`..\`로 지나는 폴더(\`${left}\`)를 품습니다 — 턴이 그 폴더를 링크로 바꾸면 그 자리가 다른 곳을 가리킵니다`;
  }
  const target = protectedTargetOf(p, targets, kind);
  if (!target) return undefined;
  return `${what} \`${p}\`는 노드의 시작 · 자격 파일 자리가 링크로 가리키는 곳(\`${target}\`)${kind === 'root' ? '의 안' : '을 품거나 그 안'}입니다 — 턴이 쓰면 샌드박스 밖에서 돌거나 믿어집니다`;
}

/**
 * The closed places on this answer: its home (as asked in a second round, for its real path), the agent home's
 * spellings, the work root as registered and as it really is. Or why there is no answer.
 */
async function closedPlaces(
  source: NodeFactsSource,
  node: CheckoutNode,
  facts: PathFactsAnswer,
): Promise<{ readonly places: ClosedPlaces } | { readonly reason: string }> {
  const home = facts.home;
  if (home === undefined || !facts.agent) return { reason: INCOMPLETE_TEXT };
  const second = await ask(source, node.id, { paths: [home] });
  if ('reason' in second) return second;
  const workRoot = nodePathOf(node.workRoot);
  return {
    places: {
      homes: spellingsOf(home, second.facts.paths.get(home)),
      agentHomes: facts.agent.home,
      workRoots: workRoot ? spellingsOf(workRoot, facts.paths.get(workRoot)) : [],
    },
  };
}

/**
 * The questions of a first round: `paths` (and the registered work root, when it is a node path), home, agent home —
 * and the protected places' links near `near`, with the folders a `..` on their way leaves strictly inside `root`.
 */
function firstRound(
  node: CheckoutNode,
  paths: readonly string[],
  near: string,
  root: string,
  git?: string,
): PathFactsQuery {
  const workRoot = nodePathOf(node.workRoot);
  const asked = [...new Set([...paths, ...(workRoot ? [workRoot] : [])])];
  // A checkout (git asked) is judged against where the node runs programs from too (review K4).
  // … and on its git setup (review K8'): what git there runs outside the sandbox.
  return {
    paths: asked,
    ...(git !== undefined ? { git, programs: true, gitSetup: git, programLinks: git } : {}),
    // Review K7' — and where the node's startup and credential places lead through links, near the root or checkout.
    protectedLinks: near,
    // Review R7 P1 — across the whole root: one strictly inside it refuses the root, wherever the checkout is.
    protectedLeftIn: root,
    home: true,
    agent: true,
  };
}

/** RN-9 (D6-a) — may `given` be allowed as a root of `node`? Its real path when it may. */
export async function judgeAllowedRoot(
  source: NodeFactsSource,
  node: CheckoutNode,
  given: string,
): Promise<RootVerdict> {
  const root = nodePathOf(given);
  if (!root) return { ok: false, reason: `허용 루트는 ${PATH_RULE_TEXT}` };
  if (root === '/') return { ok: false, reason: '`/`는 허용 루트가 될 수 없습니다' };
  const why = unreachable(source, node.id);
  if (why) return { ok: false, reason: why };
  const first = await ask(source, node.id, firstRound(node, [root], root, root));
  if ('reason' in first) return { ok: false, reason: first.reason };
  const problem = folderProblem(root, first.facts.paths.get(root), '허용 루트');
  if (problem) return { ok: false, reason: problem };
  const closed = await closedPlaces(source, node, first.facts);
  if ('reason' in closed) return { ok: false, reason: closed.reason };
  const place = rootPlaceProblem(root, closed.places);
  if (place) return { ok: false, reason: place };
  const linked = linkedPlaceProblem(root, first.facts, 'root');
  if (linked) return { ok: false, reason: linked };
  return { ok: true, root };
}

/** RN-9 (D6-b) — may `given` be the checkout of a card on `node`? The checkout (with its allowed root) when it may. */
export async function judgeCheckout(
  source: NodeFactsSource,
  node: CheckoutNode,
  given: string,
): Promise<CheckoutVerdict> {
  const folder = nodePathOf(given);
  if (!folder || folder === '/') return { ok: false, reason: `체크아웃은 ${PATH_RULE_TEXT}` };
  // Review R3 R6 — a node that is not a Mac (or names no platform) is not asked at all.
  if (node.os !== 'darwin') return { ok: false, reason: `${MAC_ONLY_TEXT} — 이 노드는 \`${node.os ?? '?'}\`입니다` };
  // The deepest allowed root that holds it (two roots may nest).
  const root = [...(node.allowedRoots ?? [])]
    .filter((candidate) => isWithinNodePath(candidate, folder))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) {
    return {
      ok: false,
      reason: `\`${folder}\`는 이 노드의 허용 루트 밖입니다 — 노드 주인이 \`node root add <경로>\`로 허용한 루트 안의 체크아웃만 고릅니다 (\`node root\`로 보기)`,
    };
  }
  const why = unreachable(source, node.id);
  if (why) return { ok: false, reason: why };
  const first = await ask(source, node.id, firstRound(node, [root, folder], folder, root, folder));
  if ('reason' in first) return { ok: false, reason: first.reason };
  const rootProblem = folderProblem(root, first.facts.paths.get(root), '허용 루트');
  if (rootProblem) return { ok: false, reason: `허용한 뒤로 바뀌었습니다 — ${rootProblem}` };
  const problem = folderProblem(folder, first.facts.paths.get(folder), '체크아웃');
  if (problem) return { ok: false, reason: problem };
  const git = first.facts.git;
  if (!git) return { ok: false, reason: INCOMPLETE_TEXT };
  if (git.repository === 'no') return { ok: false, reason: `\`${folder}\`는 git 체크아웃이 아닙니다` };
  if (git.repository === 'unknown') {
    return { ok: false, reason: `\`${folder}\`가 git 체크아웃인지 노드의 git이 답하지 못했습니다 (${git.reason})` };
  }
  if (git.top !== folder) {
    return { ok: false, reason: `\`${folder}\`는 git 체크아웃의 맨 위 폴더가 아닙니다 — 맨 위는 \`${git.top}\`입니다` };
  }
  if (!isWithinNodePath(folder, git.common) || git.common === folder) {
    return {
      ok: false,
      reason: `\`${folder}\`는 연결된 worktree나 하위 모듈입니다 — git 폴더(\`${git.common}\`)가 체크아웃 밖에 있어 카드가 커밋할 수 없습니다. 원래 체크아웃을 고르세요`,
    };
  }
  // Review K8' — git in the checkout runs nothing a turn can write: its git folder is exactly its own `.git`, no pointer
  // elsewhere, its hooks, fsmonitor and configuration files out of every place a turn on this node writes. The node
  // judges it again at every spawn.
  const setup = first.facts.gitSetup;
  if (!setup) return { ok: false, reason: INCOMPLETE_TEXT };
  const workRoot = nodePathOf(node.workRoot);
  const gitProblem = checkoutGitProblem(folder, setup, [...(node.allowedRoots ?? []), ...(workRoot ? [workRoot] : [])]);
  if (gitProblem) {
    return {
      ok: false,
      reason: `\`${folder}\`의 git 설정이 턴이 쓸 수 있는 것을 샌드박스 밖에서 돌리게 합니다 — ${gitProblem}. 그 설정을 고치거나 다른 체크아웃을 고르세요`,
    };
  }
  // Review K4 — the node runs programs from these outside the sandbox: a turn writing one (or a folder holding one)
  // would plant what runs there. The node's spawn refuses it too; the owner learns it now.
  const programs = first.facts.programs;
  if (!programs) return { ok: false, reason: INCOMPLETE_TEXT };
  // Review K4' — and where the programs of its PATH lead through links (the node names those near the checkout).
  const links = first.facts.programLinks;
  if (!links) return { ok: false, reason: INCOMPLETE_TEXT };
  const program = [...programs, ...links].find((p) => isWithinNodePath(folder, p) || isWithinNodePath(p, folder));
  if (program) {
    return {
      ok: false,
      reason: `\`${folder}\`에 노드가 샌드박스 밖에서 프로그램을 돌리는 폴더 \`${program}\`가 겹칩니다(그 안이거나 그것을 품습니다) — 그 폴더를 노드의 PATH에서 빼거나 다른 체크아웃을 고르세요`,
    };
  }
  const closed = await closedPlaces(source, node, first.facts);
  if ('reason' in closed) return { ok: false, reason: closed.reason };
  const place = rootPlaceProblem(root, closed.places);
  if (place) return { ok: false, reason: place };
  const linked = linkedPlaceProblem(root, first.facts, 'root') ?? linkedPlaceProblem(folder, first.facts, 'checkout');
  if (linked) return { ok: false, reason: linked };
  return { ok: true, checkout: { root, path: folder } };
}
