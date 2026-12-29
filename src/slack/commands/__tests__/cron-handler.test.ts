/**
 * CronCommandHandler — `cron`/`schedule` as a first-class user command.
 *
 * Why a command: typing `cron` as plain text goes through the model dispatch
 * path where autogoal can promote it to a session goal (observed live:
 * "Autogoal: 이 지시를 goal로 설정했습니다 — cron"). Commands are routed in
 * slack-handler BEFORE session dispatch/autogoal, so a command can never be
 * swallowed as a goal. Trace: session goal "cron 스케줄러 관리 UI" drift #3.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../user-settings-store', async () => {
  // The REAL refusal table (retired gpt-5.5, fake grok [1m]) so the refusal
  // text under test is production text, not a hand-written string.
  const { resolveModelInputCompatibility } = await vi.importActual<typeof import('../../../metrics/model-profile')>(
    '../../../metrics/model-profile',
  );
  const resolve = (input: string) => {
    const map: Record<string, string> = {
      'gpt-6.2-sol': 'gpt-6.2-sol',
      gpt: 'gpt-6.2-sol',
      opus: 'claude-opus-4-8',
      'claude-fable-5': 'claude-fable-5',
    };
    return map[input] ?? null;
  };
  return {
    AVAILABLE_MODELS: ['claude-fable-5', 'claude-opus-4-8', 'claude-sonnet-4-6', 'gpt-6.2-sol'],
    userSettingsStore: {
      resolveModelInput: vi.fn(resolve),
      resolveModelInputWithRefresh: vi.fn(async (input: string) => resolve(input)),
      resolveModelInputDetailedWithRefresh: vi.fn(async (input: string) => {
        const compat = resolveModelInputCompatibility(input);
        if (compat && 'rejectedReason' in compat) {
          return { status: 'rejected', rejectedReason: compat.rejectedReason, suggestedModel: compat.suggestedModel };
        }
        const id = resolve(input);
        return id ? { status: 'accepted', modelId: id } : { status: 'unknown' };
      }),
    },
  };
});

vi.mock('../../../admin-utils', () => ({
  isAdminUser: vi.fn((u: string) => u === 'U_ADMIN'),
}));

const runJobNow = vi.fn().mockResolvedValue({ ok: true, message: 'fired' });
vi.mock('../../../cron-scheduler', () => ({
  getActiveCronScheduler: vi.fn(() => ({ runJobNow })),
}));

import { CronStorage } from 'somalib/cron/cron-storage';
import { CronCommandHandler } from '../cron-handler';
import type { CommandContext } from '../types';

let tmpFile: string;
let storage: CronStorage;
let handler: CronCommandHandler;

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    user: 'U_ALICE',
    channel: 'C123',
    threadTs: 'thread123',
    text: '',
    say: vi.fn().mockResolvedValue({ ts: 'msg_ts' }),
    ...overrides,
  };
}

function saidText(ctx: CommandContext): string {
  const calls = (ctx.say as any).mock.calls;
  // Card renders put structure in blocks; include both surfaces for assertions.
  return calls.map((c: any[]) => `${c[0].text ?? ''}\n${JSON.stringify(c[0].blocks ?? [])}`).join('\n');
}

beforeEach(() => {
  tmpFile = path.join(os.tmpdir(), `cron-cmd-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  storage = new CronStorage(tmpFile);
  handler = new CronCommandHandler(tmpFile);
});

afterEach(() => {
  for (const f of [tmpFile, tmpFile + '.tmp', tmpFile.replace(/\.json$/, '-history.json')]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
  vi.clearAllMocks();
});

function seed(over: Record<string, any> = {}) {
  return storage.addJob({
    name: 'daily-report',
    expression: '0 9 * * 1-5',
    prompt: 'morning report',
    owner: 'U_ALICE',
    channel: 'C111',
    threadTs: null,
    ...over,
  });
}

describe('canHandle', () => {
  it.each([
    'cron',
    'CRON',
    '/cron',
    'schedule',
    'scheduler',
    '크론',
    '스케줄',
    '스케쥴',
    '스케줄러',
    '스케쥴러',
    'cron list',
    'cron model daily gpt-6.2-sol',
    'cron target daily dm',
    'cron delete daily',
    'cron help',
  ])('handles %s', (text) => {
    expect(handler.canHandle(text)).toBe(true);
  });

  it.each([
    'cron 등록해줘',
    '크론 잡 하나 만들어줘',
    'schedule a meeting tomorrow',
    'cronjob이 뭐야',
    'model gpt-6.2-sol',
    'goal list',
  ])('does NOT handle %s (falls through to the model)', (text) => {
    expect(handler.canHandle(text)).toBe(false);
  });
});

describe('whose job it is after a command', () => {
  it.each([
    'prompt daily-report new words',
    'rename daily-report renamed',
    'channel daily-report <#C999|general>',
    'target daily-report dm',
    'mode daily-report fastlane',
  ])('`cron %s`: the owner’s own leaves it theirs, an admin’s marks it', async (command) => {
    seed();
    await handler.execute(makeCtx({ text: `cron ${command}` }));
    expect(storage.getAll()[0].editedByOther).toBeUndefined();

    storage.removeJob('U_ALICE', storage.getAll()[0].name);
    seed();
    await handler.execute(makeCtx({ user: 'U_ADMIN', text: `cron ${command} <@U_ALICE>` }));
    expect(storage.getAll()[0].editedByOther).toBe(true);
  });

  it.each([
    'schedule daily-report 0 8 * * *',
    'model daily-report opus',
  ])('`cron %s` says nothing of its words, whoever sends it', async (command) => {
    seed();
    await handler.execute(makeCtx({ user: 'U_ADMIN', text: `cron ${command} <@U_ALICE>` }));
    expect(storage.getAll()[0].editedByOther).toBeUndefined();
  });
});

describe('list', () => {
  it('bare `cron` renders an interactive card with per-job selects', async () => {
    seed();
    const ctx = makeCtx({ text: 'cron' });
    await handler.execute(ctx);
    const blocks = (ctx.say as any).mock.calls[0][0].blocks;
    const actions = blocks.find((b: any) => b.type === 'actions');
    expect(actions.elements.map((e: any) => e.action_id)).toEqual([
      'cron_model::U_ALICE::daily-report',
      'cron_target::U_ALICE::daily-report',
      'cron_mode::U_ALICE::daily-report',
      'cron_run::U_ALICE::daily-report',
      'cron_edit::U_ALICE::daily-report',
      'cron_delete::U_ALICE::daily-report',
    ]);
  });

  it('bare `cron` lists own jobs for non-admin (own only, no owner column)', async () => {
    seed();
    seed({ name: 'other-job', owner: 'U_BOB', target: 'dm' });
    const ctx = makeCtx({ text: 'cron' });
    const r = await handler.execute(ctx);
    expect(r.handled).toBe(true);
    const out = saidText(ctx);
    expect(out).toContain('daily-report');
    expect(out).not.toContain('other-job');
    expect(out).not.toContain('owner:');
    // model + output target explicit, defaults included
    expect(out).toContain('default');
    expect(out).toContain('channel');
  });

  it('admin sees all jobs with owner shown', async () => {
    seed();
    seed({ name: 'other-job', owner: 'U_BOB', target: 'dm', modelConfig: { type: 'custom', model: 'gpt-6.2-sol' } });
    const ctx = makeCtx({ user: 'U_ADMIN', text: 'cron' });
    await handler.execute(ctx);
    const out = saidText(ctx);
    expect(out).toContain('daily-report');
    expect(out).toContain('other-job');
    expect(out).toContain('<@U_ALICE>');
    expect(out).toContain('<@U_BOB>');
    expect(out).toContain('gpt-6.2-sol');
    expect(out).toContain('dm');
  });

  it('empty list shows registration guidance card', async () => {
    const ctx = makeCtx({ text: 'cron' });
    await handler.execute(ctx);
    expect(saidText(ctx)).toContain('크론으로 등록');
    // card blocks are attached
    expect((ctx.say as any).mock.calls[0][0].blocks).toBeDefined();
  });
});

describe('model change', () => {
  it('sets a specific model via alias resolution', async () => {
    seed();
    const ctx = makeCtx({ text: 'cron model daily-report gpt' });
    const r = await handler.execute(ctx);
    expect(r.handled).toBe(true);
    expect(storage.getJobsByOwner('U_ALICE')[0].modelConfig).toEqual({ type: 'custom', model: 'gpt-6.2-sol' });
  });

  it('default clears the override (creator current model at fire time)', async () => {
    seed({ modelConfig: { type: 'custom', model: 'gpt-6.2-sol' } });
    const ctx = makeCtx({ text: 'cron model daily-report default' });
    await handler.execute(ctx);
    expect(storage.getJobsByOwner('U_ALICE')[0].modelConfig).toBeUndefined();
    expect(saidText(ctx)).toContain('만든 사람');
  });

  it('fast sets the fast model config', async () => {
    seed();
    await handler.execute(makeCtx({ text: 'cron model daily-report fast' }));
    expect(storage.getJobsByOwner('U_ALICE')[0].modelConfig).toEqual({ type: 'fast' });
  });

  it('bare opus / fable store the floating alias type, not a pinned id', async () => {
    seed({ modelConfig: { type: 'custom', model: 'gpt-6.2-sol' } });
    for (const type of ['opus', 'fable'] as const) {
      const ctx = makeCtx({ text: `cron model daily-report ${type.toUpperCase()}` });
      await handler.execute(ctx);
      expect(storage.getJobsByOwner('U_ALICE')[0].modelConfig).toEqual({ type });
      expect(saidText(ctx)).toContain(`최신 ${type}`);
    }
  });

  it('unknown model is rejected', async () => {
    seed();
    const ctx = makeCtx({ text: 'cron model daily-report not-a-model' });
    await handler.execute(ctx);
    expect(saidText(ctx)).toContain('알 수 없는 모델');
    expect(storage.getJobsByOwner('U_ALICE')[0].modelConfig).toBeUndefined();
  });

  it.each([
    'gpt-5.5',
    'gpt5.5',
  ])('the retired %s is refused WITH its reason and a suggestion, not "unknown"', async (value) => {
    seed();
    const ctx = makeCtx({ text: `cron model daily-report ${value}` });
    await handler.execute(ctx);
    const out = saidText(ctx);
    expect(out).toContain('retired on 2026-11-19');
    expect(out).toContain('`gpt-5.6-sol`');
    expect(out).not.toContain('알 수 없는 모델');
    expect(storage.getJobsByOwner('U_ALICE')[0].modelConfig).toBeUndefined();
  });
});

describe('target change', () => {
  it('dm target clears threadTs', async () => {
    seed({ target: 'thread', threadTs: '1.2' });
    await handler.execute(makeCtx({ text: 'cron target daily-report dm' }));
    const job = storage.getJobsByOwner('U_ALICE')[0];
    expect(job.target).toBe('dm');
    expect(job.threadTs).toBeNull();
  });

  it('channel target clears override and threadTs', async () => {
    seed({ target: 'dm', threadTs: '1.2' });
    await handler.execute(makeCtx({ text: 'cron target daily-report channel' }));
    const job = storage.getJobsByOwner('U_ALICE')[0];
    expect(job.target).toBeUndefined();
    expect(job.threadTs).toBeNull();
  });

  it('channel from a thread reply keeps the thread: the prompt now runs in that thread’s session', async () => {
    seed({ target: 'thread', threadTs: '1.2' });
    const ctx = makeCtx({ text: 'cron target daily-report channel' });
    await handler.execute(ctx);
    const job = storage.getJobsByOwner('U_ALICE')[0];
    expect(job.target).toBeUndefined();
    expect(job.threadTs).toBe('1.2');
    expect(saidText(ctx)).toContain('1.2');
  });

  it('thread target uses current thread ts when not given and repoints channel', async () => {
    seed(); // job.channel = C111, command ran in C123/thread123
    await handler.execute(makeCtx({ text: 'cron target daily-report thread' }));
    const job = storage.getJobsByOwner('U_ALICE')[0];
    expect(job.target).toBe('thread');
    expect(job.threadTs).toBe('thread123');
    expect(job.channel).toBe('C123');
  });
});

describe('admin scoping on modification', () => {
  it('non-admin cannot modify another user job via owner mention', async () => {
    seed({ owner: 'U_BOB' });
    const ctx = makeCtx({ text: 'cron model daily-report fast <@U_BOB>' });
    await handler.execute(ctx);
    expect(saidText(ctx)).toContain('admin');
    expect(storage.getJobsByOwner('U_BOB')[0].modelConfig).toBeUndefined();
  });

  it('admin modifies another user job via owner mention', async () => {
    seed({ owner: 'U_BOB' });
    const ctx = makeCtx({ user: 'U_ADMIN', text: 'cron model daily-report fast <@U_BOB>' });
    await handler.execute(ctx);
    expect(storage.getJobsByOwner('U_BOB')[0].modelConfig).toEqual({ type: 'fast' });
  });

  it('admin explicit self-mention resolves collision to own job', async () => {
    seed({ owner: 'U_ADMIN' });
    seed({ owner: 'U_BOB' });
    const ctx = makeCtx({ user: 'U_ADMIN', text: 'cron model daily-report fast <@U_ADMIN>' });
    await handler.execute(ctx);
    expect(storage.getJobsByOwner('U_ADMIN')[0].modelConfig).toEqual({ type: 'fast' });
    expect(storage.getJobsByOwner('U_BOB')[0].modelConfig).toBeUndefined();
  });

  it('admin name-only with cross-owner collision is rejected as ambiguous', async () => {
    seed({ owner: 'U_ADMIN' });
    seed({ owner: 'U_BOB' });
    const ctx = makeCtx({ user: 'U_ADMIN', text: 'cron model daily-report fast' });
    await handler.execute(ctx);
    expect(saidText(ctx)).toContain('여러');
    expect(storage.getJobsByOwner('U_ADMIN')[0].modelConfig).toBeUndefined();
    expect(storage.getJobsByOwner('U_BOB')[0].modelConfig).toBeUndefined();
  });
});

describe('delete', () => {
  it('deletes own job', async () => {
    seed();
    const ctx = makeCtx({ text: 'cron delete daily-report' });
    await handler.execute(ctx);
    expect(storage.getJobsByOwner('U_ALICE')).toHaveLength(0);
  });

  it('unknown job reports not found', async () => {
    const ctx = makeCtx({ text: 'cron delete nope' });
    await handler.execute(ctx);
    expect(saidText(ctx)).toContain('없');
  });
});

describe('field edit subcommands', () => {
  it('mode fastlane / default', async () => {
    seed();
    await handler.execute(makeCtx({ text: 'cron mode daily-report fastlane' }));
    expect(storage.getJobsByOwner('U_ALICE')[0].mode).toBe('fastlane');
    await handler.execute(makeCtx({ text: 'cron mode daily-report default' }));
    expect(storage.getJobsByOwner('U_ALICE')[0].mode).toBeUndefined();
  });

  it('rename with duplicate guard', async () => {
    seed();
    seed({ name: 'other' });
    await handler.execute(makeCtx({ text: 'cron rename daily-report fresh-name' }));
    expect(
      storage
        .getJobsByOwner('U_ALICE')
        .map((j) => j.name)
        .sort(),
    ).toEqual(['fresh-name', 'other']);
    const ctx = makeCtx({ text: 'cron rename fresh-name other' });
    await handler.execute(ctx);
    expect(saidText(ctx)).toContain('이미 같은 이름');
  });

  it('prompt joins remaining tokens', async () => {
    seed();
    await handler.execute(makeCtx({ text: 'cron prompt daily-report generate the daily ops report' }));
    expect(storage.getJobsByOwner('U_ALICE')[0].prompt).toBe('generate the daily ops report');
  });

  it('channel accepts a Slack channel mention', async () => {
    seed();
    await handler.execute(makeCtx({ text: 'cron channel daily-report <#C777|ops>' }));
    expect(storage.getJobsByOwner('U_ALICE')[0].channel).toBe('C777');
  });

  it('schedule validates and applies a 5-field expression', async () => {
    seed();
    await handler.execute(makeCtx({ text: 'cron schedule daily-report */15 * * * *' }));
    expect(storage.getJobsByOwner('U_ALICE')[0].expression).toBe('*/15 * * * *');
    const ctx = makeCtx({ text: 'cron schedule daily-report bogus' });
    await handler.execute(ctx);
    expect(storage.getJobsByOwner('U_ALICE')[0].expression).toBe('*/15 * * * *');
  });

  it('run fires the real scheduler path', async () => {
    seed();
    runJobNow.mockClear();
    const ctx = makeCtx({ text: 'cron run daily-report' });
    await handler.execute(ctx);
    expect(runJobNow).toHaveBeenCalledWith('U_ALICE', 'daily-report', { triggeredBy: 'U_ALICE' });
    expect(saidText(ctx)).toContain('실행 트리거');
  });
});
