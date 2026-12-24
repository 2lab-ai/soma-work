import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { decodeSlackEntities, getDispatchService, parseDispatchWorkSize } from '../dispatch-service';
import { parseDeployDirective } from '../workflow-table';

describe('dispatch work size (epic switch on small work)', () => {
  it('parseDispatchWorkSize takes small / large only (any case, trimmed)', () => {
    expect(parseDispatchWorkSize('small')).toBe('small');
    expect(parseDispatchWorkSize(' Large ')).toBe('large');
    for (const raw of [undefined, null, '', 'medium', 1, {}, 'small-ish']) {
      expect(parseDispatchWorkSize(raw)).toBeUndefined();
    }
  });

  it('an answer carries its title and size; a missing or odd one is left out', () => {
    const svc = getDispatchService() as any;
    expect(svc.parseResponse('{"title":"오타","size":"small"}')).toEqual({ title: '오타', size: 'small' });
    expect(svc.parseResponse('```json\n{"title":"전부","size":"large"}\n```')).toEqual({
      title: '전부',
      size: 'large',
    });
    expect(svc.parseResponse('{"title":"x"}')).toEqual({ title: 'x' });
    expect(svc.parseResponse('{"title":"x","size":"huge"}')).toEqual({ title: 'x' });
    expect(svc.parseResponse('{"title":" <!channel> ","size":"small"}')).toEqual({ size: 'small' });
    expect(svc.parseResponse('{"title":7}')).toEqual({});
    expect(svc.parseResponse('I would call it "x"')).toEqual({});
    expect(svc.parseResponse('{"title": "x"')).toEqual({});
  });

  it('the prompt asks for the title and the size only, and defines small as one task or about 10 minutes', () => {
    const prompt = fs.readFileSync(path.join(__dirname, '..', 'prompt', 'dispatch.prompt'), 'utf-8');
    expect(prompt).toContain('## Work Size Estimate');
    expect(prompt).toContain('"size": "small | large"');
    expect(prompt).toMatch(/`small` — one task or less[^\n]*about 10 minutes/);
    expect(prompt).toContain('When unsure, choose `large`.');
    // The workflow is read off the message in code (`workflow-table.ts`): a model must not be asked for it again.
    expect(prompt.toLowerCase()).not.toContain('workflow');
  });
});

describe('decodeSlackEntities', () => {
  it('decodes &gt; to >', () => {
    expect(decodeSlackEntities('foo &gt; bar')).toBe('foo > bar');
  });

  it('decodes &lt; to <', () => {
    expect(decodeSlackEntities('foo &lt; bar')).toBe('foo < bar');
  });

  it('decodes &amp; to &', () => {
    expect(decodeSlackEntities('foo &amp; bar')).toBe('foo & bar');
  });

  it('decodes all entities in a single string', () => {
    expect(decodeSlackEntities('a &lt; b &amp;&amp; b &gt; c')).toBe('a < b && b > c');
  });

  it('handles double-encoded &amp;gt; correctly (single pass only)', () => {
    // &amp;gt; should become &gt; (not >)
    expect(decodeSlackEntities('&amp;gt;')).toBe('&gt;');
  });

  it('handles double-encoded &amp;lt; correctly (single pass only)', () => {
    expect(decodeSlackEntities('&amp;lt;')).toBe('&lt;');
  });

  it('handles double-encoded &amp;amp; correctly (single pass only)', () => {
    expect(decodeSlackEntities('&amp;amp;')).toBe('&amp;');
  });

  it('returns the same string when no entities present', () => {
    expect(decodeSlackEntities('hello world')).toBe('hello world');
  });

  it('handles empty string', () => {
    expect(decodeSlackEntities('')).toBe('');
  });

  it('handles multiple occurrences', () => {
    expect(decodeSlackEntities('&gt;&gt;&gt; blockquote')).toBe('>>> blockquote');
  });
});

