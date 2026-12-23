import { CommandParser } from '../command-parser';
import type { CommandContext, CommandDependencies, CommandHandler, CommandResult } from './types';

/**
 * Handles /renew command - save context and generate handoff message
 * Creates a formatted message that can be copied to continue in a new session
 */
export class RenewHandler implements CommandHandler {
  constructor(private deps: CommandDependencies) {}

  canHandle(text: string): boolean {
    return CommandParser.isRenewCommand(text);
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const { channel, threadTs, text } = ctx;

    const sessionKey = this.deps.claudeHandler.getSessionKey(channel, threadTs);
    const session = this.deps.claudeHandler.getSession(channel, threadTs);

    // Extract user message after /renew command (e.g., "/renew PR 리뷰해줘" → "PR 리뷰해줘")
    const userMessage = text
      .trim()
      .replace(/^\/?\s*renew\s*/i, '')
      .trim();

    // Check if there's an active session
    if (!session || !session.sessionId) {
      // No session: `renew <instruction>` carries free-form text and there is
      // nothing to renew — decline so the router falls through to session init
      // with the full text (#1068, see CommandParser.GREEDY_FREEFORM_ROOTS).
      // Bare `renew` keeps the explicit hint.
      if (userMessage) {
        return { handled: false };
      }
      await this.deps.slackApi.postSystemMessage(
        channel,
        '💡 No active session to renew. Start a conversation first!',
        { threadTs },
      );
      return { handled: true };
    }

    // Check if a request is in progress
    if (this.deps.requestCoordinator.isRequestActive(sessionKey)) {
      await this.deps.slackApi.postSystemMessage(
        channel,
        '⚠️ Cannot renew while a request is in progress. Please wait for the current response to complete.',
        { threadTs },
      );
      return { handled: true };
    }

    // Check if already in renew process
    if (session.renewState) {
      await this.deps.slackApi.postSystemMessage(
        channel,
        '⚠️ Renew is already in progress. Please wait for it to complete.',
        { threadTs },
      );
      return { handled: true };
    }

    // Drop stale save payload before starting a new renew cycle.
    session.renewSaveResult = undefined;

    // Set renew state and save user message for after load
    session.renewState = 'pending_save';
    session.renewUserMessage = userMessage || undefined;

    await this.deps.slackApi.postSystemMessage(
      channel,
      userMessage
        ? `🔄 Saving context for handoff...\n_Load 후 지시사항: "${userMessage}"_`
        : '🔄 Saving context for handoff...',
      { threadTs },
    );

    // The prompt says itself what to write: the `save` command it used to call was removed in #634.
    // Tool-first strategy: SAVE_CONTEXT_RESULT command is preferred, JSON output is fallback only.
    const savePrompt = `Save this session's context, so that a new session can go on from it.

1. Write \`context.md\` in a new folder \`.claude/omc/tasks/save/<save-id>/\` under the working directory. \`<save-id>\` is the time now: \`date '+%Y%m%d_%H%M%S'\`.
2. The new session gets this file and nothing else of this conversation. Put into it:
   - the user's instructions that still hold, word for word; in the place of a credential write where it is kept
   - the goal, and what counts as done
   - what is done and how it was checked, what is deployed or still running, what is left, and the next step
   - decisions with their reasons, and what was tried and did not work
   - the branch, the PRs and issues with full URLs, the files changed, other paths that matter
   - open questions and blockers
3. Invoke model-command tool with the file content included:
   - tool: mcp__model-command__run
   - args: {
       "commandId": "SAVE_CONTEXT_RESULT",
       "params": {
         "result": {
           "success": true,
           "id": "<save-id>",
           "dir": "<full absolute path to save directory>",
           "files": [{"name": "context.md", "content": "<the content of context.md>"}]
         }
       }
     }
   IMPORTANT: "dir" must be an ABSOLUTE path (e.g., "/tmp/U123/session_xxx/.claude/omc/tasks/save/20260101_120000").
   IMPORTANT: "files" array MUST contain the actual content of context.md.
   Do NOT wrap it as {"save_result": ...} inside params.result.
4. If model-command tool is unavailable, output fallback JSON:
   {"save_result": {"success": true, "id": "...", "dir": "...", "files": [{"name": "context.md", "content": "..."}]}}

Do not skip step 3 when model-command tool is available.`;

    return { handled: true, continueWithPrompt: savePrompt };
  }
}
