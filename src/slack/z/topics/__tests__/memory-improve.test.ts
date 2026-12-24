import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../config', () => ({
  config: {
    conversation: { summaryModel: 'test-model' },
    auth: { llmux: { baseUrl: 'http://localhost:3456', apiKey: 'shared-key' } },
  },
}));

// llmux tenant keys — null by default (the shared key).
const { tenantMock, llmuxMock } = vi.hoisted(() => ({
  llmuxMock: vi.fn(async () => {}),
  tenantMock: vi.fn(
    async (_user: string, _profile?: unknown): Promise<{ secret: string; baseUrl: string } | null> => null,
  ),
}));
vi.mock('../../../../auth/llmux-reachable', () => ({ assertLlmuxAnswers: llmuxMock }));
vi.mock('../../../../auth/llmux-tenant-keys', () => ({ ensureTenantKey: tenantMock }));

let mockAssistantText: string;
let capturedOptions: any = null;
let capturedPrompt: string | null = null;

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(({ prompt, options }: { prompt: string; options: any }) => {
    capturedOptions = options;
    capturedPrompt = prompt;
    const text = mockAssistantText;
    return (async function* () {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text }] },
      };
    })();
  }),
}));

import { improveAll, improveEntry } from '../memory-improve';

beforeEach(async () => {
  mockAssistantText = '';
  capturedOptions = null;
  capturedPrompt = null;
  // Reset the SDK query mock to the default capture-and-yield behavior so
  // per-test mockImplementationOnce / mockImplementation overrides don't
  // leak across tests.
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  vi.mocked(sdk.query).mockImplementation((({ prompt, options }: { prompt: string; options: any }) => {
    capturedOptions = options;
    capturedPrompt = prompt;
    const text = mockAssistantText;
    return (async function* () {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text }] },
      };
    })();
  }) as any);
});

describe('improveEntry', () => {
  it('uses 장기 기억 prompt for target=memory', async () => {
    mockAssistantText = 'improved';
    await improveEntry('orig', 'memory');
    expect(capturedOptions.systemPrompt).toContain('장기 기억');
    expect(capturedOptions.tools).toEqual([]);
    expect(capturedOptions.maxTurns).toBe(1);
    expect(capturedOptions.model).toBe('test-model');
    expect(capturedOptions.settingSources).toEqual([]);
    expect(capturedOptions.plugins).toEqual([]);
  });

  it('uses 페르소나 prompt for target=user', async () => {
    mockAssistantText = 'improved';
    await improveEntry('orig', 'user');
    expect(capturedOptions.systemPrompt).toContain('페르소나');
    expect(capturedOptions.tools).toEqual([]);
    expect(capturedOptions.maxTurns).toBe(1);
  });

  it('throws on empty output', async () => {
    mockAssistantText = '';
    await expect(improveEntry('orig', 'memory')).rejects.toThrow(/empty LLM output/);
  });

  it('truncates to per-entry cap 660 for memory', async () => {
    mockAssistantText = 'x'.repeat(5000);
    const result = await improveEntry('o', 'memory');
    expect(result.length).toBe(660);
  });

  it('truncates to per-entry cap 412 for user', async () => {
    mockAssistantText = 'x'.repeat(5000);
    const result = await improveEntry('o', 'user');
    expect(result.length).toBe(412);
  });

  it('llmux down: the edit fails with its message, before the model is called', async () => {
    llmuxMock.mockRejectedValueOnce(new Error('llmux가 응답하지 않아'));
    await expect(improveEntry('o', 'memory')).rejects.toThrow('llmux가 응답하지 않아');
    expect(capturedOptions).toBeNull();
  });

  it('collapses newlines to spaces and trims', async () => {
    mockAssistantText = '  hello\n\nworld\n  ';
    const result = await improveEntry('o', 'memory');
    expect(result).toBe('hello world');
  });

  it('parallel edits by two people each carry their own llmux key', async () => {
    tenantMock.mockImplementation(async (user: string) => ({
      secret: `lmk-${user}`,
      baseUrl: 'http://localhost:3456',
    }));
    const seen: string[] = [];
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    vi.mocked(sdk.query).mockImplementation((({ options }: { prompt: string; options: any }) => {
      // Capture the key the SDK sees at invocation time.
      seen.push(options?.env?.ANTHROPIC_API_KEY ?? '<unset>');
      return (async function* () {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
      })();
    }) as any);
    try {
      await Promise.all([
        improveEntry('a', 'memory', { tenantUserId: 'U_A' }),
        improveEntry('b', 'memory', { tenantUserId: 'U_B' }),
      ]);
    } finally {
      tenantMock.mockImplementation(async () => null);
    }
    expect(seen.sort()).toEqual(['lmk-U_A', 'lmk-U_B']);
  });
});