// Review gate round 3 (astra-zhuge P1 #3, PR #906): the query that reads the message is blocked by the safeguards —
// the caller must hear it, because the work runs on the same content.
describe('DispatchService — title query blocked by safeguards', () => {
  function svcWith(dispatchOneShot: () => Promise<string>) {
    const svc = getDispatchService() as any;
    const saved = { handler: svc.claudeHandler, configured: svc.isConfigured, prompt: svc.dispatchPrompt };
    svc.claudeHandler = { dispatchOneShot };
    svc.isConfigured = true;
    svc.dispatchPrompt = svc.dispatchPrompt || 'classify';
    return {
      svc,
      restore: () =>
        Object.assign(svc, {
          claudeHandler: saved.handler,
          isConfigured: saved.configured,
          dispatchPrompt: saved.prompt,
        }),
    };
  }

  it('reports the flag when the answer is the block', async () => {
    const { svc, restore } = svcWith(
      async () =>
        "API Error: Opus 5.5 (1M context)'s safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nDetails: `[reasoning_extraction]`\n\nRequest ID: req_r3",
    );
    try {
      const result = await svc.describe('do the thing');
      expect(result.safeguardFlag?.requestId).toBe('req_r3');
    } finally {
      restore();
    }
  });

  it('reports the flag when the call throws the block', async () => {
    const { svc, restore } = svcWith(async () => {
      throw new Error(
        "API Error: Opus 5.5 (1M context)'s safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nDetails: `[reasoning_extraction]`\n\nRequest ID: req_r3",
      );
    });
    try {
      const result = await svc.describe('do the thing');
      expect(result.safeguardFlag?.detail).toBe('reasoning_extraction');
    } finally {
      restore();
    }
  });
});

// A deploy directive (`repo source -> target`) says everything itself: no model is asked for its title or size.
describe('DispatchService.classify — read off the message, no model', () => {
  const svc = getDispatchService();

  it('parseDeployDirective reads repos, source and target from the first line', () => {
    expect(parseDeployDirective('projalpha: develop -> deploy/stage')).toEqual({
      repos: ['projalpha'],
      source: 'develop',
      target: 'deploy/stage',
    });
    expect(
      parseDeployDirective('<@U123ABC> <@U456|someone>\n\n DEPLOY projalpha , projbeta main->prod $autoz'),
    ).toEqual({ repos: ['projalpha', 'projbeta'], source: 'main', target: 'prod' });
  });

  it('parseDeployDirective rejects anything that is not a directive', () => {
    for (const text of [
      '너 배포 안할거야?',
      'what does projalpha: develop -> deploy/stage do?',
      'projalpha develop->stage는 언제?',
      'projalpha develop stage',
      'deploy develop -> stage',
      ': develop -> stage',
      'hello there',
      '',
    ]) {
      expect(parseDeployDirective(text), text).toBeUndefined();
    }
  });

  const directives: Array<[string, string]> = [
    ['projalpha: develop -> deploy/stage', 'projalpha develop -> deploy/stage Deploy'],
    ['<@U123ABC> projalpha: develop -> deploy/stage', 'projalpha develop -> deploy/stage Deploy'],
    ['<@U123ABC|bot> projalpha: develop -&gt; deploy/stage', 'projalpha develop -> deploy/stage Deploy'],
    ['projalpha: develop -> deploy/stage $autoz', 'projalpha develop -> deploy/stage Deploy'],
    ['<@U123ABC> projalpha: develop -> deploy/stage 묻지 말고 머지 진행', 'projalpha develop -> deploy/stage Deploy'],
    ['deploy projalpha,projbeta main -> prod', 'projalpha,projbeta main -> prod Deploy'],
    ['projalpha develop -> deploy/stage', 'projalpha develop -> deploy/stage Deploy'],
  ];

  it.each(directives)('routes %j to deploy, title and size included', (text, title) => {
    expect(svc.classify(text)).toMatchObject({ workflow: 'deploy', title, size: 'small' });
  });

  it('keeps the links of a directive message', () => {
    const decision = svc.classify('projalpha develop -> deploy/stage https://github.com/org/repo/pull/7');
    expect(decision.workflow).toBe('deploy');
    expect(decision.links?.pr?.url).toBe('https://github.com/org/repo/pull/7');
  });

  it.each([
    '너 배포 안할거야?',
    'what does projalpha: develop -> deploy/stage do?',
    'projalpha develop->stage는 언제?',
    'please look at the login page',
  ])('%j is no directive: the size is the model’s to say', (text) => {
    const decision = svc.classify(text);
    expect(decision.workflow).toBe('default');
    expect(decision.size).toBeUndefined();
  });

  it.each<[string, string]>([
    ['please look at the login page', 'please look at the login page'],
    ['please look &gt; at\n\nthe login', 'please look > at the login'],
    ['<@U0BOT> hello <!channel>', 'hello'],
    ['x'.repeat(80), `${'x'.repeat(50)}...`],
    ['fix <https://acme.atlassian.net/browse/ABC-789|ABC-789>', 'fix'],
    ['https://github.com/org/repo/pull/456', 'PR #456'],
    ['https://acme.atlassian.net/browse/ABC-789 https://github.com/org/repo/pull/456', 'ABC-789 · PR #456'],
    ['https://example.com/a', 'New Session'],
  ])('starts %j under the message’s own words: %j', (text, title) => {
    expect(svc.classify(text).title).toBe(title);
  });
});

