import type { JobOutput } from '@soma/mcp-server-slack-mcp';
import type { MessageEvent } from '@soma/slack/pipeline/types';
import * as path from 'path';
import { type CronJob, CronStorage } from 'somalib/cron/cron-storage';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { projectStopOf } from '../projects/crons';
import type { ConversationSession } from '../types';

const logger = new Logger('CronOutput');

type Turn = Pick<MessageEvent, 'user' | 'saidBy' | 'synthetic' | 'cron' | 'routeContext'>;
type Card = Pick<ConversationSession, 'ownerId' | 'cronJob' | 'cronWork'>;

/**
 * #1584 — the cron job whose work this turn does: only that turn reads and posts in the job's output channels. It goes
 * by what started the turn, never by the card alone, since a card takes other people's words too:
 * - the job's own fire;
 * - what goes on from it (`cronWork`): its goal's next turn, the host's word that what the card waited for is here, and
 *   the turn that was cut (a restart, a compaction, another task let go first) when that one did the job's work;
 * - its owner's own words in the card (`saidBy`), as when the job asked them something.
 * Anything else — a mail, a pr-watch message, a send nobody signed, another person — does no job's work.
 */
export function cronJobOfTurn(event: Turn, card: Card | undefined): string | undefined {
  const route = event.routeContext;
  if (route?.cronJobId) return route.cronJobId;
  if (event.synthetic) {
    if (route?.cronFire) return event.cron?.jobId || undefined;
    const work = card?.cronWork;
    // A cut turn goes on with what it was asked, be it a mail's words.
    if (route?.autoResume || route?.cardWake === 'turn') return work?.now ? work.job : undefined;
    return route?.goalContinuationSpent || route?.cardWake === 'work' ? work?.job : undefined;
  }
  const owner = card?.ownerId;
  if (!owner || event.saidBy !== owner || event.user !== owner || route?.hostTurn) return undefined;
  return card.cronWork?.job ?? card.cronJob?.id;
}

/**
 * Remember on the card whose work goes on there, and whether this very turn does it, for the turns that go on from it.
 * Someone else's instruction ends it: a goal it set would go on in turns that look like the job's. A host turn does not:
 * it is not the job's work, and the goal after it is still the job's.
 */
export function noteCronWork(event: Turn, card: Card): void {
  const job = cronJobOfTurn(event, card);
  const route = event.routeContext;
  if (job) card.cronWork = { job, now: true };
  else if (!(event.synthetic || route?.hostTurn) || route?.goalContinuation) card.cronWork = undefined;
  else if (card.cronWork) card.cronWork = { ...card.cronWork, now: false };
}

/**
 * What the job may do now, as its owner declared it; undefined: nothing. Asked at every call of a channel tool: the
 * owner may clear the list, delete the job, or its project may stop it while a turn runs. No channel declared answers
 * with an empty list, so the model can say what its owner has to type.
 */
export function jobOutputOf(
  jobId: string,
  speaker: string | undefined,
  jobs: () => CronJob[] = () => new CronStorage(path.join(DATA_DIR, 'cron-jobs.json')).getAll(),
): JobOutput | undefined {
  if (!speaker) return undefined;
  try {
    const job = jobs().find(({ id, owner }) => id === jobId && owner === speaker);
    if (!job || projectStopOf(job) !== undefined) return undefined;
    return { job: job.name, owner: job.owner, channels: job.outputChannels ?? [] };
  } catch (error) {
    logger.warn('The cron jobs could not be read; this turn posts to its own thread only', { error });
    return undefined;
  }
}
