/**
 * `effort persistent` through the real effort menu (review round 1 of #1661): `effort-handler.test.ts` mocks the menu,
 * so it would pass even if production still refused persistent on Opus ("Effort Not Supported"). Here only the store
 * is a double; the menu is `session/effort-menu.ts` over a seeded catalog — an Opus row with its five levels, and a
 * model the catalog does not know (the SDK levels).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { setDefault, defaultModel } = vi.hoisted(() => ({
  setDefault: vi.fn(),
  defaultModel: { current: 'claude-opus-5-5[1m]' },
}));

vi.mock('../../../user-settings-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../user-settings-store')>();
  return {
    ...actual,
    userSettingsStore: {
      getUserDefaultEffort: () => 'high',
      setUserDefaultEffort: setDefault,
      resolveEffortInput: (v: string) => ((actual.EFFORT_LEVELS as readonly string[]).includes(v) ? v : null),
      getUserDefaultModel: () => defaultModel.current,
      getModelDisplayName: (m: string) => m,
    },
  };
});

import { modelCatalog } from '../../../model-catalog';
import { EffortHandler } from '../effort-handler';
import type { CommandContext, CommandDependencies } from '../types';

const OPUS = {
  id: 'claude-opus-5-5[1m]',
  aliases: ['opus'],
  name: 'Opus 5.5',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  max_context: 1_000_000,
  group: 'claude',
};

describe('EffortHandler — effort persistent through the real menu', () => {
  beforeEach(() => {
    setDefault.mockClear();
    modelCatalog.__testSeed([OPUS]);
  });
  afterEach(() => modelCatalog.__testReset());

  const run = async (model: string) => {
    defaultModel.current = model;
    const session: Record<string, unknown> = { model, effort: 'high' };
    const handler = new EffortHandler({
      claudeHandler: { getSession: vi.fn().mockReturnValue(session) },
    } as unknown as CommandDependencies);
    const say = vi.fn().mockResolvedValue({ ts: 't' });
    await handler.execute({
      user: 'U1',
      channel: 'C1',
      threadTs: '1.1',
      text: 'effort persistent',
      say,
    } as CommandContext);
    return { session, text: say.mock.calls[0][0].text as string };
  };

  it('an Opus default (catalog menu low…max) saves persistent and applies it to the open session', async () => {
    const { session, text } = await run('claude-opus-5-5[1m]');
    expect(setDefault).toHaveBeenCalledWith('U1', 'persistent');
    expect(session.effort).toBe('persistent');
    expect(text).toContain('Effort Changed');
    expect(text).not.toContain('Not Supported');
  });

  it('a default model the catalog does not know saves it too', async () => {
    const { text } = await run('claude-unknown-9');
    expect(setDefault).toHaveBeenCalledWith('U1', 'persistent');
    expect(text).not.toContain('Not Supported');
  });
});
