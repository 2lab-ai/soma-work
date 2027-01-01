/** The Slack DM for what waits for a person in a project. */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerDisplayCatalog } from '@soma/common/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setOpenQuestions } from '../../../slack/asked-question';
import { translateBlockTree } from '../../../slack/display-translate';
import { openTestVault, type TestVault } from '../../../test-utils/project-vault';
import type { Project } from '../../vault';
import { type ChatHostDeps, createChatHost } from '../host';
import type { Reminder } from '../port';
import { reminderMessage } from '../reminder';

const CATALOG = join(__dirname, '../../../../packages/common/src/i18n-catalog/en-text.json');
registerDisplayCatalog('en', JSON.parse(readFileSync(CATALOG, 'utf8')));

const OWNER = 'U0OWNER1';
const asks = (over: Partial<Reminder> = {}): Reminder => ({
  taskId: 'a',
  wait: 'q1',
  title: 'Paint it',
  kind: 'question',
  text: 'Which colour?',
  ...over,
});

describe('the message', () => {
  const link = (taskId: string) => `https://soma.example/p#task=${taskId}`;

  it('names the project, each task with its address, and what a question asks', () => {
    const { text, blocks } = reminderMessage(
      'Rocket',
      [asks(), asks({ taskId: 'b', kind: 'permission', text: undefined })],
      link,
    );
    expect(text).toContain('기다리는 작업');
    const said = JSON.stringify(blocks);
    for (const part of [
      'Rocket',
      'Paint it',
      link('a'),
      'Which colour?',
      '답을 기다립니다',
      link('b'),
      '허락을 기다립니다',
    ]) {
      expect(said).toContain(part);
    }
  });

  it('is in the reader’s language, and what people wrote stays as they wrote it', () => {
    // Words the bot has a translation for, as a title and as a question.
    const { blocks } = reminderMessage(
      '작업을 찾을 수 없습니다',
      [asks({ title: '바꿀 내용이 없습니다', text: '<!channel> 바꿀 내용이 없습니다' })],
      link,
    );
    const said = JSON.stringify(translateBlockTree(blocks, 'en'));
    expect(said).toContain('Waits for an answer');
    for (const own of ['작업을 찾을 수 없습니다', '바꿀 내용이 없습니다', '<!channel>']) expect(said).toContain(own);
    // Slack reads mrkdwn only in these: nothing of a person's is there.
    const marked = JSON.stringify(blocks.filter((block) => (block as { type: string }).type === 'section'));
    expect(marked).not.toMatch(/channel|바꿀/);
  });

  it('many and long ones still fit one message, and it says how many are left out', () => {
    const many = Array.from({ length: 60 }, (_, n) =>
      asks({ taskId: `t${n}`, title: '가'.repeat(900), text: '나'.repeat(9_000) }),
    );
    const { blocks } = reminderMessage('p', many, () => undefined);
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(blocks).length).toBeLessThan(12_000);
    expect(JSON.stringify(translateBlockTree(blocks, 'en'))).toContain('50 more are waiting');
  });

  it('nothing in it is empty: Slack refuses the whole message for one empty text', () => {
    const { blocks } = reminderMessage(' ', [asks({ title: ' ', text: ' ' })], () => undefined);
    expect(JSON.stringify(blocks)).not.toMatch(/"text":"\s*"/);
  });
});

