import { withinTime } from './pipeline/stream-executor-cleanup-helpers';
import { SharedLookup } from './shared-lookup';

/**
 * Slack names of the people who write to the bot, without asking Slack once per message.
 */
interface NameSource {
  getUserName(userId: string): Promise<string>;
}

const NAME_TTL_MS = 6 * 60 * 60 * 1000;
/** A turn never waits longer than this for a name; it goes on with the user id. */
const NAME_WAIT_MS = 5_000;

const names = new Map<string, { name: string; at: number }>();
const asking = new SharedLookup<string>();

/**
 * The user's display name. `known` is a name this host already keeps for them (their settings): it answers at
 * once, and Slack's current one is looked up for the next message.
 */
export async function resolveUserName(slackApi: NameSource, userId: string, known?: string): Promise<string> {
  const cached = names.get(userId);
  if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.name;
  const fresh = asking.ask(userId, () => lookUp(slackApi, userId));
  return cached?.name ?? (known || withinTime(fresh, NAME_WAIT_MS, userId));
}

/** Never rejects: a user nobody can name is their id. */
async function lookUp(slackApi: NameSource, userId: string): Promise<string> {
  try {
    const name = await slackApi.getUserName(userId);
    // The helper answers with the id when Slack did not answer: not a name to keep.
    if (name && name !== userId) names.set(userId, { name, at: Date.now() });
    return name || userId;
  } catch {
    return userId;
  }
}

/** Test seam. */
export function forgetUserNames(): void {
  names.clear();
  asking.clear();
}
