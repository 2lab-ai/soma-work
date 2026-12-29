/**
 * The messages that are on their way from the dashboard into a task's thread: their files go up, their echo is posted,
 * a goal is announced. None of that is a turn yet, and nobody may have signed them (a viewer token's go in as the task
 * owner's), so whoever wants a task at rest has to ask here too.
 */
const onTheWay = new Map<string, number>();

/** Runs `send`, which puts a message into the task's thread and ends with the turn it starts. */
export async function whileOnTheWay<T>(sessionKey: string, send: () => Promise<T>): Promise<T> {
  onTheWay.set(sessionKey, (onTheWay.get(sessionKey) ?? 0) + 1);
  try {
    return await send();
  } finally {
    const left = (onTheWay.get(sessionKey) ?? 1) - 1;
    if (left > 0) onTheWay.set(sessionKey, left);
    else onTheWay.delete(sessionKey);
  }
}

export const isMessageOnTheWay = (sessionKey: string): boolean => onTheWay.has(sessionKey);