// The title and size are a `haiku`-tier aux call (agent-runtime/aux-model.ts): the model follows the
// provider of the session's model (else the sender's default model) — Claude → the `haiku` alias, Codex → `luna`,
// Grok → `grok` at effort low — resolved through the alias table at call time. Other providers keep effort
// `medium` (with no effort, Claude Code sent Haiku a fixed 31,999-token thinking budget). DEFAULT_DISPATCH_MODEL
// (operator) still wins as-is.
describe('DispatchService — model and effort', () => {
  async function freshService(envModel: string | undefined) {
    const saved = process.env.DEFAULT_DISPATCH_MODEL;
    if (envModel === undefined) delete process.env.DEFAULT_DISPATCH_MODEL;
    else process.env.DEFAULT_DISPATCH_MODEL = envModel;
    vi.resetModules();
    try {
      const mod = await import('../dispatch-service');
      const settings = await import('../user-settings-store');
      const svc = mod.getDispatchService() as any;
      const dispatchOneShot = vi.fn(async () => '{"title":"titled"}');
      svc.claudeHandler = { dispatchOneShot };
      svc.isConfigured = true;
      svc.dispatchPrompt = svc.dispatchPrompt || 'classify';
      return { svc, dispatchOneShot, settings };
    } finally {
      if (saved === undefined) delete process.env.DEFAULT_DISPATCH_MODEL;
      else process.env.DEFAULT_DISPATCH_MODEL = saved;
    }
  }

  /** The [model, effort] of the single call. */
  function modelAndEffort(dispatchOneShot: ReturnType<typeof vi.fn>): [unknown, unknown] {
    expect(dispatchOneShot).toHaveBeenCalledTimes(1);
    const args = dispatchOneShot.mock.calls[0] as unknown[];
    return [args[2], args[6]];
  }

  it("a Claude user's message is asked on the `haiku` alias at effort medium", async () => {
    const { svc, dispatchOneShot, settings } = await freshService(undefined);
    vi.spyOn(settings.userSettingsStore, 'getUserDefaultModel').mockReturnValue('claude-opus-5-5[1m]');
    await svc.describe('https://github.com/org/repo/pull/745', 'U_CLAUDE');
    expect(modelAndEffort(dispatchOneShot)).toEqual([settings.MODEL_ALIASES.haiku, 'medium']);
    expect(settings.MODEL_ALIASES.haiku).toBe('claude-haiku-5-5[1m]');
  });

  it("a Codex user's message is asked on the `luna` alias at effort medium", async () => {
    const { svc, dispatchOneShot, settings } = await freshService(undefined);
    vi.spyOn(settings.userSettingsStore, 'getUserDefaultModel').mockReturnValue('gpt-6.1-sol[1m]');
    await svc.describe('fix the login page', 'U_CODEX');
    expect(modelAndEffort(dispatchOneShot)).toEqual([settings.MODEL_ALIASES.luna, 'medium']);
  });

  it("a Grok user's message is asked on grok at effort low", async () => {
    const { svc, dispatchOneShot, settings } = await freshService(undefined);
    vi.spyOn(settings.userSettingsStore, 'getUserDefaultModel').mockReturnValue('grok-4.7');
    await svc.describe('fix the login page', 'U_GROK');
    const [model, effort] = modelAndEffort(dispatchOneShot);
    expect(model).toMatch(/^grok-/);
    expect(effort).toBe('low');
  });

  it("the session's model, when given, picks the provider over the sender's default", async () => {
    const { svc, dispatchOneShot, settings } = await freshService(undefined);
    vi.spyOn(settings.userSettingsStore, 'getUserDefaultModel').mockReturnValue('claude-opus-5-5[1m]');
    await svc.describe('fix the login page', 'U_CLAUDE', 'gpt-6.1-sol[1m]');
    expect(modelAndEffort(dispatchOneShot)).toEqual([settings.MODEL_ALIASES.luna, 'medium']);
  });

  it('no sender and no session → DEFAULT_MODEL picks the provider', async () => {
    const { svc, dispatchOneShot, settings } = await freshService(undefined);
    await svc.describe('fix the login page');
    const expected = /^gpt-/.test(settings.DEFAULT_MODEL) ? settings.MODEL_ALIASES.luna : settings.MODEL_ALIASES.haiku;
    expect(modelAndEffort(dispatchOneShot)).toEqual([expected, 'medium']);
  });

  it('DEFAULT_DISPATCH_MODEL still picks the model as-is; the effort stays medium', async () => {
    const { svc, dispatchOneShot, settings } = await freshService('claude-sonnet-4-6');
    vi.spyOn(settings.userSettingsStore, 'getUserDefaultModel').mockReturnValue('grok-4.7');
    await svc.describe('please look at the login page', 'U_GROK');
    expect(modelAndEffort(dispatchOneShot)).toEqual(['claude-sonnet-4-6', 'medium']);
  });
});

