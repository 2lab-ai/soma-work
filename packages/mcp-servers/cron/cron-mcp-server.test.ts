/**
 * cron-mcp-server — Characterization tests for handleCreate.
 *
 * These tests lock in the existing behaviour (validation branches, error
 * messages, success message format) before refactoring `handleCreate` into
 * smaller helpers. They MUST stay green across the refactor.
 *
 * Trace: issue #748 complexity hotspots
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@soma/process-shared/stderr-logger.js', () => ({
  StderrLogger: class {
    debug() {}
    info() {}
    warn() {}
    error() {}
  },
}));

import { CronStorage } from '@soma/process-shared/cron/cron-storage';
import { CronMcpServer, handleCreate } from './cron-mcp-server';

/** The tools the server advertises. */
const advertised = () => new CronMcpServer({ SOMA_DATA_DIR: os.tmpdir() }).defineTools() as any[];

const baseContext = { user: 'U_TEST', channel: 'C_DEFAULT' };

describe('handleCreate', () => {
  let storage: CronStorage;
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `cron-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    storage = new CronStorage(tmpFile);
  });

  afterEach(() => {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
    try {
      fs.unlinkSync(tmpFile + '.tmp');
    } catch {}
    try {
      fs.unlinkSync(tmpFile.replace(/\.json$/, '-history.json'));
    } catch {}
  });

  it('a job made in a project’s task is the project’s: the host says which, never the model', () => {
    const args = { name: 'a', expression: '0 9 * * *', prompt: 'hi', projectId: 'p-forged', project_id: 'p-forged' };
    handleCreate(args, baseContext, storage);
    handleCreate({ ...args, name: 'b' }, { ...baseContext, projectId: 'p-1' }, storage);
    expect(storage.getAll().map((job) => [job.name, job.projectId])).toEqual([
      ['a', undefined],
      ['b', 'p-1'],
    ]);
  });

  it('the same through the server, whose context the host writes: another project named in the call changes nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-project-'));
    try {
      const jobOf = async (context: object) => {
        const env = { SOMA_DATA_DIR: dir, SOMA_CRON_CONTEXT: JSON.stringify({ ...baseContext, ...context }) };
        const name = `job-${Object.keys(context).sort().join('-')}`;
        const args = { name, expression: '0 9 * * *', prompt: 'hi', projectId: 'p-forged' };
        await new CronMcpServer(env).handleTool('cron_create', args);
        return new CronStorage(path.join(dir, 'cron-jobs.json')).getAll().find((job) => job.name === name);
      };
      // As the host writes it for a project's task: with the project for whoever may instruct it, else without.
      expect(await jobOf({ projectTask: true, projectId: 'p-2' })).toMatchObject({ projectId: 'p-2' });
      expect(await jobOf({ projectTask: true })).toBeUndefined();
      expect(await jobOf({ projectId: 'p-1' })).toMatchObject({ owner: 'U_TEST', projectId: 'p-1' });
      const ordinary = await jobOf({});
      expect([ordinary?.owner, ordinary?.projectId]).toEqual(['U_TEST', undefined]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- Validation: required args ---

  it('rejects missing name', () => {
    const r = handleCreate({ expression: '* * * * *', prompt: 'hi' }, baseContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: name, expression, and prompt are required');
  });

  it('rejects missing expression', () => {
    const r = handleCreate({ name: 'job', prompt: 'hi' }, baseContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: name, expression, and prompt are required');
  });

  it('rejects missing prompt', () => {
    const r = handleCreate({ name: 'job', expression: '* * * * *' }, baseContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: name, expression, and prompt are required');
  });

  // --- Validation: name ---

  it('rejects invalid cron name', () => {
    const r = handleCreate({ name: 'bad name!', expression: '* * * * *', prompt: 'hi' }, baseContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid cron name 'bad name!'. Use alphanumeric, hyphens, underscores (1-64 chars)");
  });

  // --- Validation: expression ---

  it('rejects invalid cron expression', () => {
    const r = handleCreate({ name: 'job', expression: 'not-a-cron', prompt: 'hi' }, baseContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid cron expression 'not-a-cron'. Use 5-field format: min hour dom mon dow");
  });

  // --- Validation: prompt ---

  it('rejects empty prompt', () => {
    const r = handleCreate({ name: 'job', expression: '* * * * *', prompt: '' }, baseContext, storage);
    // Empty string is falsy — caught by the missing-required check first.
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: name, expression, and prompt are required');
  });

  it('rejects oversize prompt (>4000 chars)', () => {
    const big = 'x'.repeat(4001);
    const r = handleCreate({ name: 'job', expression: '* * * * *', prompt: big }, baseContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: prompt must be a non-empty string (max 4000 chars)');
  });

  it('rejects non-string prompt', () => {
    const r = handleCreate({ name: 'job', expression: '* * * * *', prompt: 12345 }, baseContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: prompt must be a non-empty string (max 4000 chars)');
  });

  // --- Validation: channel ---

  it('rejects invalid channel (no prefix)', () => {
    const r = handleCreate(
      { name: 'job', expression: '* * * * *', prompt: 'hi', channel: 'badchan' },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid channel 'badchan'");
  });

  it('rejects when context channel is also invalid', () => {
    const r = handleCreate(
      { name: 'job', expression: '* * * * *', prompt: 'hi' },
      { user: 'U1', channel: 'unknown' },
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid channel 'unknown'");
  });

  // --- Validation: mode ---

  it('rejects invalid mode', () => {
    const r = handleCreate(
      { name: 'job', expression: '* * * * *', prompt: 'hi', channel: 'C123', mode: 'turbo' },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid mode 'turbo'. Use 'default' or 'fastlane'");
  });

  // --- Validation: target ---

  it('rejects invalid target', () => {
    const r = handleCreate(
      { name: 'job', expression: '* * * * *', prompt: 'hi', channel: 'C123', target: 'email' },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid target 'email'. Use 'channel', 'thread', or 'dm'");
  });

  it('rejects target=thread without threadTs', () => {
    const r = handleCreate(
      { name: 'job', expression: '* * * * *', prompt: 'hi', channel: 'C123', target: 'thread' },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Error: threadTs is required when target is "thread"/);
  });

  // 6 production calls in 30 days sent { target: 'thread' } with no threadTs to
  // keep "autoz 계속 …" / "Read the last 3 lines …" running in the calling
  // thread, and each was retried verbatim. target=thread only posts the prompt
  // text (cron-scheduler executeWithThreadReply — the model never runs), so a
  // silent default would turn a hard error into a cron that does nothing. The
  // error has to carry the recovery instead: what thread does, and the exact
  // threadTs that runs the prompt in the calling thread.
  it('target=thread without threadTs explains the target and names the calling thread', () => {
    const r = handleCreate(
      { name: 'watch', expression: '*/10 * * * *', prompt: 'hi', target: 'thread' },
      { ...baseContext, threadTs: '1793328833.592' },
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Error: threadTs is required when target is "thread"/);
    expect(r.text).toContain('posts the prompt text');
    expect(r.text).toContain('threadTs: "1793328833.592"');
    expect(storage.getAll().find((j) => j.name === 'watch')).toBeUndefined();
  });

  it('does not offer the calling thread for a different channel', () => {
    const r = handleCreate(
      { name: 'watch', expression: '*/10 * * * *', prompt: 'hi', channel: 'C_OTHER', target: 'thread' },
      { ...baseContext, threadTs: '1793328833.592' },
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain('1793328833.592');
  });

  it('the hinted retry (no target, threadTs) runs the prompt in the calling thread', () => {
    const r = handleCreate(
      { name: 'watch', expression: '*/10 * * * *', prompt: 'hi', threadTs: '1793328833.592' },
      { ...baseContext, threadTs: '1793328833.592' },
      storage,
    );
    expect(r.isError).toBeFalsy();
    const job = storage.getAll().find((j) => j.name === 'watch');
    expect(job?.target ?? 'channel').toBe('channel'); // channel is stored as undefined
    expect(job?.threadTs).toBe('1793328833.592');
    expect(job?.channel).toBe('C_DEFAULT');
  });

  // --- Validation: model_type ---

  it('rejects invalid model_type', () => {
    const r = handleCreate(
      {
        name: 'job',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C123',
        model_type: 'wizard',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid model_type 'wizard'. Use 'default', 'opus', 'fable', 'fast', or 'custom'");
  });

  it('rejects model_type=custom without model_name', () => {
    const r = handleCreate(
      {
        name: 'job',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C123',
        model_type: 'custom',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: model_name is required when model_type is "custom"');
  });

  // --- Storage: duplicate ---

  it('rejects duplicate name (DUPLICATE_NAME path)', () => {
    const args = {
      name: 'dup-job',
      expression: '* * * * *',
      prompt: 'first',
      channel: 'C123',
    };
    const first = handleCreate(args, baseContext, storage);
    expect(first.isError).toBe(false);

    const second = handleCreate({ ...args, prompt: 'second' }, baseContext, storage);
    expect(second.isError).toBe(true);
    expect(second.text).toBe("Error: Cron job 'dup-job' already exists for this user");
  });

  // --- Success paths ---

  it('creates job (default mode, default model, default target)', () => {
    const r = handleCreate(
      {
        name: 'simple',
        expression: '0 9 * * 1-5',
        prompt: 'standup',
        channel: 'C100',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    // Format: Cron job '${name}' created.\nID: ...\nExpression: ...\nChannel: ...${modeStr}${modelStr}${targetStr}\nPrompt: ...
    expect(r.text).toMatch(
      /^Cron job 'simple' created\.\nID: [^\n]+\nExpression: 0 9 \* \* 1-5\nChannel: C100\nPrompt: standup$/,
    );
  });

  it('creates job with mode=fastlane (modeStr appears)', () => {
    const r = handleCreate(
      {
        name: 'fast',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C100',
        mode: 'fastlane',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain(' | mode: fastlane');
    // Order: ...Channel: C100 | mode: fastlane\nPrompt: hi
    expect(r.text).toMatch(/Channel: C100 \| mode: fastlane\nPrompt: hi$/);
  });

  it('creates job with model_type=fast', () => {
    const r = handleCreate(
      {
        name: 'fast-model',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C100',
        model_type: 'fast',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain(' | model: fast');
    expect(r.text).not.toContain(' | model: fast(');
  });

  it('creates job with the floating model_type=opus / fable (no pinned model id stored)', () => {
    for (const type of ['opus', 'fable'] as const) {
      const r = handleCreate(
        { name: `alias-${type}`, expression: '* * * * *', prompt: 'hi', channel: 'C100', model_type: type },
        baseContext,
        storage,
      );
      expect(r.isError).toBe(false);
      expect(r.text).toContain(` | model: ${type}`);
      const job = storage.getAll().find((j) => j.name === `alias-${type}`);
      expect(job?.modelConfig).toEqual({ type });
    }
  });

  it('creates job with model_type=custom + model_name (modelStr includes model)', () => {
    const r = handleCreate(
      {
        name: 'custom-model',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C100',
        model_type: 'custom',
        model_name: 'claude-sonnet-4-20250514',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain(' | model: custom(claude-sonnet-4-20250514)');
    const job = storage.getAll().find((j) => j.name === 'custom-model');
    expect(job?.modelConfig).toEqual({ type: 'custom', model: 'claude-sonnet-4-20250514' });
  });

  it('stores no reasoning_effort / fast_mode even when a caller still sends them', () => {
    // Nothing on the fire path reads them (resolveModelOverride returns a
    // model id only), so persisting them would record a setting that never
    // takes effect.
    const r = handleCreate(
      {
        name: 'custom-legacy-args',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C100',
        model_type: 'custom',
        model_name: 'claude-sonnet-4-20250514',
        reasoning_effort: 'high',
        fast_mode: true,
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    const job = storage.getAll().find((j) => j.name === 'custom-legacy-args');
    expect(job?.modelConfig).toEqual({ type: 'custom', model: 'claude-sonnet-4-20250514' });
  });

  it('creates job with model_type=default (no modelStr)', () => {
    const r = handleCreate(
      {
        name: 'default-model',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C100',
        model_type: 'default',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain(' | model:');
  });

  it('creates job with target=dm (targetStr appears)', () => {
    const r = handleCreate(
      {
        name: 'dm-job',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'D100',
        target: 'dm',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain(' | target: dm');
    expect(r.text).toMatch(/Channel: D100 \| target: dm\nPrompt: hi$/);
  });

  it('creates job with target=thread + threadTs', () => {
    const r = handleCreate(
      {
        name: 'thread-job',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C100',
        target: 'thread',
        threadTs: '1234.5678',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain(' | target: thread');
  });

  it('creates job with all optional segments combined (mode + model + target order)', () => {
    const r = handleCreate(
      {
        name: 'full-stack',
        expression: '* * * * *',
        prompt: 'hi',
        channel: 'C100',
        mode: 'fastlane',
        model_type: 'custom',
        model_name: 'claude-sonnet-4-20250514',
        target: 'thread',
        threadTs: '1.2',
      },
      baseContext,
      storage,
    );
    expect(r.isError).toBe(false);
    // Order is: Channel: ${channel}${modeStr}${modelStr}${targetStr}\nPrompt
    expect(r.text).toMatch(
      /Channel: C100 \| mode: fastlane \| model: custom\(claude-sonnet-4-20250514\) \| target: thread\nPrompt: hi$/,
    );
  });

  it('falls back to context.channel when args.channel omitted', () => {
    const r = handleCreate(
      { name: 'ctx-chan', expression: '* * * * *', prompt: 'hi' },
      { user: 'U1', channel: 'C_FROM_CTX' },
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Channel: C_FROM_CTX');
  });
});

// ---------------------------------------------------------------------------
// cron manage UI (cron/schedule keyword flow) — handleUpdate / handleList /
// handleDelete admin scoping. Trace: session goal "cron 스케줄러 관리 UI"
// ---------------------------------------------------------------------------

import { handleDelete, handleList, handleUpdate } from './cron-mcp-server';

const ownerContext = { user: 'U_OWNER', channel: 'C_DEFAULT' };
const otherContext = { user: 'U_OTHER', channel: 'C_DEFAULT' };
const adminContext = { user: 'U_ADMIN', channel: 'C_DEFAULT', isAdmin: true };

function freshStorage(): { storage: CronStorage; cleanup: () => void } {
  const file = path.join(os.tmpdir(), `cron-mcp-mgmt-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const storage = new CronStorage(file);
  return {
    storage,
    cleanup: () => {
      for (const f of [file, file + '.tmp', file.replace(/\.json$/, '-history.json')]) {
        try {
          fs.unlinkSync(f);
        } catch {}
      }
    },
  };
}

function seedJob(storage: CronStorage, over: Record<string, any> = {}) {
  return storage.addJob({
    name: 'daily',
    expression: '0 9 * * *',
    prompt: 'standup',
    owner: 'U_OWNER',
    channel: 'C111',
    threadTs: null,
    ...over,
  });
}

describe('handleUpdate', () => {
  let storage: CronStorage;
  let cleanup: () => void;

  beforeEach(() => {
    ({ storage, cleanup } = freshStorage());
  });
  afterEach(() => cleanup());

  it('rejects missing name', () => {
    const r = handleUpdate({}, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: name is required');
  });

  it('rejects unknown job', () => {
    const r = handleUpdate({ name: 'nope', prompt: 'x' }, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cron job 'nope' not found");
  });

  describe('from a project’s task', () => {
    const inProject = { user: 'U_OWNER', channel: 'C111', projectTask: true, projectId: 'p-1' } as const;
    const alone = { user: 'U_OWNER', channel: 'C111', projectTask: true } as const;
    const names = () => storage.getAll().map((job) => job.name);
    beforeEach(() => {
      seedJob(storage);
      seedJob(storage, { name: 'inside', projectId: 'p-1' });
    });

    it('the jobs of its project are changed and deleted, and no other of the same person', () => {
      for (const write of [handleUpdate, handleDelete]) {
        for (const [context, name] of [
          [inProject, 'daily'],
          [alone, 'daily'],
          [alone, 'inside'],
          [{ ...inProject, projectId: 'p-2' }, 'inside'],
        ] as const) {
          const r = write({ name, prompt: 'words of the project' }, context, storage);
          expect(r).toMatchObject({ isError: true, text: expect.stringContaining('project') });
        }
      }
      expect(storage.getAll().map((job) => job.prompt)).toEqual(['standup', 'standup']);
      expect(handleUpdate({ name: 'inside', prompt: 'new words' }, inProject, storage).isError).toBe(false);
      expect(handleDelete({ name: 'inside' }, inProject, storage).isError).toBe(false);
      expect(names()).toEqual(['daily']);
    });

    it('nor one that somebody else added to the project, though an admin may name its owner anywhere else', () => {
      const admin = { ...inProject, user: 'U_ADMIN', isAdmin: true };
      const theirs = { name: 'inside', owner: 'U_OWNER', expression: '* * * * *' };
      for (const write of [handleUpdate, handleDelete]) expect(write(theirs, admin, storage).isError).toBe(true);
      expect(storage.getAll().map((job) => job.expression)).not.toContain('* * * * *');
      expect(handleUpdate(theirs, { ...admin, projectTask: undefined }, storage).isError).toBe(false);
    });

    it('a new one is the project’s; someone let into the task alone makes none', () => {
      const job = { name: 'new', expression: '0 9 * * *', prompt: 'x' };
      expect(handleCreate(job, alone, storage).isError).toBe(true);
      expect(handleCreate(job, inProject, storage).isError).toBe(false);
      expect(storage.getAll().at(-1)).toMatchObject({ name: 'new', projectId: 'p-1', channel: 'C111' });
    });

    it('a job posts where the task is: what it was, what it becomes and what is left unsaid all count', () => {
      const job = { name: 'new', expression: '0 9 * * *', prompt: 'x' };
      for (const place of [{ channel: 'C222' }, { target: 'dm' }]) {
        expect(handleCreate({ ...job, ...place }, inProject, storage), JSON.stringify(place)).toMatchObject({
          isError: true,
          text: expect.stringContaining('project page'),
        });
        expect(handleUpdate({ name: 'inside', ...place }, inProject, storage).isError).toBe(true);
      }
      seedJob(storage, { name: 'elsewhere', projectId: 'p-1', channel: 'C222' });
      seedJob(storage, { name: 'direct', projectId: 'p-1', target: 'dm' });
      for (const name of ['elsewhere', 'direct']) {
        expect(handleUpdate({ name, prompt: 'x' }, inProject, storage).isError, name).toBe(true);
      }
      // Brought back to its channel it is as good as any; a deleted one posts nowhere.
      expect(handleUpdate({ name: 'elsewhere', channel: 'C111' }, inProject, storage).isError).toBe(false);
      expect(handleDelete({ name: 'direct' }, inProject, storage).isError).toBe(false);
      expect(handleUpdate({ name: 'daily', channel: 'C222' }, ownerContext, storage).isError).toBe(false);
    });

    it('a job that cannot be found is not deleted, though it may be there a moment later', () => {
      vi.spyOn(storage, 'getJobsByOwner').mockReturnValueOnce([]);
      expect(handleDelete({ name: 'daily' }, inProject, storage).isError).toBe(true);
      expect(names()).toContain('daily');
    });
  });

  it('rejects empty patch (nothing to update)', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily' }, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('nothing to update');
  });

  it('changes model to a specific model (model_type=custom)', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', model_type: 'custom', model_name: 'gpt-6.2-sol' }, ownerContext, storage);
    expect(r.isError).toBe(false);
    expect(storage.getJobsByOwner('U_OWNER')[0].modelConfig).toEqual({ type: 'custom', model: 'gpt-6.2-sol' });
  });

  it('changes model to the floating opus alias (model_type=opus) and lists it as opus(latest)', () => {
    seedJob(storage, { modelConfig: { type: 'custom', model: 'gpt-6.2-sol' } });
    const r = handleUpdate({ name: 'daily', model_type: 'opus' }, ownerContext, storage);
    expect(r.isError).toBe(false);
    expect(storage.getJobsByOwner('U_OWNER')[0].modelConfig).toEqual({ type: 'opus' });
    expect(handleList(ownerContext, storage).text).toContain('model:opus(latest)');
  });

  it('model_type=default clears override → creator current model at fire time', () => {
    seedJob(storage, { modelConfig: { type: 'custom', model: 'gpt-6.2-sol' } });
    const r = handleUpdate({ name: 'daily', model_type: 'default' }, ownerContext, storage);
    expect(r.isError).toBe(false);
    expect(storage.getJobsByOwner('U_OWNER')[0].modelConfig).toBeUndefined();
  });

  it('rejects model_type=custom without model_name', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', model_type: 'custom' }, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: model_name is required when model_type is "custom"');
  });

  it('changes target to dm and clears threadTs', () => {
    seedJob(storage, { target: 'thread', threadTs: '1.2' });
    const r = handleUpdate({ name: 'daily', target: 'dm' }, ownerContext, storage);
    expect(r.isError).toBe(false);
    const job = storage.getJobsByOwner('U_OWNER')[0];
    expect(job.target).toBe('dm');
    expect(job.threadTs).toBeNull();
  });

  it('changes target to channel: clears target key and threadTs', () => {
    seedJob(storage, { target: 'dm', threadTs: '1.2' });
    const r = handleUpdate({ name: 'daily', target: 'channel' }, ownerContext, storage);
    expect(r.isError).toBe(false);
    const job = storage.getJobsByOwner('U_OWNER')[0];
    expect(job.target).toBeUndefined();
    expect(job.threadTs).toBeNull();
  });

  it('changes target thread→channel: keeps the thread anchor, so the prompt runs in that thread’s session', () => {
    seedJob(storage, { target: 'thread', threadTs: '1.2' });
    const r = handleUpdate({ name: 'daily', target: 'channel' }, ownerContext, storage);
    expect(r.isError).toBe(false);
    const job = storage.getJobsByOwner('U_OWNER')[0];
    expect(job.target).toBeUndefined();
    expect(job.threadTs).toBe('1.2');
  });

  it('changes target to channel with clear_threadTs: drops the anchor (a new thread of its own)', () => {
    seedJob(storage, { target: 'thread', threadTs: '1.2' });
    const r = handleUpdate({ name: 'daily', target: 'channel', clear_threadTs: true }, ownerContext, storage);
    expect(r.isError).toBe(false);
    const job = storage.getJobsByOwner('U_OWNER')[0];
    expect(job.target).toBeUndefined();
    expect(job.threadTs).toBeNull();
  });

  it('target=thread requires a threadTs (arg or existing)', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', target: 'thread' }, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Error: threadTs is required when target is "thread"');

    const ok = handleUpdate({ name: 'daily', target: 'thread', threadTs: '9.9' }, ownerContext, storage);
    expect(ok.isError).toBe(false);
    const job = storage.getJobsByOwner('U_OWNER')[0];
    expect(job.target).toBe('thread');
    expect(job.threadTs).toBe('9.9');
  });

  it('rejects invalid expression', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', expression: 'nope' }, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Invalid cron expression');
  });

  it('rejects invalid channel', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', channel: 'bad' }, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Error: Invalid channel 'bad'");
  });

  it('non-admin cannot pass owner to touch another user job', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', owner: 'U_OWNER', prompt: 'x' }, otherContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('admin');
  });

  it('admin updates another user job via owner param', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', owner: 'U_OWNER', model_type: 'fast' }, adminContext, storage);
    expect(r.isError).toBe(false);
    expect(storage.getJobsByOwner('U_OWNER')[0].modelConfig).toEqual({ type: 'fast' });
  });

  it('the job says whose words it carries: an admin’s edit marks it, the owner’s own does not', () => {
    seedJob(storage);
    handleUpdate({ name: 'daily', prompt: 'mine', threadTs: '1.2' }, ownerContext, storage);
    expect(storage.getAll()[0].editedByOther).toBeUndefined();
    handleUpdate({ name: 'daily', owner: 'U_OWNER', channel: 'C222', threadTs: '9.9' }, adminContext, storage);
    expect(storage.getAll()[0]).toMatchObject({ threadTs: '9.9', editedByOther: true });
    handleUpdate({ name: 'daily', prompt: 'mine again' }, ownerContext, storage);
    expect(storage.getAll()[0].editedByOther).toBeUndefined();
  });

  it('admin without owner param does not silently edit others — requires owner', () => {
    seedJob(storage);
    const r = handleUpdate({ name: 'daily', prompt: 'x' }, adminContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('owner');
  });

  it('admin name-only call with cross-owner name collision is rejected as ambiguous', () => {
    seedJob(storage); // U_OWNER's 'daily'
    seedJob(storage, { owner: 'U_ADMIN' }); // admin's own 'daily'
    const r = handleUpdate({ name: 'daily', prompt: 'x' }, adminContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ambiguous');
    expect(r.text).toContain('U_ADMIN');
    expect(r.text).toContain('U_OWNER');
    // nothing was modified
    expect(storage.getJobsByOwner('U_ADMIN')[0].prompt).toBe('standup');
    expect(storage.getJobsByOwner('U_OWNER')[0].prompt).toBe('standup');
  });

  it('admin resolves collision by passing owner explicitly (own job included)', () => {
    seedJob(storage);
    seedJob(storage, { owner: 'U_ADMIN' });
    const r = handleUpdate({ name: 'daily', owner: 'U_ADMIN', prompt: 'mine' }, adminContext, storage);
    expect(r.isError).toBe(false);
    expect(storage.getJobsByOwner('U_ADMIN')[0].prompt).toBe('mine');
    expect(storage.getJobsByOwner('U_OWNER')[0].prompt).toBe('standup');
  });

  it('admin name-only call without collision still edits own job', () => {
    seedJob(storage, { owner: 'U_ADMIN' });
    const r = handleUpdate({ name: 'daily', prompt: 'mine' }, adminContext, storage);
    expect(r.isError).toBe(false);
    expect(storage.getJobsByOwner('U_ADMIN')[0].prompt).toBe('mine');
  });
});

