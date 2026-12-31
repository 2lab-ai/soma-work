import type { JobOutput } from '@soma/mcp-server-slack-mcp';
import type { MessageEvent } from '@soma/slack/pipeline/types';
import * as path from 'path';
import { type CronJob, CronStorage, outputChannelsOf } from 'somalib/cron/cron-storage';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import { projectStopOf } from '../projects/crons';
import type { ConversationSession } from '../types';

const logger = new Logger('CronOutput');

type Turn = Pick<MessageEvent, 'user' | 'saidBy' | 'synthetic' | 'cron' | 'routeContext'>;
type Card = Pick<ConversationSession, 'ownerId' | 'cronJob' | 'cronWork' | 'goal'>;

/**
 * #1584 — the cron job whose work this turn does: only that turn reads and posts in the job's output channels. It goes
 * by what started the turn, never by the card alone, since a card takes other people's words too:
 * - the job's own fire;
 * - its owner's own words in the card (`saidBy`), as when the job asked them something;
 * - what goes on from these: a turn of the card's goal, when the owner's words made that goal; the host's word that what
 *   the job's own turn left the card waiting for is here; and the turn that was cut (a restart, a compaction, another
 *   task let go first), when that one did the job's work.
 * Anything else — a mail, a pr-watch message, a send nobody signed, another person — does no job's work. It does not end
 * it either: the turns after it are what they are.
 */
export function cronJobOfTurn(event: Turn, card: Card | undefined): string | undefined {
  const route = event.routeContext;
  if (route?.cronJobId) return route.cronJobId;
  // A request that did not reach its turn is brought again (#1768): it says itself whose work it is. The card's last
  // turn may have been another one.
  if (route?.undelivered) return undefined;
  if (event.synthetic && route?.cronFire) return event.cron?.jobId || undefined;
  if (!card || event.user !== card.ownerId) return undefined;
  const { cronWork: work, goal } = card;
  if (route?.autoResume || route?.cardWake === 'turn') return work?.now ? work.job : undefined;
  if (route?.cardWake === 'work') return work?.now || work?.left ? work.job : undefined;
  const ofGoal = route?.goalContinuation === true || (!!goal && route?.goalOpeningId === goal.goalId);
  const signer = ofGoal ? goal?.signedBy : event.saidBy;
  if (signer !== card.ownerId || (!ofGoal && (event.synthetic || route?.hostTurn))) return undefined;
  return work?.job ?? card.cronJob?.id;
}

/**
 * Remember on the card whose work goes on there and whether this very turn does it, for the turns that go on from it.
 * `waiting`: the card waits on the host (a lane, a hand-off) as this turn starts. When the job's own turn left it so, a
 * host turn in between (a pr-watch message) does not change whose wait it is; a person's instruction does.
 */
export function noteCronWork(event: Turn, card: Card, waiting: boolean): void {
  const job = cronJobOfTurn(event, card);
  const { cronWork: work } = card;
  if (job) card.cronWork = { job, now: true };
  else if (work) {
    const ofHost = event.synthetic === true || event.routeContext?.hostTurn === true;
    const left = ofHost && waiting && (work.now || work.left === true);
    card.cronWork = { job: work.job, now: false, ...(left ? { left: true } : {}) };
  }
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
    // The channels are the owner's to use, not of whoever last worded the job (a viewer token, an admin).
    if (!job || job.editedByOther || projectStopOf(job) !== undefined) return undefined;
    return { id: job.id, job: job.name, owner: job.owner, channels: outputChannelsOf(job.outputChannels) ?? [] };
  } catch (error) {
    logger.warn('The cron jobs could not be read; this turn posts to its own thread only', { error });
    return undefined;
  }
}
