/**
 * What a project's tasks used and made: tokens, pull requests, changed lines, files and published pages. Each task
 * keeps its own numbers in its record (`taskRecordOf`), so they stay when its session is gone; the project's are their
 * sum over the tasks the viewer sees.
 */

import { getArtifactStore } from '../conversation/artifacts';
import { Logger } from '../logger';
import type { SessionTokens } from '../task-turn/epic-cost';
import type { ConversationSession } from '../types';

const logger = new Logger('ProjectUsage');

/** What a task made. */
export interface TaskWork {
  /** Its pull requests' lines, by address: two tasks on one pull request made it once. */
  prs: { url: string; added: number; removed: number }[];
  /** The lines it changed that are in no pull request, committed or not. */
  added: number;
  removed: number;
  /** Files it put up, and pages it published. */
  files: number;
  pages: number;
}

export interface ProjectUsage {
  tokens: SessionTokens;
  prs: number;
  added: number;
  removed: number;
  files: number;
  pages: number;
}

const TOKEN_KEYS = ['input', 'output', 'cacheWrite', 'cacheRead'] as const;

/**
 * As the session stands now; what cannot be read counts as nothing. One that came back from its archive does not know
 * its code changes until its next turn has ended: until then they are as they were kept (`before`).
 */
export function taskWorkOf(
  session: Pick<ConversationSession, 'codeChanges' | 'conversationId'>,
  before?: TaskWork,
): TaskWork {
  const changes = session.codeChanges;
  const prs = (changes?.prs ?? [])
    .filter((pr) => pr.state !== 'closed')
    .map(({ url, additions, deletions }) => ({ url, added: additions, removed: deletions }));
  const work: TaskWork = { prs, added: 0, removed: 0, files: 0, pages: 0 };
  if (!changes && before) Object.assign(work, { prs: before.prs, added: before.added, removed: before.removed });
  // A pull request holds the commits it was made of; what is in the folder beside it is most often the same work.
  if (changes && !prs.length) {
    for (const layer of [changes.layers.committed, changes.layers.uncommitted]) {
      work.added += layer.additions;
      work.removed += layer.deletions;
    }
  }
  if (!session.conversationId) return work;
  try {
    const seen = new Set<string>();
    for (const artifact of getArtifactStore().list(session.conversationId)) {
      const key = artifact.key || artifact.id;
      if (seen.has(key)) continue;
      seen.add(key);
      if (artifact.kind === 'link') work.pages += 1;
      else work.files += 1;
    }
  } catch (error) {
    logger.warn('A project task’s files were not counted', { conversationId: session.conversationId, error });
  }
  return work;
}

/** What two cards of one thread made. A pull request both worked on is counted once, by the sum (`usageOf`). */
export function workOfBoth(a: TaskWork | undefined, b: TaskWork | undefined): TaskWork | undefined {
  if (!a || !b) return a ?? b;
  return {
    prs: [...b.prs, ...a.prs],
    added: a.added + b.added,
    removed: a.removed + b.removed,
    files: a.files + b.files,
    pages: a.pages + b.pages,
  };
}

export function usageOf(
  tasks: readonly { tokens?: SessionTokens; work?: TaskWork; links: readonly { kind: string; url: string }[] }[],
): ProjectUsage {
  const tokens: SessionTokens = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  const lines = new Map<string, { added: number; removed: number }>();
  const pulls = new Set<string>();
  const usage: ProjectUsage = { tokens, prs: 0, added: 0, removed: 0, files: 0, pages: 0 };
  for (const { tokens: used, work, links } of tasks) {
    for (const key of TOKEN_KEYS) tokens[key] += used?.[key] ?? 0;
    for (const link of links) if (link.kind === 'pr') pulls.add(link.url);
    if (!work) continue;
    for (const { url, added, removed } of work.prs) {
      pulls.add(url);
      lines.set(url, { added, removed });
    }
    usage.added += work.added;
    usage.removed += work.removed;
    usage.files += work.files;
    usage.pages += work.pages;
  }
  for (const { added, removed } of lines.values()) {
    usage.added += added;
    usage.removed += removed;
  }
  usage.prs = pulls.size;
  return usage;
}