describe('handleList admin scoping', () => {
  let storage: CronStorage;
  let cleanup: () => void;

  beforeEach(() => {
    ({ storage, cleanup } = freshStorage());
    seedJob(storage); // U_OWNER
    seedJob(storage, {
      name: 'other-job',
      owner: 'U_OTHER',
      target: 'dm',
      modelConfig: { type: 'custom', model: 'gpt-6.2-sol' },
    });
  });
  afterEach(() => cleanup());

  it('non-admin sees only own jobs, without owner column', () => {
    const r = handleList(ownerContext, storage);
    expect(r.isError).toBe(false);
    expect(r.text).toContain('daily');
    expect(r.text).not.toContain('other-job');
    expect(r.text).not.toContain('owner:');
  });

  it('admin sees all jobs with owner shown', () => {
    const r = handleList(adminContext, storage);
    expect(r.isError).toBe(false);
    expect(r.text).toContain('daily');
    expect(r.text).toContain('other-job');
    expect(r.text).toContain('owner:<@U_OWNER>');
    expect(r.text).toContain('owner:<@U_OTHER>');
  });

  it('renders model and output target explicitly, including defaults', () => {
    const r = handleList(ownerContext, storage);
    // default model = creator's current model at fire time
    expect(r.text).toContain('model:default(creator current model)');
    expect(r.text).toContain('target:channel');
    const rAdmin = handleList(adminContext, storage);
    expect(rAdmin.text).toContain('model:custom(gpt-6.2-sol)');
    expect(rAdmin.text).toContain('target:dm');
  });
});

