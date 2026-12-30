/** A turn with the host's tools alone (.prd/51): what the CLI is started with, which calls run, and how it ends. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

type Handler = (args: Record<string, unknown>) => Promise<unknown>;
/** Nothing comes until the query is aborted; then it breaks (`hangs`) or goes on with what is next (`goes`). */
const HANGS = 'hangs';
const GOES = 'goes';
/** Almost too long a silence, and then what is next. */
const WAITS = 'waits';
/** A tool that never comes back: the CLI says again and again that it still runs. */
const PINGS = 'pings';
const fake = vi.hoisted(() => ({
  options: undefined as Record<string, any> | undefined,
  prompt: undefined as AsyncIterable<unknown> | undefined,
  messages: [] as unknown[],
  onMessage: undefined as ((n: number) => unknown) | undefined,
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => {
    fake.options = options;
    fake.prompt = prompt;
    return (async function* () {
      for (const [n, message] of fake.messages.entries()) {
        await fake.onMessage?.(n);
        if (message instanceof Error) throw message;
        if (message === PINGS) {
          const { signal } = options.abortController as AbortController;
          while (!signal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, SILENT_MAX_MS / 5));
            yield { type: 'tool_progress', tool_name: 'mcp__project__list_tasks', heartbeat: true };
          }
          throw new Error('aborted');
        }
        if (message === WAITS) {
          await new Promise((resolve) => setTimeout(resolve, SILENT_MAX_MS - 1));
          continue;
        }
        if (message === HANGS || message === GOES) {
          const { signal } = options.abortController as AbortController;
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
          if (message === GOES) continue;
          throw new Error('aborted');
        }
        yield message;
      }
    })();
  },
  createSdkMcpServer: (given: object) => given,
  tool: (name: string, _description: string, _shape: unknown, run: unknown) => ({ name, run }),
}));
vi.mock('../claude-child-process-registry', () => ({ createTrackedClaudeProcessSpawner: () => undefined }));

import { type HostToolTurnInput, hostTurnDecision, runHostToolTurn, SILENT_MAX_MS } from '../host-tool-turn';

/** The tool as the CLI reaches it: by the server that the query was given. */
const given = (name: string): Handler =>
  fake.options?.mcpServers.project.tools.find((each: { name: string }) => each.name === name).run;

/** A call as the CLI makes it, with what the query was given: every hook first, then the list, then the server. */
async function called(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const { hooks, allowedTools } = fake.options as Record<string, any>;
  for (const hook of hooks.PreToolUse.flatMap((each: { hooks: Handler[] }) => each.hooks)) {
    const answer = await hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: args });
    if (answer.hookSpecificOutput?.permissionDecision === 'deny') return { refused: 'hook' };
  }
  if (!allowedTools.includes(tool)) return { refused: 'list' };
  return given(tool.replace('mcp__project__', ''))(args);
}

const delta = (text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
});
const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { model: 'm', content } });
const text = (value: string) => ({ type: 'text', text: value });
const done = (result: string, more: object = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result,
  modelUsage: {
    m: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2, costUSD: 0.25 },
  },
  ...more,
});

/** What `call` gives while the turn runs: after its end nothing of the host is there for it. */
async function during(turn: HostToolTurnInput, call: () => Promise<any>): Promise<any> {
  let got: unknown;
  fake.onMessage = async (n) => {
    if (n === 0) got = await call();
  };
  await runHostToolTurn(turn);
  return got;
}

const ran: unknown[] = [];
const input = (over: Partial<HostToolTurnInput> = {}): HostToolTurnInput => ({
  server: 'project',
  tools: [
    {
      name: 'list_tasks',
      description: 'The tasks',
      params: { group: z.string().optional() },
      run: async (args) => {
        ran.push(args);
        return { text: '[]' };
      },
    },
  ],
  userId: 'U0OWNER',
  model: 'm',
  env: {},
  cwd: '/tmp',
  systemPrompt: 'You coordinate',
  content: [{ type: 'text', text: 'hello' }],
  maxSteps: 40,
  signal: new AbortController().signal,
  prices: { calculateTokenCost: () => 0 },
  ...over,
});

beforeEach(() => {
  fake.messages = [done('hi')];
  fake.onMessage = undefined;
  ran.length = 0;
});

