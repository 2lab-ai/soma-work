/**
 * The exit codes of `soma-agent` (#1528). launchd keeps the agent alive while its credentials exist, so a code says
 * why it stopped, not whether it comes back.
 */
export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
/** The main host deleted this node (`revoked`): every CLI ended, the credentials deleted. */
export const EXIT_REVOKED = 3;
export const EXIT_NOT_REGISTERED = 4;
/** Another agent already runs for this agent home. */
export const EXIT_ALREADY_RUNNING = 5;