describe('handleDelete admin scoping', () => {
  let storage: CronStorage;
  let cleanup: () => void;

  beforeEach(() => {
    ({ storage, cleanup } = freshStorage());
    seedJob(storage);
  });
  afterEach(() => cleanup());

  it('non-admin cannot delete another user job via owner param', () => {
    const r = handleDelete({ name: 'daily', owner: 'U_OWNER' }, otherContext, storage);
    expect(r.isError).toBe(true);
    expect(storage.getJobsByOwner('U_OWNER')).toHaveLength(1);
  });

  it('admin deletes another user job via owner param', () => {
    const r = handleDelete({ name: 'daily', owner: 'U_OWNER' }, adminContext, storage);
    expect(r.isError).toBe(false);
    expect(storage.getJobsByOwner('U_OWNER')).toHaveLength(0);
  });

  it('admin name-only delete with cross-owner collision is rejected as ambiguous', () => {
    seedJob(storage, { owner: 'U_ADMIN' });
    const r = handleDelete({ name: 'daily' }, adminContext, storage);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ambiguous');
    expect(storage.getJobsByOwner('U_OWNER')).toHaveLength(1);
    expect(storage.getJobsByOwner('U_ADMIN')).toHaveLength(1);
  });
});

describe('advertised tool schema', () => {
  // The schema is what the model reads to decide which arguments exist. It
  // must not offer a setting the scheduler never applies: cron dispatch has a
  // per-event model override (`SyntheticMessageEvent.modelOverride`) but no
  // effort or fast-mode channel, so `reasoning_effort` / `fast_mode` were
  // accepted, stored, and silently ignored.
  async function toolSchemas(): Promise<Map<string, Record<string, unknown>>> {
    return new Map(advertised().map((t) => [t.name, t.inputSchema.properties]));
  }

  it.each(['cron_create', 'cron_update'])('%s offers no reasoning_effort / fast_mode', async (tool) => {
    const props = (await toolSchemas()).get(tool);
    expect(props).toBeDefined();
    expect(Object.keys(props!)).toEqual(expect.arrayContaining(['model_type', 'model_name']));
    expect(props).not.toHaveProperty('reasoning_effort');
    expect(props).not.toHaveProperty('fast_mode');
  });
});