describe('what the CLI is started with', () => {
  it('the host’s tools and nothing else, no one to ask, and no settings, plugins or session of anyone', async () => {
    const env = { ANTHROPIC_BASE_URL: 'http://llmux.example', ANTHROPIC_API_KEY: 'theirs' };
    await runHostToolTurn(input({ effort: 'low', env }));
    // Whoever is meant to pay does: the CLI gets the caller's account and nothing of this process.
    expect(fake.options?.env).toEqual(env);
    expect(fake.options).toMatchObject({
      tools: [],
      allowedTools: ['mcp__project__list_tasks'],
      permissionMode: 'dontAsk',
      settingSources: [],
      plugins: [],
      persistSession: false,
      maxTurns: 40,
      effort: 'low',
    });
    expect(Object.keys(fake.options?.mcpServers)).toEqual(['project']);
    // Every call, whatever its name, and a hook that breaks refuses.
    expect(fake.options?.hooks.PreToolUse).toEqual([{ hooks: [expect.any(Function)], onFailure: 'block' }]);
  });

  it('the hook refuses with the reason, and leaves an allowed call to the list', async () => {
    await runHostToolTurn(input());
    const hook = fake.options?.hooks.PreToolUse[0].hooks[0] as Handler;
    expect(await hook({ tool_name: 'mcp__cron__cron_create', tool_input: {} })).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    expect(await hook({ tool_name: 'mcp__project__list_tasks', tool_input: {} })).toEqual({ continue: true });
  });
});

describe('which calls run', () => {
  it.each([
    'mcp__cron__cron_create',
    'mcp__plugin_env_tool',
    'mcp__model-command__run',
  ])('%s, which the host did not list, is refused by the policy function', (name) => {
    expect(hostTurnDecision(input(), { tool_name: name, tool_input: {} })).toBeDefined();
  });

  it('no tool of the host runs once the turn is stopped, not even one that was let through before', async () => {
    const stop = new AbortController();
    const stopped = input({ signal: stop.signal });
    const answer = await during(stopped, () => {
      expect(hostTurnDecision(stopped, { tool_name: 'mcp__project__list_tasks' })).toBeUndefined();
      stop.abort();
      expect(hostTurnDecision(stopped, { tool_name: 'mcp__project__list_tasks' })).toBeDefined();
      return given('list_tasks')({});
    });
    expect(answer).toMatchObject({ isError: true });
    expect(ran).toEqual([]);
  });

  it('a call that comes after the end of the turn, also of one that broke, starts nothing', async () => {
    for (const end of [done('hi'), new Error('the CLI died')]) {
      fake.messages = [end];
      await runHostToolTurn(input());
      expect(await given('list_tasks')({})).toMatchObject({ isError: true });
    }
    expect(ran).toEqual([]);
  });

  it('a tool gets its arguments, and its answer goes back; another one is stopped at the hook', async () => {
    expect(await during(input(), () => called('mcp__cron__cron_create'))).toEqual({ refused: 'hook' });
    expect(ran).toEqual([]);
    expect(await during(input(), () => called('mcp__project__list_tasks', { group: 'running' }))).toEqual({
      content: [{ type: 'text', text: '[]' }],
    });
    expect(ran).toEqual([{ group: 'running' }]);
  });
});

it('a tool that throws answers that it did not work; why is for the host and not for the model', async () => {
  const lines: string[] = [];
  const run = async () => {
    throw new Error('EACCES /data/secret-place');
  };
  const broken = input({ tools: [{ ...input().tools[0], run }], onStderr: (line) => lines.push(line) });
  const answer = await during(broken, () => given('list_tasks')({}));
  expect(answer).toMatchObject({ isError: true });
  expect(JSON.stringify(answer)).not.toContain('secret-place');
  expect(lines.join()).toContain('secret-place');
  // Also one that throws before it has promised anything.
  const atOnce = () => {
    throw new Error('EACCES /data/secret-place');
  };
  const again = input({ tools: [{ ...input().tools[0], run: atOnce }] });
  expect(await during(again, () => given('list_tasks')({}))).toEqual(answer);
});

describe('the reply', () => {
  it('grows as it is written; what was said before a tool call is not the answer', async () => {
    const seen: string[] = [];
    fake.messages = [
      delta('Let me '),
      delta('look'),
      assistant(text('Let me look'), { type: 'tool_use', id: 't', name: 'mcp__project__list_tasks', input: {} }),
      delta('Two '),
      delta('tasks run'),
      assistant(text('Two tasks run')),
      done('Two tasks run'),
    ];
    const result = await runHostToolTurn(input({ onText: (value) => seen.push(value) }));
    expect(seen).toEqual(['Let me ', 'Let me look', 'Two ', 'Two tasks run']);
    expect(result).toMatchObject({
      end: 'done',
      text: 'Two tasks run',
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 2,
        totalCostUsd: 0.25,
      },
    });
  });

  it('the words and the files go in as one message of the person', async () => {
    const image = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png', data: 'AA==' },
    };
    await runHostToolTurn(input({ content: [{ type: 'text', text: 'see' }, image] }));
    const sent: unknown[] = [];
    for await (const message of fake.prompt as AsyncIterable<unknown>) sent.push(message);
    expect(sent).toMatchObject([{ type: 'user', message: { role: 'user', content: [{ text: 'see' }, image] } }]);
  });
});

