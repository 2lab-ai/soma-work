/** `show prompt` in a project's task: the prompt holds the project's instructions and memory, so an admin is no reader. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../admin-utils', () => ({ isAdminUser: () => true }));

import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import { PromptHandler } from '../prompt-handler';
import type { CommandContext } from '../types';

const OWNER = 'U0OWNER1';
const PROMPT = 'The project’s instructions: be brief.';

let test: TestVault;

beforeEach(() => {
  test = openTestVault();
  test.join(test.project(OWNER), 't-project');
});

afterEach(() => test.close());

async function show(user: string, taskId: string, systemPrompt = PROMPT) {
  const postSystemMessage = vi.fn().mockResolvedValue(undefined);
  const filesUploadV2 = vi.fn().mockResolvedValue({});
  const handler = new PromptHandler({
    claudeHandler: { getSession: () => ({ taskId, ownerId: OWNER, systemPrompt }) },
    slackApi: { postSystemMessage, getClient: () => ({ filesUploadV2 }) },
  } as never);
  await handler.execute({ user, channel: 'C0WORK', threadTs: '100.000', text: 'show prompt' } as CommandContext);
  return { said: postSystemMessage.mock.calls.map((call) => call[1]).join('\n'), filesUploadV2 };
}

describe('PromptHandler in a project’s task', () => {
  it('another admin reads that it is its owner’s, and none of it, nor that it is there at all', async () => {
    const short = await show('U0ADMIN1', 't-project');
    expect(short.said).toContain('만든 사람만');
    expect(short.said).not.toContain(PROMPT);
    const long = await show('U0ADMIN1', 't-project', PROMPT.repeat(200));
    expect(long.filesUploadV2).not.toHaveBeenCalled();
    expect((await show('U0ADMIN1', 't-project', '')).said).toBe(short.said);
  });

  it('refuses while the project cannot be read, too', async () => {
    test.breakVault();
    expect((await show('U0ADMIN1', 't-project')).said).not.toContain(PROMPT);
  });

  it('the owner, an admin, reads it; and an admin reads an ordinary task’s, as before', async () => {
    expect((await show(OWNER, 't-project')).said).toContain(PROMPT);
    expect((await show('U0ADMIN1', 't-ordinary')).said).toContain(PROMPT);
  });
});
