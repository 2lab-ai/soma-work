/**
 * One run per request id: a page that did not hear the answer (a dropped connection, a reload) sends the same request
 * again with the same id, and gets the first one's answer instead of a second run. A failed run is forgotten, so the
 * id may be tried again. Kept in memory for {@link TTL_MS} after the answer came.
 */

const TTL_MS = 10 * 60_000;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const isRequestId = (value: unknown): value is string => typeof value === 'string' && REQUEST_ID.test(value);

export type OncePerRequest = <T>(key: readonly string[], run: () => Promise<T>) => Promise<T>;

export function createOncePerRequest(now: () => number = Date.now): OncePerRequest {
  /** `at`: when the answer came. Not set while it runs: a run may take longer than answers are kept. */
  const answers = new Map<string, { answer: Promise<unknown>; at?: number }>();
  return <T>(parts: readonly string[], run: () => Promise<T>): Promise<T> => {
    for (const [key, { at }] of answers) if (at !== undefined && now() - at > TTL_MS) answers.delete(key);
    const key = JSON.stringify(parts);
    const known = answers.get(key);
    if (known) return known.answer as Promise<T>;
    const entry: { answer: Promise<unknown>; at?: number } = {
      answer: Promise.resolve()
        .then(run)
        .then(
          (value) => {
            entry.at = now();
            return value;
          },
          (error: unknown) => {
            answers.delete(key);
            throw error;
          },
        ),
    };
    answers.set(key, entry);
    return entry.answer as Promise<T>;
  };
}
