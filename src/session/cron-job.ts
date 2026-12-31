import type { SessionCronJob } from '../types';

/**
 * A `cronJob` stamp (SSOT 2026-10-23) read from untrusted storage — persisted
 * sessions, archives, sibling boards — or undefined when absent or malformed.
 */
export function sanitizeCronJob(raw: unknown): SessionCronJob | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { id, name } = raw as { id?: unknown; name?: unknown };
  if (typeof name !== 'string' || !name.trim()) return undefined;
  return typeof id === 'string' && id ? { id, name } : { name };
}

/** The job whose work goes on in a card (#1584), as read back; a damaged one is none. */
export function sanitizeCronWork(raw: unknown): { job: string; now: boolean } | undefined {
  const { job, now } = (raw ?? {}) as { job?: unknown; now?: unknown };
  return typeof job === 'string' && job ? { job, now: now === true } : undefined;
}
