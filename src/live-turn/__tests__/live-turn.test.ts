/** The running turn as the dashboard's chat shows it (.prd/49 D19 · D20), from the frames the CLI sends. */
import { afterEach, describe, expect, it } from 'vitest';
import { beginLiveTurn, endedLegOf, type LiveTurnHandle, liveTurnOf, setLiveTurnListener } from '../live-turn';

const KEY = 'C1:1.1';
const T0 = 1_800_000_000_000;
let at = T0;
const session = () => ({ conversationId: 'conv-1', activeLegStartedAtMs: T0 - 5_000 });
const view = (cols = 200) => liveTurnOf(KEY)?.view(cols);

const stream = (event: Record<string, unknown>, extra = {}) => ({
  type: 'stream_event',
  parent_tool_use_id: null,
  event,
  ...extra,
});
const start = (usage = { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 9000 }) =>
  stream({ type: 'message_start', message: { id: 'm', usage: { output_tokens: 1, ...usage } } });
const block = (index: number, content_block: Record<string, unknown>) =>
  stream({ type: 'content_block_start', index, content_block });
const delta = (index: number, d: Record<string, unknown>) => stream({ type: 'content_block_delta', index, delta: d });
const usage = (output_tokens: number) => stream({ type: 'message_delta', usage: { output_tokens } });
const stop = () => stream({ type: 'message_stop' });
const assistant = (...content: unknown[]) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { id: 'm', model: 'claude-opus-5-6', usage: { input_tokens: 2, output_tokens: 1 }, content },
});
const call = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input });
const result = (id: string, content = 'ok', is_error = false, tool_use_result?: unknown) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
  ...(tool_use_result ? { tool_use_result } : {}),
});

