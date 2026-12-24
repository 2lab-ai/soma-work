/** What other packages import from `@soma/llmux` itself. */
import { describe, expect, it } from 'vitest';
import * as llmux from '../index';

describe('@soma/llmux', () => {
  it('exports the client, the settings, the tenant keys and the addresses', () => {
    expect(llmux).toMatchObject({
      createLlmuxClient: expect.any(Function),
      createLlmuxSettings: expect.any(Function),
      createTenantKeys: expect.any(Function),
      LlmuxClientError: expect.any(Function),
      LLMUX_PLACEHOLDER_API_KEY: expect.any(String),
    });
  });
});