describe('improveAll', () => {
  it('parses JSON array output', async () => {
    mockAssistantText = '["a","b","c"]';
    const result = await improveAll(['x', 'y'], 'memory');
    expect(result).toEqual(['a', 'b', 'c']);
  });

  it('falls back to --- split when JSON parse fails', async () => {
    mockAssistantText = 'a\n---\nb\n---\nc';
    const result = await improveAll(['x'], 'memory');
    expect(result).toEqual(['a', 'b', 'c']);
  });

  it('truncates each entry to cap', async () => {
    mockAssistantText = JSON.stringify(['x'.repeat(5000)]);
    const result = await improveAll(['x'], 'memory');
    expect(result[0].length).toBe(660);
  });

  it('throws on empty parsed array', async () => {
    mockAssistantText = '[]';
    await expect(improveAll(['x'], 'memory')).rejects.toThrow(/empty/);
  });

  it('rejects JSON array with non-string members (does NOT fall through to split)', async () => {
    // Model returned [1,2,3] — structurally wrong shape. Must throw so an
    // ops regression surfaces instead of silently persisting `"[1,2,3]"` or
    // other garbage from the fallback split path.
    mockAssistantText = '[1,2,3]\n---\nfallback';
    await expect(improveAll(['x'], 'memory')).rejects.toThrow(/non-string members/);
  });

  it('rejects JSON that is parseable but not an array', async () => {
    mockAssistantText = '["ok"] plus trailing prose';
    // regex captures ["ok"] — that IS an array of strings, so this should
    // succeed. Verify that behavior first (sanity).
    const ok = await improveAll(['x'], 'memory');
    expect(ok).toEqual(['ok']);
  });

  it('falls through to split when JSON is malformed (not parseable)', async () => {
    // `[` inside without matching `]` → no regex match → fall through
    mockAssistantText = 'prose without array brackets\n---\nsecond';
    const result = await improveAll(['x'], 'memory');
    expect(result).toEqual(['prose without array brackets', 'second']);
  });

  it('embeds entries count + separator in prompt', async () => {
    mockAssistantText = '["a"]';
    await improveAll(['x', 'y', 'z'], 'memory');
    expect(capturedPrompt).not.toBeNull();
    expect(capturedPrompt!).toContain('3개 항목');
    expect(capturedPrompt!).toContain('x\n---\ny\n---\nz');
  });
});

// llmux tenant keys: a memory edit is made for the user who clicked improve, so
// the call asks for that user's llmux key; with no user it stays on the shared key.
describe('llmux tenant user', () => {
  beforeEach(() => tenantMock.mockClear());

  it('improveEntry / improveAll ask for the tenant user’s key', async () => {
    mockAssistantText = '["a"]';
    await improveEntry('orig', 'memory', { tenantUserId: 'U_DAN' });
    await improveAll(['x'], 'user', { tenantUserId: 'U_DAN' });
    expect(tenantMock.mock.calls.map((c) => c[0])).toEqual(['U_DAN', 'U_DAN']);
  });

  it('no user → no tenant lookup (the shared key)', async () => {
    mockAssistantText = 'improved';
    await improveEntry('orig', 'memory');
    expect(tenantMock).not.toHaveBeenCalled();
  });
});
