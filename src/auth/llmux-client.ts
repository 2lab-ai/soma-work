/** The admin client of this bot's llmux: `@soma/llmux/client` on the live settings (`auth-runtime.ts`). */
import { createLlmuxClient } from '@soma/llmux/client';
import { Logger } from '../logger';
import { getLlmuxAdminKey, getLlmuxSettings } from './auth-runtime';

export {
  type LlmuxAccount,
  LlmuxClientError,
  type LlmuxMe,
  type LlmuxMeMember,
  type LlmuxMePool,
  type LlmuxModelEntry,
  type LlmuxModelRow,
  type LlmuxSaveMode,
  type LlmuxScopedWindow,
  type LlmuxStatus,
  type LlmuxWindow,
  type MyPoolsResult,
} from '@soma/llmux/client';

export const {
  fetchLlmuxStatus,
  isLlmuxUp,
  fetchLlmuxModels,
  switchLlmuxAccount,
  addLlmuxAccount,
  setLlmuxSaveMode,
  fetchMyPools,
  removeLlmuxAccount,
} = createLlmuxClient({
  connection: { settings: () => getLlmuxSettings(), adminKey: (targetBaseUrl) => getLlmuxAdminKey(targetBaseUrl) },
  logger: new Logger('LlmuxClient'),
});
