// @vitest-environment happy-dom
/** .prd/49 D13 — the line under the chat: what the agent does now, for how long, and the task in hand. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONV_NOW_CSS, CONV_NOW_JS } from '../conv-now-client';

const NOW = 1_800_000_000_000;
const doc = (globalThis as any).document;
type Now = { tool: string; verb: string; what: string; ms: number; task?: string; count?: string } | null;

function load(page: Record<string, unknown> = {}) {
  const env: Record<string, unknown> = {
    _wl: null,
    _psec: 'conv',
    _panelAgent: '',
    panelSessionKey: 'k',
    panelConvId: 'conv-1',
    _sessionCache: {},
    formatDuration: (ms: number) => `${Math.floor(ms / 1000)}초`,
    esc: (s: unknown) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;'),
    escAttr: (s: unknown) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/"/g, '&quot;'),
    ...page,
  };
  return new Function(...Object.keys(env), `${CONV_NOW_JS}\nreturn { convNowOf, convNowWhat, paintConvNow };`)(
    ...Object.values(env),
  ) as {
    convNowOf(s: unknown, entries: unknown, now: number): Now;
    convNowWhat(tool: string, text: string): string;
    paintConvNow(s: unknown, hold: boolean): void;
  };
}
const working = { activityState: 'working' };
const tool = (name: string, text: string, ago: number, extra = {}) => ({
  kind: 'tool',
  tool: name,
  text,
  ts: NOW - ago,
  ...extra,
});

describe('convNowOf', () => {
  const { convNowOf, convNowWhat } = load();

  it('the tool that runs, what it was asked and since when; a subagent’s own work is not the main agent’s', () => {
    const entries = [
      tool('Read', 'Read {"file_path":"a.ts"}', 90_000),
      tool('Bash', 'Bash {"command":"npx vitest run","timeout":60000}', 42_000),
      tool('Grep', 'Grep {}', 1_000, { agentId: 'sub' }),
    ];
    expect(convNowOf(working, entries, NOW)).toMatchObject({
      tool: 'Bash',
      verb: '실행 중',
      what: 'npx vitest run',
      ms: 42_000,
    });
  });

  it('thinks once the tool answered', () => {
    const entries = [
      tool('Bash', 'Bash {}', 9_000),
      { kind: 'tool_result', tool: 'Bash', text: 'ok', ts: NOW - 3_000 },
    ];
    expect(convNowOf(working, entries, NOW)).toMatchObject({ tool: '', verb: '생각 중', ms: 3_000 });
  });

  it('without the work log it names the last tool and does not claim it still runs', () => {
    const s = {
      ...working,
      activeLegStartedAtMs: NOW - 60_000,
      agentRoot: { lastTool: 'mcp__slack-mcp__send_file', lastToolAt: NOW - 5_000 },
    };
    expect(convNowOf(s, null, NOW)).toMatchObject({ tool: 'send_file', verb: '마지막 도구', ms: 5_000 });
    // A tool of an earlier turn is not this one's.
    expect(convNowOf({ ...s, activeLegStartedAtMs: NOW - 1_000 }, null, NOW)).toMatchObject({
      verb: '생각 중',
      ms: 1_000,
    });
  });

  it('a new turn does not run the last one’s tool: what came before it says nothing of now', () => {
    const s = { ...working, activeLegStartedAtMs: NOW - 5_000 };
    const before = tool('Bash', 'Bash {"command":"npm test"}', 60_000);
    expect(convNowOf(s, [before], NOW)).toMatchObject({ tool: '', verb: '생각 중', ms: 5_000 });
    expect(convNowOf(s, [before, tool('Read', '', 2_000)], NOW)).toMatchObject({ tool: 'Read', verb: '실행 중' });
  });

  it('starting a subagent is the main agent’s own work', () => {
    expect(convNowOf(working, [tool('Agent', '', 2_000, { agentRef: 'tu_1' })], NOW)).toMatchObject({ tool: 'Agent' });
  });

  it('the task in hand and how many are done', () => {
    const tasks = [
      { content: 'a', status: 'completed' },
      { content: 'b', activeForm: 'Fixing b', status: 'in_progress' },
      { content: 'c', status: 'pending' },
    ];
    expect(convNowOf({ ...working, tasks }, [], NOW)).toMatchObject({ task: 'Fixing b', count: '1/3' });
  });

  it('nothing while the session does not work', () => {
    expect(convNowOf({ activityState: 'idle' }, [tool('Bash', '', 1)], NOW)).toBeNull();
    expect(convNowOf(null, [], NOW)).toBeNull();
  });

  it('reads an argument out of an entry cut short', () => {
    expect(convNowWhat('Bash', 'Bash {"command":"echo \\"hi\\"\\n ls -la /very/lo')).toBe('echo "hi" ls -la /very/lo');
    expect(convNowWhat('X', 'X {"n":1}')).toBe('');
  });
});

describe('paintConvNow', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    doc.body.innerHTML = '<div id="conv-now" hidden></div>';
  });
  afterEach(() => vi.useRealTimers());
  const line = () => doc.getElementById('conv-now');

  it('ticks while the session works, escapes what it shows, and goes when it stops', () => {
    const s: Record<string, unknown> = { ...working };
    const { paintConvNow } = load({
      _sessionCache: { k: s },
      _wl: { convId: 'conv-1', entries: [tool('Bash', 'Bash {"command":"<img src=x>"}', 41_000)] },
    });
    paintConvNow(s, false);
    expect(line().hidden).toBe(false);
    expect(line().textContent).toContain('41초');
    expect(line().querySelector('img')).toBeNull();
    vi.advanceTimersByTime(1_000);
    expect(line().textContent).toContain('42초');
    s.activityState = 'idle';
    vi.advanceTimersByTime(1_000);
    expect(line().hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('another card’s work log, still held after a switch, is not this one’s', () => {
    const { paintConvNow } = load({ _wl: { convId: 'conv-0', entries: [tool('Bash', '', 1_000)] } });
    paintConvNow(working, false);
    expect(line().textContent).toContain('생각 중');
    expect(line().textContent).not.toContain('Bash');
  });

  it('not while something waits on the reader, nor for a subagent', () => {
    const { paintConvNow } = load();
    paintConvNow(working, true);
    expect(line().hidden).toBe(true);
    load({ _panelAgent: 'a1' }).paintConvNow(working, false);
    expect(line().hidden).toBe(true);
  });

  it('its words start right of the 보낸 지시 button, which floats over its left end', () => {
    expect(CONV_NOW_CSS).toContain('#slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 58px; }');
    expect(CONV_NOW_CSS).toContain('#slide-panel:has(.ih-dock:not([hidden])) .conv-now { padding-left: 70px; }');
  });
});
