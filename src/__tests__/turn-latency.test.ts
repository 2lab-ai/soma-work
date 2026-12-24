/**
 * What a turn waits for (the harness's own share of a turn's latency), measured on the real pipeline: `SlackHandler`,
 * `SessionInitializer`, `StreamExecutor`, `ThreadPanel` and the session registry, with a Slack client whose every call
 * takes 300 ms and a model stream that is a script.
 *
 * Time is virtual (fake timers), so a loaded machine changes nothing: only what the pipeline WAITS for counts.
 * `SlackApiHelper`'s queue is the real one, with its limits: the times and the order asserted here, per message and per
 * thread, are what Slack gets.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentStreamEvent } from '../agent-runtime/stream-types';
import { ClaudeHandler } from '../claude-handler';
import { McpManager } from '../mcp-manager';
import { SlackHandler } from '../slack-handler';
import { userSettingsStore } from '../user-settings-store';

// The packages load each other through `require`, the tests through vite: two copies of one module. What keeps state in
// a module (the lanes, the timing) and what is spied on here must be the copy the packages use, as in production.
vi.mock('@soma/slack/ordered-slack-api', async () =>
  (await import('node:module')).createRequire(__filename)('@soma/slack/ordered-slack-api'),
);
vi.mock('@soma/slack/turn-timing', async () =>
  (await import('node:module')).createRequire(__filename)('@soma/slack/turn-timing'),
);
vi.mock('@soma/slack/slack-api-helper', async () =>
  (await import('node:module')).createRequire(__filename)('@soma/slack/slack-api-helper'),
);

const RTT = 300;
const CLASSIFIER_MS = 2900;
const USER = 'U0LATENCY';
const BOT = 'U0BOT';
const CHANNEL = 'C0LATENCY';
const CWD = path.join(process.env.SOMA_CONFIG_DIR as string, 'cwd');

interface SlackCall {
  at: number;
  method: string;
  args: any;
}

const last = <T>(of: T[]): T => of[of.length - 1];

/** One line per call: what a person could tell apart. */
function label(call: SlackCall): string {
  const { method, args } = call;
  if (method.startsWith('reactions.')) return `${method}(${args.name})`;
  if (method === 'agents.sessions.setStatus') return `${method}(${args.status})`;
  if (method === 'chat.appendStream') return `${method}(${args.chunks?.[0]?.text ?? args.chunks?.[0]?.type})`;
  return method;
}

/** The state the thread's header shows, when the call draws it. */
function phase(call: SlackCall): string {
  if (call.method !== 'chat.update') return '';
  const drawn = JSON.stringify([call.args.blocks, call.args.attachments]);
  return (
    ['생각 중', '도구 실행 중', '결과 반영 중', '입력 대기', '사용자 액션 대기', '오류'].find((p) =>
      drawn.includes(p),
    ) ?? ''
  );
}

/** Calls that touch one message, by message: reactions, edits, deletes, stream writes. */
function perMessage(calls: SlackCall[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const call of calls) {
    const ts = call.args.timestamp ?? call.args.ts;
    const own =
      call.method.startsWith('reactions.') ||
      ['chat.update', 'chat.delete', 'chat.appendStream', 'chat.stopStream'].includes(call.method);
    if (own && ts) (out[ts] ??= []).push(label(call));
  }
  return out;
}

/** What is put into each thread, in order: posts and stream openings. `root` = a message of the channel itself. */
function perThread(calls: SlackCall[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const call of calls) {
    if (call.method !== 'chat.postMessage' && call.method !== 'chat.startStream') continue;
    const what = call.method === 'chat.startStream' ? 'stream' : `post(${String(call.args.text ?? '').slice(0, 24)})`;
    (out[call.args.thread_ts ?? 'root'] ??= []).push(what);
  }
  return out;
}

