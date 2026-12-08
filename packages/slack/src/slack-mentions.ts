/**
 * Break Slack's notifying control sequences (`<!channel>`, `<!here>`, `<!everyone>`,
 * `<!subteam^…>`, `<@U…>`) with a zero-width space so text quoting them never pings
 * anyone. Every visible character is kept; channel links (`<#C…>`) and URLs are left
 * as they are. Any other `<!…>` command (`<!date^…>`) shows as written.
 *
 * For host surfaces that re-post text which was already posted somewhere else: release
 * notes quoting commit messages, and the mirrors of the model's own text (the task list
 * built from its todos, the Executive Summary's TL;DR and document). A mention belongs
 * to the message that first carried it; a mirror must not ping the same people again.
 */
export function neutralizeSlackMentions(text: string): string {
  return text.replace(/<([!@])/g, '<\u200B$1');
}
