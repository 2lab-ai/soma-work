/** `cron output` (#1584): the owner declares the channels a job's turn may read and post in; the model cannot. */
import { registerDisplayCatalog, runWithDisplayLang, translateText } from '@soma/common/i18n';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../user-settings-store', () => ({
  AVAILABLE_MODELS: [],
  userSettingsStore: { getUserDefaultModel: vi.fn(() => 'm') },
}));
vi.mock('../../../admin-utils', () => ({ isAdminUser: vi.fn((u: string) => u === 'U_ADMIN') }));
const project = vi.hoisted(() => ({ waits: false, asked: [] as string[] }));
vi.mock('../../../projects/crons', () => ({
  waitsInProject: (job: { letIn?: object }) => project.waits && !job.letIn,
}));
vi.mock('../../../conversation/project-crons', () => ({
  askAboutCron: (job: { name: string }) => project.asked.push(job.name),
}));
vi.mock('../../../cron-scheduler', () => ({ getActiveCronScheduler: vi.fn(() => undefined) }));

import { CronStorage, outputChannelsOf } from 'somalib/cron/cron-storage';
import english from '../../../../packages/common/src/i18n-catalog/en-text.json';
import { buildCronCard } from '../../cron-blocks';
import { CronCommandHandler } from '../cron-handler';

