import type { JobOutput } from '@soma/mcp-server-slack-mcp';
import * as path from 'path';
import { type CronJob, CronStorage } from 'somalib/cron/cron-storage';
import { DATA_DIR } from '../env-paths';
import { Logger } from '../logger';
import type { ConversationSession } from '../types';

const logger = new Logger('CronOutput');

/**
 * #1584 — the output channels of a turn: those of the cron job whose thread this is (its fire opened it, or it runs
 * there), while the job's owner speaks. The jobs file says what is declared now, not the thread. Undefined: not a job's
 * turn. A job with nothing declared answers with no channel, so the model can say what its owner has to type.
 */
export function jobOutputOf(
  session: Pick<ConversationSession, 'cronJob' | 'channelId' | 'threadTs'> | undefined,
  speaker: string | undefined,
  jobs: () => CronJob[] = () => new CronStorage(path.join(DATA_DIR, 'cron-jobs.json')).getAll(),
): JobOutput | undefined {
  if (!session || !speaker) return undefined;
  const stamp = session.cronJob;
  const here = (job: CronJob): boolean =>
    (!!stamp && (stamp.id ? stamp.id === job.id : stamp.name === job.name)) ||
    (!!job.threadTs && job.threadTs === session.threadTs && job.channel === session.channelId);
  try {
    const own = jobs().filter((job) => job.owner === speaker && here(job));
    if (own.length === 0) return undefined;
    return {
      job: own[0].name,
      owner: speaker,
      channels: [...new Set(own.flatMap((job) => job.outputChannels ?? []))],
    };
  } catch (error) {
    logger.warn('The cron jobs could not be read; this turn posts to its own thread only', { error });
    return undefined;
  }
}