describe('DispatchService.describe — an answer that does not come', () => {
  it('gives up after 30 s, stops the call and says nothing', async () => {
    const svc = getDispatchService() as any;
    const saved = {
      claudeHandler: svc.claudeHandler,
      isConfigured: svc.isConfigured,
      dispatchPrompt: svc.dispatchPrompt,
    };
    let abort: AbortController | undefined;
    svc.claudeHandler = {
      dispatchOneShot: (...args: unknown[]) => {
        abort = args[3] as AbortController;
        return new Promise(() => {});
      },
    };
    svc.isConfigured = true;
    svc.dispatchPrompt = svc.dispatchPrompt || 'classify';
    vi.useFakeTimers();
    try {
      const described = svc.describe('hello');
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(described).resolves.toEqual({});
      expect(abort?.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      Object.assign(svc, saved);
    }
  });
});

// llmux tenant keys: the title is asked for the message's
// sender, so it carries their key (production: a haiku classification of a
// user's PR link reached llmux as the shared `local` tenant).
describe('DispatchService — llmux tenant user', () => {
  function svcWith(dispatchOneShot: (...args: unknown[]) => Promise<string>) {
    const svc = getDispatchService() as any;
    const saved = { handler: svc.claudeHandler, configured: svc.isConfigured, prompt: svc.dispatchPrompt };
    svc.claudeHandler = { dispatchOneShot };
    svc.isConfigured = true;
    svc.dispatchPrompt = svc.dispatchPrompt || 'classify';
    return {
      svc,
      restore: () =>
        Object.assign(svc, {
          claudeHandler: saved.handler,
          isConfigured: saved.configured,
          dispatchPrompt: saved.prompt,
        }),
    };
  }

  it('forwards the sender to dispatchOneShot as the tenant user, next to the classifier effort', async () => {
    const dispatchOneShot = vi.fn(async (..._args: unknown[]) => '{"title":"PR 리뷰"}');
    const { svc, restore } = svcWith(dispatchOneShot);
    try {
      const result = await svc.describe('PR 리뷰 부탁해 acme/repo#1', 'U_DAN');
      expect(result.title).toBe('PR 리뷰');
      expect(dispatchOneShot).toHaveBeenCalledTimes(1);
      expect(dispatchOneShot.mock.calls[0][6]).toBe('medium');
      expect(dispatchOneShot.mock.calls[0][7]).toEqual({ tenantUserId: 'U_DAN' });
    } finally {
      restore();
    }
  });

  it('no sender → no tenant user (the shared key)', async () => {
    const dispatchOneShot = vi.fn(async (..._args: unknown[]) => '{"title":"x"}');
    const { svc, restore } = svcWith(dispatchOneShot);
    try {
      await svc.describe('hello');
      expect(dispatchOneShot.mock.calls[0][7]).toEqual({ tenantUserId: undefined });
    } finally {
      restore();
    }
  });
});