describe('it goes', () => {
  let test: TestVault;
  let project: Project;
  let told: { userId: string; message: object }[];
  let hidden: string[];
  let asked: object;
  /** The waits that are open, of any task. */
  let open: string[];
  let opened: () => Promise<void>;
  const host = (hears: ChatHostDeps['hears']) =>
    createChatHost({
      hears,
      board: () => ({ tasks: [{ taskId: 'a' }, { taskId: 'b' }] }) as never,
      live: () =>
        ({ session: asked, card: { pendingPermissions: open.map((approvalId) => ({ approvalId })) } }) as never,
      reads: (_project, _user, { taskId }) => !hidden.includes(taskId),
      tell: async (userId, message) => {
        await opened();
        const said = message();
        if (said) told.push({ userId, message: said });
      },
      pageOf: (id) => `https://soma.example/dashboard/projects/${id}`,
    } as Partial<ChatHostDeps> as ChatHostDeps);

  beforeEach(() => {
    test = openTestVault();
    project = test.project(OWNER);
    told = [];
    hidden = [];
    open = ['q1', 'q2'];
    asked = {};
    opened = async () => {};
  });
  afterEach(() => test.close());

  it('with the tasks’ addresses, and not to who hears of nothing', async () => {
    const waits = [asks(), asks({ taskId: 'b', title: 'Clean it', kind: 'permission', text: undefined })];
    await host(() => false).remind(project, OWNER, waits);
    expect(told).toEqual([]);
    await host(() => true).remind(project, OWNER, waits);
    expect(told).toHaveLength(1);
    expect(told[0].userId).toBe(OWNER);
    expect(JSON.stringify(told[0])).toContain(`https://soma.example/dashboard/projects/${project.id}#task=b`);
  });

  it('without what they may not see any more once Slack has a place for it, and not at all when nothing is left', async () => {
    const waits = [asks(), asks({ taskId: 'b', title: 'Clean it', kind: 'permission', text: undefined })];
    opened = async () => void (hidden = ['a']);
    await host(() => true).remind(project, OWNER, waits);
    expect(JSON.stringify(told)).toContain('Clean it');
    expect(JSON.stringify(told)).not.toContain('Which colour?');
    opened = async () => void (hidden = ['a', 'b']);
    await host(() => true).remind(project, OWNER, waits);
    expect(told).toHaveLength(1);
  });

  it('of a question what it asks when the message goes', async () => {
    open = [];
    const pendingQuestion = { type: 'user_choice', question: 'Which shade of it?', choices: [] };
    asked = { activityState: 'waiting', actionPanel: { pendingQuestion, questionTurnId: 'q1' } };
    await host(() => true).remind(project, OWNER, [asks()]);
    expect(JSON.stringify(told)).toContain('Which shade of it?');
    expect(JSON.stringify(told)).not.toContain('Which colour?');
  });

  it('of a form that is answered in part by then only the rest', async () => {
    open = [];
    const questions = ['Which colour?', 'Which size?'].map((each) => ({ id: each, question: each, choices: [] }));
    const question = { type: 'user_choices', question: '', questions };
    const pendingChoice = { turnId: 'q1', kind: 'multi', formIds: ['f2'], question };
    asked = { activityState: 'waiting', actionPanel: { pendingChoice } };
    setOpenQuestions((_session, all) => all.filter(({ id }) => id === 'Which size?'));
    try {
      await host(() => true).remind(project, OWNER, [asks()]);
    } finally {
      setOpenQuestions(undefined);
    }
    expect(JSON.stringify(told)).toContain('Which size?');
    expect(JSON.stringify(told)).not.toContain('Which colour?');
  });

  it('nor another question that has taken its place, nor anything of a project that was put away', async () => {
    open = [];
    const pendingChoice = {
      turnId: 'q1',
      createdAt: 2,
      question: { type: 'user_choice', question: 'Next?', choices: [] },
    };
    asked = { activityState: 'waiting', actionPanel: { pendingChoice } };
    await host(() => true).remind(project, OWNER, [asks({ wait: 'q1@1', at: 1 })]);
    await host(() => true).remind(project, OWNER, [asks({ wait: 'q1@2', at: 2 })], () => false);
    expect(told).toEqual([]);
    await host(() => true).remind(project, OWNER, [asks({ wait: 'q1@2', at: 2 })]);
    expect(told).toHaveLength(1);
  });

  it('nor what they have answered by then, though the task goes on and asks the next thing', async () => {
    opened = async () => void (open = ['q2']);
    await host(() => true).remind(project, OWNER, [asks()]);
    expect(told).toEqual([]);
  });
});
