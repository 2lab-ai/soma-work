import { buildOneShotOptions, runOneShotText } from '../agent-runtime';
import { auxModelFor } from '../agent-runtime/aux-model';
import { assertLlmuxAnswers } from '../auth/llmux-reachable';
import { buildQueryEnv } from '../auth/query-env-builder';
import { userTenantKey } from '../auth/user-tenant-key';
import { config } from '../config';
import { Logger } from '../logger';

const logger = new Logger('TitleGenerator');

/**
 * Generate a concise title for a conversation.
 * Returns null on failure (graceful degradation).
 *
 * `tenantUserId` = the user whose conversation it is: the call carries their own
 * llmux key (metered under their tenant); absent → the shared key.
 * The model is the `sonnet` aux tier of `mainModel` (the session's model), else
 * of that user's default model; `SUMMARY_MODEL` overrides it.
 */
export async function generateTitle(
  conversationContent: string,
  opts: { tenantUserId?: string; mainModel?: string } = {},
): Promise<string | null> {
  const truncated =
    conversationContent.length > 3000
      ? `${conversationContent.substring(0, 3000)}\n...[truncated]`
      : conversationContent;

  const prompt = `Generate a concise, descriptive Korean title (max 40 chars) for this conversation. Output ONLY the title text, nothing else.\n\nConversation:\n${truncated}`;

  try {
    await assertLlmuxAnswers();
    const { env } = buildQueryEnv({ llmuxTenant: await userTenantKey(opts.tenantUserId) });
    const aux = auxModelFor('sonnet', {
      mainModel: opts.mainModel,
      userId: opts.tenantUserId,
      override: config.conversation.summaryModel,
    });
    const options = buildOneShotOptions({
      model: aux.model,
      effort: aux.effort,
      systemPrompt: 'You generate concise conversation titles. Output only the title text.',
      env,
      logger,
      stderrLabel: 'TitleGenerator',
    });
    const assistantText = await runOneShotText(prompt, options);

    const text = assistantText.replace(/[\r\n]+/g, ' ').trim();

    // Clamp to 40 chars (matching the prompt constraint) to prevent UI overflow
    return text.substring(0, 40) || null;
  } catch (error) {
    logger.error('Title generation failed', error);
    return null;
  }
}