describe('a live turn', () => {
  let turn: LiveTurnHandle;
  const send = (...frames: Array<Record<string, unknown>>) => {
    for (const frame of frames) turn.frame(frame, at);
  };
  const begin = (runs = { model: 'claude-opus-5-6[1m]', effort: 'xhigh' }) => {
    at = T0;
    turn = beginLiveTurn(KEY, session(), runs, at);
  };
  afterEach(() => {
    turn.end();
    setLiveTurnListener(undefined);
  });

  it('keeps the model and the effort it started with, whatever the session is set to meanwhile', () => {
    const s = { ...session(), model: 'claude-opus-5-6[1m]', effort: 'xhigh' };
    const runs = { model: s.model, effort: s.effort };
    turn = beginLiveTurn(KEY, s, runs, T0);
    s.model = 'claude-sonnet-5-6';
    s.effort = 'low';
    runs.model = 'claude-sonnet-5-6';
    expect(view()).toMatchObject({ model: 'claude-opus-5-6[1m]', effort: 'xhigh', startedAt: T0 - 5_000 });
  });

  it('says what it does now, and since when', () => {
    begin();
    expect(view()).toMatchObject({ phase: 'Working', since: T0, out: 0, up: 0, down: 0 });
    at += 1_000;
    send(start(), block(0, { type: 'thinking' }));
    expect(view()).toMatchObject({ phase: 'Thinking', since: at });
    at += 1_000;
    send(delta(0, { type: 'thinking_delta', thinking: 'hm' }));
    expect(view()).toMatchObject({ phase: 'Thinking', since: at - 1_000 });
    send(block(1, { type: 'tool_use', id: 'a', name: 'Read', input: {} }));
    expect(view()).toMatchObject({ phase: 'Working', activity: { header: '● Preparing to read file', rows: [] } });
    send(delta(1, { type: 'input_json_delta', partial_json: '{"file_path":"/w/a.ts"' }));
    expect(view()?.activity?.header).toBe('● Preparing to read a.ts');
    at += 1_000;
    send(assistant(call('a', 'Read', { file_path: '/w/a.ts' })), usage(528), stop());
    expect(view()).toMatchObject({ phase: 'Running', since: at, activity: { header: '● Reading a.ts' } });
    at += 1_000;
    send(result('a'));
    expect(view()).toMatchObject({ phase: 'Working', since: at, activity: { header: '● Read a.ts' } });
    send(start(), block(0, { type: 'text', text: '' }), delta(0, { type: 'text_delta', text: 'Now ' }));
    // The model speaks: what it did stays in view until it does something else.
    expect(view()).toMatchObject({ phase: 'Generating', activity: { header: '● Read a.ts' } });
    send(stop(), start(), block(0, { type: 'tool_use', id: 'b', name: 'Bash', input: {} }));
    expect(view()?.activity?.header).toBe('● Writing a command');
  });

  it('a text without a word in it ends no group', () => {
    const silent = (id: string, file_path: string) => [
      start(),
      block(0, { type: 'text', text: '' }),
      delta(0, { type: 'text_delta', text: '\n\n' }),
      block(1, { type: 'tool_use', id, name: 'Read', input: {} }),
      assistant({ type: 'text', text: '\n\n' }),
      assistant(call(id, 'Read', { file_path })),
      stop(),
      result(id),
    ];
    begin();
    send(...silent('a', '/w/a.ts'), ...silent('b', '/w/b.ts'));
    expect(view()?.activity?.header).toBe('● Read a.ts, b.ts');
    // Nor where messages come whole alone.
    begin();
    const whole = (id: string, ...content: object[]) => ({
      ...assistant(),
      message: { ...assistant().message, id, content },
    });
    send(whole('m1', call('a', 'Read', { file_path: '/w/a.ts' })), result('a'));
    send(whole('m2', { type: 'text', text: ' ' }, call('b', 'Read', { file_path: '/w/b.ts' })), result('b'));
    expect(view()?.activity?.header).toBe('● Read a.ts, b.ts');
    send(whole('m3', { type: 'text', text: 'So' }, call('c', 'Read', { file_path: '/w/c.ts' })));
    expect(view()?.activity?.header).toBe('● Reading c.ts');
    // A block can begin with its words.
    begin();
    send(...silent('a', '/w/a.ts'), start(), block(0, { type: 'text', text: 'So' }));
    send(block(1, { type: 'tool_use', id: 'b', name: 'Read', input: {} }));
    expect(view()?.activity?.header).toBe('● Preparing to read file');
  });

  it('counts what the model wrote: an estimate while it writes, the reported count once the call ends', () => {
    begin();
    send(start({ input_tokens: 2, cache_creation_input_tokens: 40, cache_read_input_tokens: 9000 }));
    send(block(0, { type: 'thinking' }));
    send({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 64, estimated_tokens_delta: 64 });
    expect(view()).toMatchObject({ up: 42, down: 64, out: 64 });
    // The text of the same thinking is not counted again.
    send(delta(0, { type: 'thinking_delta', thinking: 'x'.repeat(40) }));
    expect(view()?.down).toBe(64);
    send(block(1, { type: 'text' }), delta(1, { type: 'text_delta', text: `${'a'.repeat(40)}가나다` }));
    expect(view()?.down).toBe(64 + 10 + 3);
    send(usage(528));
    expect(view()).toMatchObject({ down: 528, out: 528 });
    send(stop());
    expect(view()).toMatchObject({ down: 528, out: 528 });
    send(start(), usage(100));
    expect(view()).toMatchObject({ down: 100, out: 628 });
  });

  it('a call cut off half-way leaves with its message; what it had written counts', () => {
    begin();
    send(start(), block(0, { type: 'tool_use', id: 'a', name: 'Bash', input: {} }));
    send(delta(0, { type: 'input_json_delta', partial_json: 'x'.repeat(400) }));
    send(start());
    expect(view()).toMatchObject({ out: 100, down: 0 });
    expect(view()?.activity).toBeUndefined();
  });

  it('a change says its lines, a failed command its exit code', () => {
    begin();
    send(assistant(call('e', 'Edit', { file_path: '/w/a.ts' }), call('w', 'Write', { file_path: '/w/n.md' })));
    send(result('e', 'ok', false, { structuredPatch: [{ lines: [' x', '+a', '+b', '-c'] }] }));
    send(result('w', 'ok', false, { type: 'create', content: '1\n2\n3\n', structuredPatch: [] }));
    send(assistant(call('b', 'Bash', { command: 'npm test' })), result('b', 'Exit code 1\nlog\n2 failed', true));
    expect(view()?.activity?.rows).toEqual(['Edited a.ts +2/-1', 'Wrote n.md +3', 'Exited 1 npm test']);
  });

  it('what goes on in the background was started: its result says only that', () => {
    begin();
    send(
      assistant(call('a', 'Agent', { description: 'Review' })),
      result('a', 'launched', false, { status: 'async_launched' }),
      assistant(call('b', 'Bash', { command: 'npm run dev' })),
      result('b', 'Command running in background', false, { stdout: '', backgroundTaskId: 'b1' }),
      assistant(call('c', 'Agent', { description: 'Look' })),
      result('c', 'found it', false, { status: 'completed' }),
      assistant(call('d', 'Agent', { description: 'Build' })),
      result('d', 'launched', false, { status: 'remote_launched' }),
      // It prints another one's words: it did not start in the background, and the CLI's account of it says so.
      assistant(call('e', 'Bash', { command: 'make log' })),
      result('e', 'Command running in background with ID: b1', false, { stdout: 'Command running …', stderr: '' }),
    );
    expect(view()?.activity?.rows).toEqual([
      'Started agent Review',
      'Started npm run dev',
      'Ran agent Look',
      'Started agent Build',
      'Running make log',
    ]);
    // Two results in one message come without the CLI's own account: their words say it.
    begin();
    const said = (id: string, content: string) => ({ type: 'tool_result', tool_use_id: id, content });
    send(assistant(call('a', 'Bash', { command: 'npm run dev' }), call('b', 'Bash', { command: 'npm test' })), {
      type: 'user',
      message: {
        content: [
          said('a', 'Command running in background with ID: b1. Output is …'),
          said('b', 'it was running in background'),
        ],
      },
    });
    expect(view()?.activity?.rows).toEqual(['Started npm run dev', 'Running npm test']);
  });

  it('a subagent’s own frames are not the main agent’s', () => {
    begin();
    send(assistant(call('t', 'Agent', { description: 'Review' })));
    const before = view();
    send(
      { ...start(), parent_tool_use_id: 't' },
      { ...assistant(call('x', 'Bash', { command: 'ls' })), parent_tool_use_id: 't' },
      { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 9, estimated_tokens_delta: 9 },
    );
    expect(view()).toEqual(before);
    expect(before).toMatchObject({ phase: 'Running', activity: { header: '● Running agent Review' } });
  });

  it('works without partial frames too, by what the whole messages say', () => {
    begin();
    send({
      ...assistant({ type: 'text', text: 'a'.repeat(400) }),
      message: { ...assistant().message, id: 'm1', content: [{ type: 'text', text: 'a'.repeat(400) }] },
    });
    send({
      ...assistant(),
      message: { ...assistant().message, id: 'm2', content: [call('b', 'Bash', { command: 'ls' })] },
    });
    expect(view()).toMatchObject({ phase: 'Running', activity: { header: '● Running ls' } });
    expect(view()?.out).toBeGreaterThanOrEqual(100);
  });

  it('compacting; after its answer it waits only while background work is live, else it ends', () => {
    begin();
    send({ type: 'system', subtype: 'status', status: 'compacting' });
    expect(view()?.phase).toBe('Compacting');
    send({ type: 'system', subtype: 'status', status: null });
    expect(view()?.phase).toBe('Working');
    const tasks = (...list: object[]) => send({ type: 'system', subtype: 'background_tasks_changed', tasks: list });
    // A watcher is never waited for.
    tasks({ task_id: 'w', task_type: 'local_bash', ambient: true });
    send({ type: 'result', subtype: 'success', parent_tool_use_id: null });
    expect(view()?.phase).toBe('Finishing');
    tasks({ task_id: 'a', task_type: 'local_agent' }, { task_id: 'b', task_type: 'local_bash' });
    expect(view()?.phase).toBe('Waiting');
    tasks();
    expect(view()?.phase).toBe('Finishing');
    // The background work's report opens another round of the same turn.
    send({ type: 'system', subtype: 'init' });
    expect(view()?.phase).toBe('Working');
  });

  it('is there while it runs and gone at its end; the end of an older one does not take a newer one away', () => {
    const told: string[] = [];
    setLiveTurnListener((key, what) => told.push(`${key} ${what}`));
    begin();
    const older = turn;
    send(start());
    turn = beginLiveTurn(KEY, session(), { model: 'gpt-6-astra' }, at);
    older.end();
    older.frame(start(), at);
    expect(view()?.model).toBe('gpt-6-astra');
    turn.end();
    expect(liveTurnOf(KEY)).toBeUndefined();
    expect(told).toEqual([`${KEY} started`, `${KEY} moved`, `${KEY} started`, `${KEY} ended`]);
  });

  it('belongs to the session it was started in, which knows the leg that ended', () => {
    const s = session();
    at = T0;
    turn = beginLiveTurn(KEY, s, {}, at);
    expect(liveTurnOf(KEY)?.session).toBe(s);
    expect(endedLegOf(s)).toBeUndefined();
    turn.end();
    expect(endedLegOf(s)).toBe(T0 - 5_000);
    // Another query of the same leg: it runs again.
    turn = beginLiveTurn(KEY, s, {}, at);
    expect(endedLegOf(s)).toBeUndefined();
    expect(endedLegOf(session())).toBeUndefined();
  });

  it('reads nothing but the live background work until the CLI takes up its prompt', () => {
    const told: string[] = [];
    const before = [start(), usage(400), assistant(call('a', 'Read', { file_path: '/w/old.ts' })), result('a'), stop()];
    for (const takenUp of [{ type: 'command_lifecycle', state: 'started', command_uuid: 'u1' }, undefined]) {
      turn = beginLiveTurn(KEY, session(), { model: 'gpt-6-astra' }, at, 'u1');
      setLiveTurnListener((_, what) => told.push(what));
      send({ type: 'command_lifecycle', state: 'queued', command_uuid: 'u1' }, ...before);
      send({ type: 'command_lifecycle', state: 'started', command_uuid: 'other' }, { type: 'result' });
      expect(told).toEqual([]);
      expect(view()).toMatchObject({ phase: 'Working', out: 0, up: 0, down: 0 });
      send({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b', task_type: 'local_bash' }] });
      // Its receipt says so; without one, the stamp on the first frame of the answer.
      if (takenUp) send(takenUp, start());
      else send({ ...start(), user_message_uuid: 'u1' });
      send(usage(20), stop(), { type: 'result' });
      expect(view()).toMatchObject({ phase: 'Waiting', out: 20 });
      setLiveTurnListener(undefined);
      told.length = 0;
    }
  });

  it('leaves the calls out for whoever may not see them, and never writes them out', () => {
    begin();
    send(assistant(call('a', 'Bash', { command: 'ls' })));
    // The tool's name alone, as the card says it.
    expect(liveTurnOf(KEY)?.view()).toMatchObject({ phase: 'Running', model: 'claude-opus-5-6[1m]', tool: 'Bash' });
    expect(liveTurnOf(KEY)?.view()).not.toHaveProperty('activity');
    expect(view()).not.toHaveProperty('tool');
  });

  it('reads a whole message in its order: what stands before its text belongs to the calls before', () => {
    begin();
    const read = (id: string) => call(id, 'Read', { file_path: `/w/${id}.ts` });
    const content = [read('b'), { type: 'text', text: 'Now the tests.' }, call('c', 'Bash', { command: 'npm test' })];
    send(assistant(read('a')), result('a'), { ...assistant(), message: { ...assistant().message, id: 'm2', content } });
    expect(view()?.activity).toEqual({ header: '● Running npm test', rows: [] });
  });

  it('is done compacting at the boundary too, and says no tool’s name with a key in it', () => {
    begin();
    send({ type: 'system', subtype: 'status', status: 'compacting' });
    expect(view()?.phase).toBe('Compacting');
    send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } });
    expect(view()?.phase).toBe('Working');
    send(assistant(call('a', `mcp__v-ghp_${'a1b2'.repeat(6)}__look_up`, {})));
    expect(liveTurnOf(KEY)?.view().tool).toBe('a tool');
    send(assistant(call('b', `mcp__v__${'long_'.repeat(60)}`, {})));
    expect(liveTurnOf(KEY)?.view().tool?.length).toBeLessThanOrEqual(80);
  });

  it('counts the words a block begins with', () => {
    begin();
    send(start(), block(0, { type: 'text', text: 'a'.repeat(400) }));
    expect(view()?.down).toBe(100);
  });

  it('counts what was sent by each number as it comes; a zero says nothing', () => {
    begin();
    const zero = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const said = (usage: object) => send(stream({ type: 'message_delta', usage }));
    send(start(zero));
    said({ input_tokens: 12, output_tokens: 0 });
    expect(view()?.up).toBe(12);
    said({ input_tokens: null, cache_creation_input_tokens: 4_000 });
    expect(view()?.up).toBe(4_012);
    said({ input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 7 });
    expect(view()).toMatchObject({ up: 4_020, down: 7 });
  });

  it('never throws into the turn, whatever a frame holds', () => {
    begin();
    for (const frame of [
      {},
      { type: 'stream_event' },
      stream({ type: 'content_block_start' }),
      stream({ type: 'content_block_delta', index: 9, delta: null }),
      { type: 'assistant', message: null },
      { type: 'assistant', message: { content: 'text' } },
      { type: 'user', message: { content: [null, { type: 'tool_result' }] } },
      { type: 'system' },
    ]) {
      expect(() => send(frame as Record<string, unknown>)).not.toThrow();
    }
    setLiveTurnListener(() => {
      throw new Error('listener');
    });
    expect(() => send(start())).not.toThrow();
  });
});
