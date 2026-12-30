/**
 * A cron fire met a slot that another turn had taken: nothing of it ran and nothing keeps it. Its scheduler does
 * (`CronScheduler`); any other host message is dropped there, as its sender expects.
 */
export class HostTurnNotTakenError extends Error {
  constructor(sessionKey: string) {
    super(`another turn holds ${sessionKey}: the host turn was not taken`);
    this.name = 'HostTurnNotTakenError';
  }
}
