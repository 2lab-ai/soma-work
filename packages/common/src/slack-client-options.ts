/**
 * What every Slack client of the bot is made with. When a request does not get through, the client's error carries the
 * whole HTTP request by default, the bot's token in its headers and body — and an error is logged, printed when the
 * process dies of it, or passed on. Without the request it still says what failed and why.
 */
export const SLACK_CLIENT_OPTIONS = { attachOriginalToWebAPIRequestError: false } as const;