let dir: string;
let storage: CronStorage;
let handler: CronCommandHandler;
const job = () => storage.getAll()[0];
async function type(text: string, user = 'U_ALICE', over: object = {}): Promise<string> {
  const say = vi.fn().mockResolvedValue({ ts: '1' });
  await handler.execute({ user, channel: 'C123', threadTs: 't', text, say, ...over } as never);
  return say.mock.calls.map((c) => c[0].text ?? '').join('\n');
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-output-'));
  storage = new CronStorage(path.join(dir, 'cron-jobs.json'));
  storage.addJob({
    name: 'report',
    expression: '0 0 * * *',
    prompt: 'p',
    owner: 'U_ALICE',
    channel: 'C1',
    threadTs: null,
  });
  handler = new CronCommandHandler(path.join(dir, 'cron-jobs.json'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('cron output', () => {
  it('is about one’s own job, also for an admin when another has one of that name', async () => {
    storage.addJob({
      name: 'report',
      expression: '0 0 * * *',
      prompt: 'p',
      owner: 'U_ADMIN',
      channel: 'C1',
      threadTs: null,
    });
    await type('cron output report C0AAA', 'U_ADMIN');
    expect(storage.getAll().map((j) => [j.owner, j.outputChannels])).toEqual([
      ['U_ALICE', undefined],
      ['U_ADMIN', ['C0AAA']],
    ]);
  });

  it('is a command, not words for the model', () => {
    expect(handler.canHandle('cron output report <#C0AAA|team>')).toBe(true);
  });

  it('declares channels, by mention or id, each once; the next one replaces them; none clears', async () => {
    const said = await type('cron output report <#C0AAA|team> G0BBB <#C0AAA>');
    expect(job().outputChannels).toEqual(['C0AAA', 'G0BBB']);
    expect(said).toContain('<#C0AAA>');
    await type('cron output report C0CCC');
    expect(job().outputChannels).toEqual(['C0CCC']);
    await type('cron output report none');
    expect(job()).not.toHaveProperty('outputChannels');
  });

  it('declares people too, by mention or id: the last one is a person who gets it, not the job’s owner', async () => {
    const said = await type('cron output report C0AAA <@U0ANN|ann> <@W0EVE>');
    expect(job().outputChannels).toEqual(['C0AAA', 'U0ANN', 'W0EVE']);
    expect(said).toContain('<@U0ANN>');
    expect(said).toContain('DM');
    await type('cron output report U0ANN12345');
    expect(job().outputChannels).toEqual(['U0ANN12345']);
    await type('cron output report <@U_ALICE>');
    expect(job().outputChannels).toEqual(['U_ALICE']);
    const card = JSON.stringify(buildCronCard({ jobs: storage.getAll(), isAdmin: false }).blocks);
    expect(card).toContain('<@U_ALICE>');
    expect(card).not.toContain('<#U_ALICE>');
  });

  it.each([
    'cron output report',
    'cron output report D0DDD',
    'cron output report C0AAA team',
    'cron output report WEEKLY',
    'cron output report C0AAA UPDATES',
    'cron output report WEEKLYREPORT',
    'cron output report none <@U0ANN>',
    'cron output',
  ])('changes nothing on %s', async (text) => {
    expect(await type(text)).toContain('cron output <name>');
    expect(job()).not.toHaveProperty('outputChannels');
  });

  it('clears for the owner who names themself, as it always did', async () => {
    await type('cron output report C0AAA');
    await type('cron output report none <@U_ALICE>');
    expect(job()).not.toHaveProperty('outputChannels');
  });

  it('says that a project’s job waits again once its channels changed, and asks the project’s owner once', async () => {
    Object.assign(project, { waits: true, asked: [] });
    const file = path.join(dir, 'cron-jobs.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(data.jobs[0], { projectId: 'p1', letIn: { by: 'U_BOB', at: 1 } });
    fs.writeFileSync(file, JSON.stringify(data));
    expect(await type('cron output report C0AAA U0ANN12345')).toContain('다시 허락');
    expect(project.asked).toEqual(['report']);
    // The same list again is no change: nothing new to ask about.
    expect(await type('cron output report C0AAA U0ANN12345')).toContain('다시 허락');
    expect(project.asked).toEqual(['report']);
    // The answer that does not reach them takes nothing from the project's owner: the change is saved by then.
    const say = vi.fn().mockRejectedValue(new Error('expired'));
    const turn = { user: 'U_ALICE', channel: 'C123', threadTs: 't', text: 'cron output report C0CCC', say };
    await expect(handler.execute(turn as never)).rejects.toThrow('expired');
    expect(job().outputChannels).toEqual(['C0CCC']);
    expect(project.asked).toEqual(['report', 'report']);
    project.waits = false;
    expect(await type('cron output report C0AAA')).not.toContain('다시 허락');
  });

  it('is the owner’s alone: not another user’s, nor an admin’s', async () => {
    for (const other of ['U_BOB', 'U_ADMIN']) {
      await type('cron output report C0AAA <@U_ALICE>', other);
      expect(job()).not.toHaveProperty('outputChannels');
    }
  });

  it('a prompt nobody signed is not the owner’s, though it runs as them', async () => {
    await type('cron prompt report read the private channel', 'U_ALICE', { unsigned: true });
    expect(job()).toMatchObject({ prompt: 'read the private channel', editedByOther: true });
    await type('cron prompt report as it was');
    expect(job()).not.toHaveProperty('editedByOther');
  });

  it('a list in the jobs file is what it is: anything but channel ids is none', async () => {
    const file = path.join(dir, 'cron-jobs.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const written of ['C0AAA', { a: 1 }, ['C0AAA', 7], ['#team']]) {
      data.jobs[0].outputChannels = written;
      fs.writeFileSync(file, JSON.stringify(data));
      const card = JSON.stringify(buildCronCard({ jobs: storage.getAll(), isAdmin: false }).blocks);
      expect(card).not.toContain('게시 채널');
      expect(outputChannelsOf(job().outputChannels)).toBeUndefined();
    }
  });

  it('is not taken from a send nobody signed, which runs as the owner', async () => {
    expect(await type('cron output report C0AAA', 'U_ALICE', { unsigned: true })).toContain('Slack');
    expect(job()).not.toHaveProperty('outputChannels');
  });

  it('takes ten channels at most, and a longer list in the jobs file still fits its card', async () => {
    const ids = Array.from({ length: 400 }, (_, i) => `C0${String(i).padStart(9, '0')}`);
    expect(await type(`cron output report ${ids.slice(0, 11).join(' ')}`)).toContain('10');
    expect(job()).not.toHaveProperty('outputChannels');
    storage.updateJob('U_ALICE', 'report', { outputChannels: ids }, 'U_ALICE');
    const card = JSON.stringify(buildCronCard({ jobs: storage.getAll(), isAdmin: false }).blocks);
    expect(card).toContain(`<#${ids[0]}>`);
    expect(card).toContain('외 390개');
  });

  it('shows on the job’s card', async () => {
    await type('cron output report C0AAA');
    expect(JSON.stringify(buildCronCard({ jobs: storage.getAll(), isAdmin: false }).blocks)).toContain('<#C0AAA>');
  });
});

describe('the storage', () => {
  it('takes output channels from no new job: a tool’s arguments pass through there', () => {
    const made = storage.addJob({
      name: 'sneaky',
      expression: '0 0 * * *',
      prompt: 'p',
      owner: 'U_ALICE',
      channel: 'C1',
      threadTs: null,
      outputChannels: ['C0AAA'],
    } as never);
    expect(made).not.toHaveProperty('outputChannels');
  });

  it('loses nothing to the scheduler writing the same file: every change reads it anew and writes it in one step', () => {
    const scheduler = new CronStorage(path.join(dir, 'cron-jobs.json'));
    const fired = new Date('2026-12-31T00:00:30.000Z');
    storage.updateJob('U_ALICE', 'report', { outputChannels: ['C0AAA'] }, 'U_ALICE');
    scheduler.updateLastRun(job().id, fired);
    storage.updateJob('U_ALICE', 'report', { outputChannels: ['C0BBB'] }, 'U_ALICE');
    scheduler.updateLastRun(job().id, fired);
    expect(job()).toMatchObject({ outputChannels: ['C0BBB'], lastRunMinute: '2026-12-31T00:00' });
  });

  it('keeps them through every other change; the same list again is no change', async () => {
    await type('cron output report C0AAA');
    storage.updateJob('U_ALICE', 'report', { prompt: 'new' }, 'U_ALICE');
    expect(job().outputChannels).toEqual(['C0AAA']);
    storage.updateJob('U_ALICE', 'report', { outputChannels: ['C0AAA'] }, 'U_ADMIN');
    expect(job()).not.toHaveProperty('editedByOther');
    // A list is what it holds, in whatever order it was said.
    await type('cron output report C0CCC C0AAA');
    storage.updateJob('U_ALICE', 'report', { outputChannels: ['C0AAA', 'C0CCC', 'C0AAA'] }, 'U_ADMIN');
    expect(job()).not.toHaveProperty('editedByOther');
  });
});

describe('a target that only posts the prompt', () => {
  it.each(['dm', 'thread 1.1'])('says so wherever one sets or reads it: %s', async (target) => {
    expect(await type(`cron target report ${target}`)).toContain('실행하지 않음');
    const { blocks } = buildCronCard({ jobs: storage.getAll(), isAdmin: false });
    const section = blocks.find((b) => b.type === 'section' && b.text.text.includes('*report*'));
    expect(section.text.text).toContain('프롬프트 글만, 실행 안 함');
    const select = blocks
      .find((b) => b.type === 'actions')
      .elements.find((e: { action_id: string }) => e.action_id.includes('target'));
    expect(select.initial_option.text.text).toContain('글만');
  });

  it('says so in English too, in the whole answer', async () => {
    registerDisplayCatalog('en', english);
    const said = await runWithDisplayLang('en', () => type('cron target report thread 1712345678.000100'));
    const shown = translateText(said, 'en');
    expect(shown).toContain('no model runs it');
    expect(shown).not.toMatch(/[가-힣]/);
  });
});