describe('turn latency', () => {
  let calls: SlackCall[];
  let handler: SlackHandler;
  let claude: ClaudeHandler;
  /** Method → how a call of it behaves instead of answering after RTT. */
  let broken: Map<string, 'reject' | 'reject once' | 'hang'>;
  /** Method → how long Slack takes for it instead of RTT. */
  let slow: Map<string, number>;
  let seq: number;
  /** Each model query: when it started and what it was given. */
  let queries: Array<{ at: number; prompt: string; channel: string; threadTs: string }>;
  let script: (signal: AbortSignal) => AsyncGenerator<AgentStreamEvent>;
  /** When each model query gave its last result. */
  let results: number[];
  const realImmediate = setImmediate;

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const nextTs = () => `${1_900_000_000 + ++seq}.000000`;

  async function* answer(text = 'the answer'): AsyncGenerator<AgentStreamEvent> {
    yield { type: 'session_start', sessionId: `sdk-${seq}` };
    await sleep(1000);
    yield { type: 'assistant_delta', text };
    await sleep(50);
    results.push(Date.now());
    yield { type: 'result', stopReason: 'end_turn', finalText: text, durationMs: 1050 } as AgentStreamEvent;
  }

  function slackClient(): any {
    const call =
      (method: string) =>
      async (args: any = {}) => {
        calls.push({ at: Date.now(), method, args });
        const failure = broken.get(method);
        if (failure === 'hang') return new Promise(() => {});
        await sleep(slow.get(method) ?? RTT);
        if (failure === 'reject once') broken.delete(method);
        if (failure) throw Object.assign(new Error(`${method} refused`), { data: { error: 'fatal_error' } });
        if (method === 'chat.postMessage' || method === 'chat.startStream')
          return { ok: true, ts: nextTs(), channel: args.channel };
        if (method === 'users.info')
          return {
            user: { id: args.user, real_name: 'Owner', profile: { display_name: 'owner', email: 'o@example.com' } },
          };
        if (method === 'conversations.info')
          return { channel: { id: args.channel, name: 'latency', purpose: { value: 'p' }, topic: {} } };
        if (method === 'auth.test')
          return { user_id: BOT, team_id: 'T1', url: 'https://example.slack.com/', user: 'bot' };
        if (method === 'chat.getPermalink') return { permalink: `https://example.slack.com/${args.message_ts}` };
        return { ok: true };
      };
    const group = (name: string, methods: string[]) =>
      Object.fromEntries(methods.map((m) => [m, call(`${name}.${m}`)]));
    return {
      apiCall: (method: string, args: any) => call(method)(args),
      chat: group('chat', [
        'postMessage',
        'update',
        'delete',
        'getPermalink',
        'startStream',
        'appendStream',
        'stopStream',
        'postEphemeral',
      ]),
      reactions: group('reactions', ['add', 'remove']),
      conversations: group('conversations', ['info', 'replies', 'history', 'open']),
      users: group('users', ['info']),
      auth: group('auth', ['test']),
      assistant: { threads: group('assistant.threads', ['setTitle']) },
    };
  }

  /** Let virtual time run until `done()`; real I/O gets its turns between the steps. */
  async function until(done: () => boolean, limitMs = 60_000): Promise<void> {
    const from = Date.now();
    while (!done()) {
      if (Date.now() - from > limitMs) throw new Error('the pipeline never got there');
      for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => realImmediate(resolve));
      if (done()) return;
      await vi.advanceTimersToNextTimerAsync();
    }
  }
  /** Exactly `ms` later: a timer of its own, or time would jump to whichever comes next. */
  const settle = (ms: number) => {
    let over = false;
    void sleep(ms).then(() => {
      over = true;
    });
    return until(() => over);
  };

  function message(text: string, threadTs?: string): any {
    return {
      user: USER,
      channel: CHANNEL,
      team: 'T1',
      ts: nextTs(),
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    };
  }
  const say = async (args: any) => {
    const client = (handler as any).app.client;
    return client.chat.postMessage({ channel: CHANNEL, ...args });
  };
  /** Send a message; `settledAt` is when its run let the session go. */
  function send(event: any): { sentAt: number; settledAt?: number } {
    const turn: { sentAt: number; settledAt?: number } = { sentAt: Date.now() };
    void handler.handleMessage(event, say).then(() => {
      turn.settledAt = Date.now();
    });
    return turn;
  }

  beforeEach(async () => {
    fs.mkdirSync(CWD, { recursive: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    calls = [];
    broken = new Map();
    slow = new Map();
    queries = [];
    seq = 0;
    results = [];
    script = () => answer();
    if (!userSettingsStore.getUserSettings(USER)) userSettingsStore.createPendingUser(USER, 'Owner');
    userSettingsStore.acceptUser(USER, 'U0ADMIN');
    userSettingsStore.setUserEmail(USER, 'o@example.com', 'slack');
    userSettingsStore.setUserSlackDisplayName(USER, 'owner');
    vi.spyOn(userSettingsStore, 'getUserAutoGoalEnabled').mockReturnValue(false);

    claude = new ClaudeHandler(new McpManager(''));
    (claude as any).dispatchOneShot = async () => {
      await sleep(CLASSIFIER_MS);
      return JSON.stringify({ workflow: 'default', title: 'Model title', size: 'large' });
    };
    (claude as any).streamAgentEvents = (
      prompt: string,
      _session: unknown,
      abort: AbortController,
      _cwd: string,
      slack: any,
    ) => {
      queries.push({ at: Date.now(), prompt, channel: slack.channel, threadTs: slack.threadTs });
      return script(abort.signal);
    };
    handler = new SlackHandler({ client: slackClient(), assistant: vi.fn() } as any, claude, new McpManager(''), {
      followupQueueStore: { load: () => undefined, save: () => {}, recoveryWarning: undefined } as any,
      followupRestartSweepDelaysMs: [],
    });
    const dirs = (handler as any).workingDirManager;
    dirs.getWorkingDirectory = () => CWD;
    dirs.createSessionBaseDir = () => CWD;
    const { initializeDispatchService } = await import('../dispatch-service');
    initializeDispatchService(claude);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A session that already had one turn; its thread's ts. */
  async function existingSession(): Promise<string> {
    const first = send(message('hello there'));
    await until(() => first.settledAt !== undefined);
    await settle(20_000);
    const threadTs = queries[0].threadTs;
    calls.length = 0;
    queries.length = 0;
    results.length = 0;
    return threadTs;
  }

  async function* working(): AsyncGenerator<AgentStreamEvent> {
    yield { type: 'session_start', sessionId: `sdk-${seq}` };
    await sleep(3000);
    yield { type: 'assistant_delta', text: 'I will look.' };
    await sleep(3000);
    yield { type: 'tool_call', toolCallId: 't1', name: 'Bash', input: { command: 'ls' } } as AgentStreamEvent;
    await sleep(3000);
    yield {
      type: 'tool_result',
      toolCallId: 't1',
      content: 'a.txt',
      rawOutput: 'a.txt',
    } as unknown as AgentStreamEvent;
    await sleep(3000);
    yield { type: 'assistant_delta', text: 'Done.' };
    await sleep(3000);
    results.push(Date.now());
    yield { type: 'result', stopReason: 'end_turn', finalText: 'Done.', durationMs: 9000 } as AgentStreamEvent;
  }

  const reactions = (of: SlackCall[], ts: string) =>
    of.filter((c) => c.method.startsWith('reactions.') && c.args.timestamp === ts).map((c) => label(c).slice(10));
  /** The states the header went through from `shown` on; the same state drawn again is no change. */
  const headerStates = (of: SlackCall[], ts: string, shown: string) =>
    of
      .filter((c) => c.method === 'chat.update' && c.args.ts === ts)
      .map(phase)
      .filter((state, i, all) => state !== (i === 0 ? shown : all[i - 1]));
  const at = (method: string, containing = '') =>
    calls.findIndex((c) => label(c).startsWith(method) && label(c).includes(containing));
  const infoLines = (what: string) =>
    vi
      .mocked((handler as any).logger.info)
      .mock.calls.filter((c: unknown[]) => c[0] === what)
      .map((c: unknown[]) => c[1] as any);
  const verbose = () => vi.spyOn(userSettingsStore, 'getUserDefaultLogVerbosity').mockReturnValue('verbose' as any);

  // Before (2026-12-24, the same harness): a new session asked the model after 8,000 ms, an existing one after
  // 2,700 ms; the session was free 1,200 ms after the last result.
  describe('what a turn waits for', () => {
    it('an existing session: the model is asked at once, and the last result frees the session', async () => {
      const threadTs = await existingSession();
      const turn = send(message('and now this', threadTs));
      await until(() => turn.settledAt !== undefined);
      expect(queries).toHaveLength(1);
      expect(queries[0].at - turn.sentAt).toBeLessThanOrEqual(350);
      expect((turn.settledAt as number) - last(results)).toBeLessThanOrEqual(200);
    });

    it('a new session waits for the one message its thread hangs on', async () => {
      const turn = send(message('hello there'));
      await until(() => turn.settledAt !== undefined);
      // One round trip, and the 20 ms the queue keeps between the calls that start before it.
      expect(queries[0].at - turn.sentAt).toBeLessThanOrEqual(RTT + 3 * 20);
      expect((turn.settledAt as number) - last(results)).toBeLessThanOrEqual(200);
      // Not the message's own thread: the new one, whose first message had to exist.
      const root = calls.find((c) => c.method === 'chat.postMessage' && !c.args.thread_ts);
      expect(root).toBeDefined();
      expect(queries[0].threadTs).not.toBe(root?.args.ts);
      expect(perThread(calls)[queries[0].threadTs]).toContain('stream');
    });

    it('one line per turn says where its time went', async () => {
      const threadTs = await existingSession();
      const info = vi.spyOn((handler as any).logger, 'info');
      const turn = send(message('and now this', threadTs));
      await until(() => turn.settledAt !== undefined);
      expect(infoLines('Turn timing')).toEqual([
        {
          sessionKey: expect.stringContaining(`${CHANNEL}:${threadTs}`),
          receivedToQueryMs: expect.any(Number),
          queryToInitMs: 0,
          initToFirstEventMs: 1000,
          lastResultToSettledMs: expect.any(Number),
          slackWaits: 0,
          slackWaitCalls: [],
        },
      ]);
      info.mockClear();
      const fresh = send(message('hello again'));
      await until(() => fresh.settledAt !== undefined);
      expect(infoLines('Turn timing')).toMatchObject([{ slackWaits: 1, slackWaitCalls: ['chat.postMessage'] }]);
    });
  });

  // The lists are the recording of the code before the display lane (2026-12-24, same script). Gone on purpose: the
  // "Dispatching…" message and its 🔍.
  describe('what a person sees, in the order they saw it before', () => {
    it('a turn in an existing session', async () => {
      verbose();
      const threadTs = await existingSession();
      script = () => working();
      const event = message('and now this', threadTs);
      const turn = send(event);
      await until(() => turn.settledAt !== undefined);
      await settle(5_000);

      expect(reactions(calls, event.ts)).toEqual(['add(eyes)', 'remove(eyes)', 'add(brain)']);
      expect(reactions(calls, threadTs)).toEqual([
        'remove(crescent_moon)',
        'remove(zzz)',
        'remove(white_check_mark)',
        'add(thinking_face)',
        'remove(thinking_face)',
        'add(gear)',
        'remove(gear)',
        'add(white_check_mark)',
      ]);
      expect(headerStates(calls, threadTs, '사용자 액션 대기')).toEqual([
        '생각 중',
        '',
        '결과 반영 중',
        '사용자 액션 대기',
      ]);
      expect(perThread(calls)).toEqual({ [threadTs]: ['stream'] });
      const stream = Object.values(perMessage(calls)).find((of) => of.some((c) => c.startsWith('chat.appendStream')));
      expect(stream).toEqual([
        'chat.appendStream(I will look.)',
        'chat.appendStream(\n\n🟢 *Bash 결과*\n`a.txt`)',
        'chat.appendStream(Done.)',
        'chat.stopStream',
      ]);
    });

    it('a new session: the thread it was asked in, the channel, the new thread', async () => {
      verbose();
      script = () => working();
      const event = message('hello there');
      const turn = send(event);
      await until(() => turn.settledAt !== undefined);
      await settle(5_000);
      const threadTs = queries[0].threadTs;

      expect(perThread(calls)).toEqual({
        root: [expect.stringContaining('hello there')],
        [event.ts]: ['post(🧵 새 스레드에서 작업을 시작합니다 →)'],
        [threadTs]: ['post(📎 기존 대화 컨텍스트를 새 스레드로 복사)', 'stream'],
      });
      expect(reactions(calls, event.ts)).toEqual(['add(eyes)', 'remove(crescent_moon)', 'remove(zzz)', 'remove(eyes)']);
      expect(reactions(calls, threadTs)).toEqual([
        'add(thinking_face)',
        'remove(thinking_face)',
        'add(gear)',
        'remove(gear)',
        'add(white_check_mark)',
      ]);
    });

    it('two quick messages in one thread: the first turn is closed on screen before the second opens', async () => {
      const threadTs = await existingSession();
      script = () => answer(queries.length === 1 ? 'first answer' : 'second answer');
      const first = send(message('one', threadTs));
      await settle(100);
      const second = send(message('two', threadTs));
      await until(() => first.settledAt !== undefined && second.settledAt !== undefined);
      // The queued message starts when the first one is over, not when Slack has drawn it.
      expect(queries).toHaveLength(2);
      expect(queries[1].at - results[0]).toBeLessThanOrEqual(200);
      await settle(10_000);

      const shown = calls
        .filter((c) => ['chat.startStream', 'chat.appendStream', 'chat.stopStream'].includes(c.method))
        .map((c) => (c.method === 'chat.appendStream' ? c.args.chunks[0].text : c.method));
      expect(shown).toEqual([
        'chat.startStream',
        'first answer',
        'chat.stopStream',
        'chat.startStream',
        'second answer',
        'chat.stopStream',
      ]);
    });

    it('the line that names the attached files keeps its place, and the model waits for the files only', async () => {
      const threadTs = await existingSession();
      (handler as any).fileHandler.downloadAndProcessFiles = async () => {
        await sleep(1_000);
        return [
          { path: '', name: 'a.txt', mimetype: 'text/plain', size: 1, isText: true, unavailable: 'download_failed' },
        ];
      };
      const turn = send({ ...message('read this', threadTs), files: [{ name: 'a.txt' }] });
      await until(() => turn.settledAt !== undefined);
      await settle(5_000);
      expect(queries[0].at - turn.sentAt).toBeLessThanOrEqual(1_050);
      expect(queries[0].prompt).toContain('a.txt');
      expect(perThread(calls)[threadTs]).toEqual(['post(📎 Processing 1 file(s):)', 'stream']);
    });

    it('files that cannot be read leave no mark of work on the message', async () => {
      const threadTs = await existingSession();
      (handler as any).inputProcessor.processFiles = async () => {
        await sleep(1_000);
        throw new Error('disk full');
      };
      const event = { ...message('read this', threadTs), files: [{ name: 'a.txt' }] };
      const failed = handler.handleMessage(event as any, say).then(
        () => undefined,
        (error: Error) => error.message,
      );
      await settle(10_000);
      expect(await failed).toBe('disk full');
      expect(queries).toHaveLength(0);
      expect(reactions(calls, event.ts).filter((r) => r.includes('brain'))).toEqual(['add(brain)', 'remove(brain)']);
    });
  });

  describe('a Slack that refuses or never answers', () => {
    const shownOnly = [
      'reactions.add',
      'reactions.remove',
      'chat.update',
      'chat.startStream',
      'chat.appendStream',
      'chat.stopStream',
      'chat.getPermalink',
      'agents.sessions.setStatus',
      'users.info',
    ];
    it.each(
      shownOnly.flatMap((method) => [[method, 'reject'] as const, [method, 'hang'] as const]),
    )('%s: %s — neither this turn nor the next waits or fails', async (method, how) => {
      const threadTs = await existingSession();
      broken.set(method, how);
      for (const text of ['one', 'two']) {
        queries.length = 0;
        const turn = send(message(text, threadTs));
        await until(() => turn.settledAt !== undefined);
        expect(queries).toHaveLength(1);
        expect(queries[0].at - turn.sentAt).toBeLessThanOrEqual(350);
        expect((turn.settledAt as number) - last(results)).toBeLessThanOrEqual(200);
        await settle(1_000);
      }
      const session = claude.getSession(CHANNEL, threadTs);
      expect(session).toMatchObject({ activityState: 'idle' });
      expect(session?.lastTurnError).toBeUndefined();
    });

    it('a slow answer: the turn is over at once, its stream closes behind the answer, the next one opens behind that', async () => {
      const threadTs = await existingSession();
      script = () => answer(queries.length === 1 ? 'first answer' : 'second answer');
      slow.set('chat.appendStream', 4_000);
      const first = send(message('one', threadTs));
      const second = send(message('two', threadTs));
      await until(() => first.settledAt !== undefined && second.settledAt !== undefined);
      expect(queries[1].at - results[0]).toBeLessThanOrEqual(200);
      await settle(20_000);
      const writes = calls.filter((c) => /^chat\.(start|append|stop)Stream$/.test(c.method));
      expect(writes.map((c) => c.args.chunks?.[0]?.text ?? c.method)).toEqual([
        'chat.startStream',
        'first answer',
        'chat.stopStream',
        'chat.startStream',
        'second answer',
        'chat.stopStream',
      ]);
      // Behind the answer Slack took, not beside it.
      expect(writes[2].at - writes[1].at).toBeGreaterThanOrEqual(4_000);
      expect(perThread(calls)[threadTs]).toEqual(['stream', 'stream']);
    });

    it.each([
      'hangs',
      'throws',
    ])('the link to a posted answer %s: the thread goes on and nothing is unhandled', async (how) => {
      const threadTs = await existingSession();
      const warn = vi.spyOn((handler as any).streamExecutor.logger, 'warn');
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      broken.set('chat.appendStream', 'reject');
      if (how === 'hangs') broken.set('chat.getPermalink', 'hang');
      else
        (handler as any).slackApi.getPermalink = () => {
          throw new Error('no permalink');
        };
      try {
        const turn = send(message('one', threadTs));
        await until(() => turn.settledAt !== undefined);
        await settle(3_000);
        // The answer was posted; the turn is closed on screen although its link is not there.
        expect(perThread(calls)[threadTs]).toEqual(['stream', 'post(the answer)']);
        expect(at('chat.stopStream')).toBeGreaterThan(at('chat.appendStream'));
        expect(unhandled).not.toHaveBeenCalled();
        if (how === 'throws')
          expect(warn).toHaveBeenCalledWith('Display step failed', expect.objectContaining({ error: 'no permalink' }));
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('what the stream does not take is posted instead, in the same order', async () => {
      verbose();
      const threadTs = await existingSession();
      script = () => working();
      broken.set('chat.appendStream', 'reject');
      const turn = send(message('one', threadTs));
      await until(() => turn.settledAt !== undefined);
      await settle(5_000);
      const posts = calls.filter((c) => c.method === 'chat.postMessage' && c.args.thread_ts === threadTs);
      expect(posts.map((c) => c.args.text)).toEqual([
        expect.stringContaining('I will look.'),
        expect.stringContaining('Bash 결과'),
        expect.stringContaining('Done.'),
      ]);
    });

    it('an answer neither the stream nor a post takes is not lost in silence', async () => {
      const threadTs = await existingSession();
      const error = vi.spyOn((handler as any).streamExecutor.logger, 'error');
      broken.set('chat.appendStream', 'reject');
      broken.set('chat.postMessage', 'reject once');
      const turn = send(message('one', threadTs));
      await until(() => turn.settledAt !== undefined);
      await settle(5_000);
      expect(perThread(calls)[threadTs]).toEqual(['stream', 'post(the answer)', expect.stringContaining('❌')]);
      expect(error).toHaveBeenCalledWith('The turn’s text could not be shown in Slack', expect.anything());
    });

    it('shutdown waits for what is still on its way, and no longer than its bound', async () => {
      verbose();
      const threadTs = await existingSession();
      const turn = send(message('one', threadTs));
      await until(() => turn.settledAt !== undefined);
      let flushed: boolean | undefined;
      void handler.flushDisplay(2_000).then((all) => {
        flushed = all;
      });
      await until(() => flushed !== undefined);
      expect(flushed).toBe(true);
      expect(at('chat.stopStream')).toBeGreaterThan(at('chat.appendStream', 'the answer'));
      expect(last(reactions(calls, threadTs))).toBe('add(white_check_mark)');

      broken.set('chat.stopStream', 'hang');
      const stuck = send(message('two', threadTs));
      await until(() => stuck.settledAt !== undefined);
      flushed = undefined;
      const from = Date.now();
      void handler.flushDisplay(2_000).then((all) => {
        flushed = all;
      });
      await until(() => flushed !== undefined);
      expect(flushed).toBe(false);
      expect(Date.now() - from).toBeLessThanOrEqual(2_000);
    });
  });

  it('a stop while the turn is prepared: the model is not asked, and no spinner or 👀 stays', async () => {
    const threadTs = await existingSession();
    (handler as any).fileHandler.downloadAndProcessFiles = async () => {
      await sleep(3_000);
      return [];
    };
    const event = { ...message('read this', threadTs), files: [{ name: 'a.txt' }] };
    const turn = send(event);
    await settle(1_000);
    send(message('!', threadTs));
    await until(() => turn.settledAt !== undefined);
    await settle(5_000);

    expect(queries).toHaveLength(0);
    expect(reactions(calls, event.ts)).toEqual(['add(eyes)', 'remove(eyes)', 'add(brain)', 'remove(brain)']);
    expect(at('chat.startStream')).toBe(-1);
    const statuses = calls.filter((c) => c.method === 'agents.sessions.setStatus').map((c) => c.args.status);
    expect(last(statuses)).toBe('active');
    expect(claude.getSession(CHANNEL, threadTs)?.activityState).toBe('idle');
  });

  describe('the title comes while the turn runs', () => {
    const session = () => claude.getSession(CHANNEL, queries[0].threadTs);
    const titled = () => calls.filter((c) => c.method === 'chat.update').map((c) => String(c.args.text));

    it('the session starts under the message’s own words and takes the model’s title when it comes', async () => {
      script = () => working();
      send(message('hello there'));
      await until(() => queries.length === 1);
      expect(session()?.title).toBe('hello there');
      await settle(CLASSIFIER_MS + 1_000);
      expect(session()?.title).toBe('Model title');
      expect(last(titled())).toContain('Model title');
    });

    it('a title someone gave the session meanwhile stays', async () => {
      script = () => working();
      send(message('hello there'));
      await until(() => queries.length === 1);
      claude.updateSessionTitle(CHANNEL, queries[0].threadTs, 'My own title');
      await settle(CLASSIFIER_MS + 1_000);
      expect(session()?.title).toBe('My own title');
    });

    it('the title of a conversation that was started over does not name the one after it', async () => {
      const titles = ['The old conversation', 'The new conversation'];
      let asked = 0;
      (claude as any).dispatchOneShot = async () => {
        const title = titles[asked++];
        await sleep(CLASSIFIER_MS);
        return JSON.stringify({ title, size: 'large' });
      };
      const first = send(message('hello there'));
      await until(() => first.settledAt !== undefined);
      const { threadTs } = queries[0];
      // The SDK's own id, which the scripted stream does not store: without one there is nothing to start over from.
      (session() as { sessionId?: string }).sessionId = 'sdk-first';
      const again = send(message('new hello there', threadTs));
      await until(() => queries.length === 2);
      expect(asked).toBe(2);
      await until(() => Date.now() - first.sentAt >= CLASSIFIER_MS + 500);
      expect(session()?.title).toBe('hello there');
      await until(() => again.settledAt !== undefined);
      await settle(CLASSIFIER_MS);
      expect(session()?.title).toBe('The new conversation');
    });

    it('a block by the safeguards that comes late stops the running turn and halts the session', async () => {
      let aborted = false;
      script = async function* (signal) {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        yield* working();
      };
      (claude as any).dispatchOneShot = async () => {
        await sleep(CLASSIFIER_MS);
        return "API Error: Opus 5.5 (1M context)'s safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nDetails: `[reasoning_extraction]`\n\nRequest ID: req_late";
      };
      const turn = send(message('hello there'));
      await until(() => queries.length === 1);
      expect(session()?.safeguardHalt).toBeUndefined();
      await until(() => turn.settledAt !== undefined);
      await settle(5_000);

      expect(aborted).toBe(true);
      expect((turn.settledAt as number) - turn.sentAt).toBeLessThanOrEqual(RTT + CLASSIFIER_MS + 200);
      expect(session()?.safeguardHalt).toMatchObject({ requestId: 'req_late' });
      const posts = calls.filter((c) => c.method === 'chat.postMessage' && c.args.thread_ts === queries[0].threadTs);
      expect(posts.map((c) => String(c.args.text)).join('\n')).toContain('세이프가드 에러');
    });
  });
});