describe('how it ends', () => {
  it('stopped by a person: as far as it got', async () => {
    const stop = new AbortController();
    fake.messages = [delta('Half an ans'), new Error('aborted')];
    fake.onMessage = (n) => {
      if (n === 1) stop.abort();
    };
    expect(await runHostToolTurn(input({ signal: stop.signal }))).toEqual({ end: 'stopped', text: 'Half an ans' });
    expect(fake.options?.abortController.signal.aborted).toBe(true);
  });

  it('a tool that hangs is no sign of life, however often the CLI says that it still runs', async () => {
    vi.useFakeTimers();
    try {
      fake.messages = [delta('Half'), PINGS];
      const turn = runHostToolTurn(input());
      await vi.advanceTimersByTimeAsync(2 * SILENT_MAX_MS);
      expect(await turn).toMatchObject({ end: 'failed', text: 'Half', error: expect.stringContaining('nothing') });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stopped when the answer was already whole: it is the answer', async () => {
    const stop = new AbortController();
    fake.messages = [assistant(text('All of it')), done('All of it')];
    fake.onMessage = (n) => {
      if (n === 1) stop.abort();
    };
    expect(await runHostToolTurn(input({ signal: stop.signal }))).toMatchObject({ end: 'done', text: 'All of it' });
    // One that says that it was cut off is none.
    fake.messages = [
      delta('Half'),
      done('', { subtype: 'error_during_execution', is_error: true, errors: ['aborted'] }),
    ];
    const again = new AbortController();
    fake.onMessage = (n) => {
      if (n === 1) again.abort();
    };
    expect(await runHostToolTurn(input({ signal: again.signal }))).toMatchObject({ end: 'stopped', text: 'Half' });
  });

  it('one without a result is counted by its calls, each as far as it got', async () => {
    const start = (usage: object) => ({
      type: 'stream_event',
      event: { type: 'message_start', message: { model: 'm', usage } },
    });
    const written = (usage: object) => ({ type: 'stream_event', event: { type: 'message_delta', usage } });
    const stop = new AbortController();
    fake.messages = [
      start({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 }),
      written({ output_tokens: 30, input_tokens: null }),
      start({ input_tokens: 100, output_tokens: 1 }),
      delta('Half'),
      new Error('aborted'),
    ];
    fake.onMessage = (n) => {
      if (n === 4) stop.abort();
    };
    const calculateTokenCost = (_model: string | undefined, input: number, output: number) => input + output;
    const result = await runHostToolTurn(input({ signal: stop.signal, prices: { calculateTokenCost } }));
    expect(result).toMatchObject({
      end: 'stopped',
      usage: {
        inputTokens: 110,
        outputTokens: 31,
        cacheReadInputTokens: 5,
        cacheCreationInputTokens: 2,
        totalCostUsd: 141,
      },
    });
  });

  it('one that nothing comes from any more is given up: it failed, and starts nothing after that', async () => {
    vi.useFakeTimers();
    try {
      fake.messages = [delta('Half'), HANGS];
      let ended = false;
      const turn = runHostToolTurn(input()).finally(() => {
        ended = true;
      });
      await vi.advanceTimersByTimeAsync(SILENT_MAX_MS - 1);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await turn).toEqual({ end: 'failed', text: 'Half', error: expect.stringContaining('nothing') });
      // The CLI may still say a last word of its own, without a reason or with the one that it was stopped.
      for (const errors of [undefined, ['aborted'], ['upstream 529']]) {
        fake.messages = [delta('Half'), GOES, done('', { subtype: 'error_during_execution', is_error: true, errors })];
        const other = runHostToolTurn(input());
        await vi.advanceTimersByTimeAsync(SILENT_MAX_MS);
        const ended = await other;
        expect(ended).toMatchObject({ end: 'failed', text: 'Half', error: expect.stringContaining('nothing') });
        // Whatever else the CLI knows is for the log too.
        if (errors) expect(ended.error).toContain(errors[0]);
      }
      expect(await given('list_tasks')({})).toMatchObject({ isError: true });
      expect(ran).toEqual([]);
      // A piece that the CLI ends as if it were the answer is none.
      fake.messages = [delta('Half'), GOES, done('Half', { terminal_reason: 'aborted_streaming' })];
      const piece = runHostToolTurn(input());
      await vi.advanceTimersByTimeAsync(SILENT_MAX_MS);
      expect(await piece).toMatchObject({ end: 'failed', text: 'Half', error: expect.stringContaining('nothing') });
      // Its words are kept, also those that came in no other way; what was said before a tool call is not in their place.
      const look = assistant(text('Let me look'), { type: 'tool_use', id: 't', name: 'x', input: {} });
      for (const by of ['a person', 'the clock']) {
        const stop = new AbortController();
        fake.messages = [look, delta('Two'), GOES, done('Two ta', { terminal_reason: 'aborted_streaming' })];
        const cut = runHostToolTurn(input({ signal: stop.signal }));
        await vi.advanceTimersByTimeAsync(1);
        if (by === 'a person') stop.abort();
        else await vi.advanceTimersByTimeAsync(SILENT_MAX_MS);
        const ended = await cut;
        expect(ended, by).toMatchObject({ end: by === 'a person' ? 'stopped' : 'failed', text: 'Two ta' });
        expect(ended.error ?? '', by).not.toContain('Two ta');
      }
      // What ended it first decides: the clock, and a person's Stop while the CLI still ends.
      const late = new AbortController();
      fake.messages = [delta('Half'), GOES, WAITS, done('', { subtype: 'error_during_execution', is_error: true })];
      const slow = runHostToolTurn(input({ signal: late.signal }));
      await vi.advanceTimersByTimeAsync(SILENT_MAX_MS);
      late.abort();
      await vi.advanceTimersByTimeAsync(SILENT_MAX_MS);
      expect(await slow).toMatchObject({ end: 'failed', error: expect.stringContaining('nothing') });
      const first = new AbortController();
      const before = runHostToolTurn(input({ signal: first.signal }));
      await vi.advanceTimersByTimeAsync(SILENT_MAX_MS - 1);
      first.abort();
      await vi.advanceTimersByTimeAsync(SILENT_MAX_MS);
      expect(await before).toMatchObject({ end: 'stopped', text: 'Half' });
      // Given up for its silence, it did not end at its limit, whatever the CLI says last.
      fake.messages = [delta('Half'), GOES, done('', { subtype: 'error_max_turns', is_error: true })];
      const limit = runHostToolTurn(input());
      await vi.advanceTimersByTimeAsync(SILENT_MAX_MS);
      expect(await limit).toMatchObject({ end: 'failed', error: expect.stringContaining('nothing') });
      // One that broke off by itself says how.
      fake.messages = [done('Two ta', { terminal_reason: 'aborted_streaming' })];
      expect(await runHostToolTurn(input())).toEqual(
        expect.objectContaining({ end: 'failed', text: 'Two ta', error: 'aborted_streaming' }),
      );
      // One that goes on is not cut, however long it takes, and leaves no clock behind.
      fake.messages = [delta('a'), WAITS, delta('b'), WAITS, done('ab')];
      const long = runHostToolTurn(input());
      await vi.advanceTimersByTimeAsync(2 * (SILENT_MAX_MS - 1));
      expect((await long).end).toBe('done');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a result without words: what was being written is the answer, what was said before a tool call is none', async () => {
    const look = assistant(text('Let me look'), {
      type: 'tool_use',
      id: 't',
      name: 'mcp__project__list_tasks',
      input: {},
    });
    for (const nothing of [done(''), done('\n'), done(undefined as never)]) {
      fake.messages = [look, delta('Two tasks'), nothing];
      expect(await runHostToolTurn(input())).toMatchObject({ end: 'done', text: 'Two tasks' });
      fake.messages = [look, delta('Two tasks'), assistant(text('Two tasks')), nothing];
      expect(await runHostToolTurn(input())).toMatchObject({ end: 'done', text: 'Two tasks' });
      fake.messages = [look, nothing];
      expect(await runHostToolTurn(input())).toMatchObject({ end: 'done', text: '' });
    }
  });

  it('too many steps', async () => {
    fake.messages = [assistant(text('Still looking')), done('', { subtype: 'error_max_turns', is_error: true })];
    expect(await runHostToolTurn(input())).toMatchObject({ end: 'limit', text: 'Still looking' });
  });

  it('a failure says what failed; a stream that just ends is one too', async () => {
    fake.messages = [done('', { subtype: 'error_during_execution', is_error: true, errors: ['rate limited'] })];
    expect(await runHostToolTurn(input())).toMatchObject({ end: 'failed', error: 'rate limited' });
    fake.messages = [new Error('the CLI died')];
    expect(await runHostToolTurn(input())).toMatchObject({ end: 'failed', error: 'the CLI died' });
    fake.messages = [];
    expect((await runHostToolTurn(input())).end).toBe('failed');
    // What was on the page stays, also when the result tells of the failure: it is the newest there is.
    fake.messages = [
      assistant(text('Let me look')),
      delta('Two ta'),
      done('', { subtype: 'error_during_execution', is_error: true, errors: ['rate limited'] }),
    ];
    expect(await runHostToolTurn(input())).toMatchObject({ end: 'failed', text: 'Two ta', error: 'rate limited' });
    fake.messages = [assistant(text('Let me look')), delta('Two ta')];
    expect(await runHostToolTurn(input())).toMatchObject({ end: 'failed', text: 'Two ta' });
  });
});