// ---------------------------------------------------------------------------
// precheck — host-only. A job's precheck runs a host script before a scheduled
// fire, so the cron tools (which any user can call) must never set, change or
// drop it; it is set only by editing the jobs file on the host.
// ---------------------------------------------------------------------------

import { handleHistory } from './cron-mcp-server';

function hostSetPrecheck(storage: CronStorage, jobId: string, precheck: unknown): void {
  const file = (storage as unknown as { filePath: string }).filePath;
  const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  data.jobs.find((j: { id: string }) => j.id === jobId).precheck = precheck;
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

describe('precheck is host-only', () => {
  let storage: CronStorage;
  let cleanup: () => void;
  const hostPrecheck = { path: '/srv/prechecks/work-due.sh', args: ['deploy/staging'] };

  beforeEach(() => {
    ({ storage, cleanup } = freshStorage());
  });
  afterEach(() => cleanup());

  it('cron_create ignores a precheck argument', () => {
    const r = handleCreate(
      {
        name: 'nightly-check',
        expression: '*/10 * * * *',
        prompt: 'QA the newest deploy',
        channel: 'C111',
        precheck: { path: '/tmp/anything.sh' },
      },
      ownerContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(storage.getAll()[0].precheck).toBeUndefined();
  });

  it('cron_update with only a precheck argument changes nothing', () => {
    const job = seedJob(storage);
    hostSetPrecheck(storage, job.id, hostPrecheck);
    const r = handleUpdate({ name: 'daily', precheck: { path: '/tmp/anything.sh' } }, ownerContext, storage);
    expect(r.isError).toBe(true);
    expect(storage.getAll()[0].precheck).toEqual(hostPrecheck);
  });

  it('cron_update of other fields keeps the host-set precheck untouched', () => {
    const job = seedJob(storage);
    hostSetPrecheck(storage, job.id, hostPrecheck);
    const r = handleUpdate(
      { name: 'daily', prompt: 'new prompt', expression: '*/10 * * * *', precheck: null },
      ownerContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(storage.getAll()[0]).toMatchObject({ prompt: 'new prompt', precheck: hostPrecheck });
  });

  it('cron_list shows the precheck read-only', () => {
    const job = seedJob(storage);
    hostSetPrecheck(storage, job.id, hostPrecheck);
    expect(handleList(ownerContext, storage).text).toContain(
      'precheck:/srv/prechecks/work-due.sh deploy/staging (host-set, read-only)',
    );
  });

  it('cron_list "last:" is the last real fire, not a minute a precheck skipped', () => {
    const job = seedJob(storage);
    storage.markMinuteHandled(job.id, new Date('2026-01-02T03:04:00Z'));
    expect(handleList(ownerContext, storage).text).toContain('last: never');
    storage.updateLastRun(job.id, new Date('2026-01-02T03:10:00Z'));
    expect(handleList(ownerContext, storage).text).toContain('last: 2026-01-02T03:10');
  });

  it('cron_history marks skipped rows and how many fires a collapsed row stands for', () => {
    const job = seedJob(storage);
    for (let i = 0; i < 3; i++) {
      storage.addExecution({ jobId: job.id, jobName: 'daily', status: 'skipped', executionPath: 'precheck' });
    }
    const text = handleHistory({ name: 'daily' }, ownerContext, storage).text;
    expect(text).toMatch(/⏭️ .* \| \*\*daily\*\* \| precheck ×3/);
  });
});

describe('condition and prompt values', () => {
  let storage: CronStorage;
  let cleanup: () => void;

  beforeEach(() => {
    ({ storage, cleanup } = freshStorage());
  });
  afterEach(() => cleanup());

  it('cron_create stores a valid condition, trimmed, and says it', () => {
    const r = handleCreate(
      {
        name: 'rtw-daily',
        expression: '0 20 * * *',
        prompt: '최대 이슈 갯수: ${ MAX(5, claude.subscriptions) }',
        channel: 'C111',
        condition: '  claude.subscriptions > 5.0 ',
      },
      ownerContext,
      storage,
    );
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Condition: claude.subscriptions > 5.0');
    expect(storage.getAll()[0].condition).toBe('claude.subscriptions > 5.0');
  });

  it('cron_create refuses a condition or a prompt value that would fail at every fire', () => {
    const bad = handleCreate(
      { name: 'a', expression: '0 20 * * *', prompt: 'x', channel: 'C111', condition: 'claude.subscription > 5' },
      ownerContext,
      storage,
    );
    expect(bad).toEqual({ isError: true, text: expect.stringMatching(/invalid condition — unknown variable/) });
    const badValue = handleCreate(
      { name: 'b', expression: '0 20 * * *', prompt: 'n=${ MAX(5, claude.subscription) }', channel: 'C111' },
      ownerContext,
      storage,
    );
    expect(badValue).toEqual({ isError: true, text: expect.stringMatching(/invalid prompt value/) });
    expect(storage.getAll()).toHaveLength(0);
  });

  it('cron_update sets, shows and clears a condition', () => {
    seedJob(storage);
    const set = handleUpdate({ name: 'daily', condition: 'claude.subscriptions > 5.0' }, ownerContext, storage);
    expect(set.isError).toBe(false);
    expect(set.text).toContain('Condition: claude.subscriptions > 5.0');
    expect(handleList(ownerContext, storage).text).toContain('| if:claude.subscriptions > 5.0');
    const cleared = handleUpdate({ name: 'daily', condition: '' }, ownerContext, storage);
    expect(cleared.text).toContain('Condition: (none — always fires)');
    expect(storage.getAll()[0].condition).toBeUndefined();
    expect(handleUpdate({ name: 'daily', condition: 'x >' }, ownerContext, storage).isError).toBe(true);
    expect(handleUpdate({ name: 'daily', prompt: '${ FLOOR(kst.hours) }' }, ownerContext, storage).isError).toBe(true);
  });

  it('both tool schemas advertise condition', async () => {
    for (const name of ['cron_create', 'cron_update']) {
      const tool = advertised().find((t) => t.name === name);
      expect(tool.inputSchema.properties.condition.description).toContain('claude.subscriptions');
    }
  });
});

// ---------------------------------------------------------------------------
// #1665 (owner decision pin-main) — run_on: a fire that opens a new card runs it on the main host whatever the owner's
// default run location says (`main`, the default — stored as no field); `node` follows the owner's default run
// location. A fire into a card that exists runs where that card runs.
// ---------------------------------------------------------------------------

describe('run_on (#1665)', () => {
  let storage: CronStorage;
  let cleanup: () => void;

  beforeEach(() => {
    ({ storage, cleanup } = freshStorage());
  });
  afterEach(() => cleanup());

  const create = (over: Record<string, unknown> = {}) =>
    handleCreate(
      { name: 'digest', expression: '0 9 * * *', prompt: 'p', channel: 'C111', ...over },
      ownerContext,
      storage,
    );

  it('cron_create stores nothing by default or for main, and runOn node for node — and says so', () => {
    expect(create().isError).toBe(false);
    expect('runOn' in storage.getAll()[0]).toBe(false);
    expect(create({ name: 'm', run_on: 'main' }).isError).toBe(false);
    expect('runOn' in storage.getAll()[1]).toBe(false);
    const node = create({ name: 'n', run_on: 'node' });
    expect(node.isError).toBe(false);
    expect(node.text).toContain('run on: node');
    expect(storage.getAll()[2].runOn).toBe('node');
  });

  it('cron_create refuses any other run_on, creating nothing', () => {
    const bad = create({ run_on: 'mac' });
    expect(bad).toEqual({ isError: true, text: "Error: Invalid run_on 'mac'. Use 'main' or 'node'" });
    expect(storage.getAll()).toHaveLength(0);
  });

  it('cron_update sets node, shows it, and main clears it; anything else is refused', () => {
    seedJob(storage);
    const set = handleUpdate({ name: 'daily', run_on: 'node' }, ownerContext, storage);
    expect(set.isError).toBe(false);
    expect(set.text).toContain('Run on: node');
    expect(storage.getAll()[0].runOn).toBe('node');
    const back = handleUpdate({ name: 'daily', run_on: 'main' }, ownerContext, storage);
    expect(back.isError).toBe(false);
    expect(back.text).toContain('Run on: main');
    expect('runOn' in storage.getAll()[0]).toBe(false);
    expect(handleUpdate({ name: 'daily', run_on: 'NODE' }, ownerContext, storage)).toEqual({
      isError: true,
      text: "Error: Invalid run_on 'NODE'. Use 'main' or 'node'",
    });
  });

  it('cron_list shows run-on only for a job that runs on the node', () => {
    seedJob(storage);
    seedJob(storage, { name: 'nodey', runOn: 'node' });
    const text = handleList(ownerContext, storage).text;
    const [daily, nodey] = text.split('\n- ').slice(1);
    expect(daily).not.toContain('run-on');
    expect(nodey).toContain('| run-on:node');
  });

  it('both tool schemas advertise run_on (main | node)', async () => {
    for (const name of ['cron_create', 'cron_update']) {
      const tool = advertised().find((t) => t.name === name);
      expect(tool.inputSchema.properties.run_on.enum).toEqual(['main', 'node']);
      expect(tool.inputSchema.properties.run_on.description).toContain('default run location');
    }
  });
});

// ---------------------------------------------------------------------------
// outputChannels — a person's word only (#1584): the owner types `cron output`.
// ---------------------------------------------------------------------------
describe('output channels are not the model’s to set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-mcp-output-'));
  const storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
  const owner = { user: 'U_OWNER', channel: 'C_DEFAULT' };
  const list = ['C0TEAM'];
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('cron_create and cron_update leave them as they are, under any name; cron_list shows what the owner set', () => {
    const args = { name: 'report', expression: '0 0 * * *', prompt: 'p' };
    expect(handleCreate({ ...args, outputChannels: list, output_channels: list }, owner, storage).isError).toBe(false);
    expect(storage.getAll()[0]).not.toHaveProperty('outputChannels');
    expect(handleList(owner, storage).text).not.toContain('posts-to');

    storage.updateJob('U_OWNER', 'report', { outputChannels: list }, 'U_OWNER');
    const more = { name: 'report', prompt: 'q', outputChannels: ['C0ELSE'], output_channels: ['C0ELSE'] };
    expect(handleUpdate(more, owner, storage).isError).toBe(false);
    expect(storage.getAll()[0]).toMatchObject({ prompt: 'q', outputChannels: list });
    expect(handleList(owner, storage).text).toContain('posts-to:C0TEAM');
    // A person: by the id a post takes, and that it is a DM.
    storage.updateJob('U_OWNER', 'report', { outputChannels: ['U0ANN', ...list] }, 'U_OWNER');
    expect(handleList(owner, storage).text).toContain('posts-to:C0TEAM,U0ANN(DM) ');
    storage.updateJob('U_OWNER', 'report', { outputChannels: list }, 'U_OWNER');
  });
});

describe('a job whose target only posts its prompt', () => {
  it('is listed as one that nothing runs: its history says success all the same', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-mcp-dm-'));
    const storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
    const owner = { user: 'U_OWNER', channel: 'C_DEFAULT' };
    const args = { expression: '0 0 * * *', prompt: 'p' };
    handleCreate({ ...args, name: 'runs' }, owner, storage);
    handleCreate({ ...args, name: 'only-dm', target: 'dm' }, owner, storage);
    handleCreate({ ...args, name: 'only-thread', target: 'thread', threadTs: '1.1' }, owner, storage);
    const line = (name: string) =>
      handleList(owner, storage)
        .text.split('\n')
        .find((l) => l.includes(`**${name}**`));
    expect(line('runs')).not.toContain('nothing runs it');
    expect(line('only-dm')).toContain('target:dm (posts the prompt text only, nothing runs it)');
    expect(line('only-thread')).toContain('target:thread(ts:1.1) (posts the prompt text only, nothing runs it)');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('cron_update', () => {
  it('says what becomes of the thread when a thread job is made to run: it is kept until it is cleared', () => {
    const tool = advertised().find((t) => t.name === 'cron_update');
    for (const said of [tool.description, tool.inputSchema.properties.target.description]) {
      expect(said).toContain('clear_threadTs');
      expect(said).not.toContain('clears thread anchor');
      // fastlane never goes on in a session that is there.
      expect(said).toContain('fastlane');
    }
  });

  it('says of a job made a reminder that a fire which already waits still runs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-mcp-queued-'));
    const storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
    const owner = { user: 'U_OWNER', channel: 'C_DEFAULT' };
    handleCreate({ name: 'daily', expression: '0 0 * * *', prompt: 'p' }, owner, storage);
    expect(handleUpdate({ name: 'daily', target: 'dm' }, owner, storage).text).toContain('already waits');
    expect(handleUpdate({ name: 'daily', target: 'channel' }, owner, storage).text).not.toContain('already waits');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
