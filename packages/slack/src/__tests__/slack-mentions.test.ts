/**
 * Host mirrors of model text never ping. A mention belongs to the model's own message; the task list built from
 * its todos, the Executive Summary's TL;DR on the thread head, the summary document posted in the thread and the
 * thread header's title (the model-generated summary title) re-render that text, and every ping from them notifies
 * the same people again. The mirrors break each notifying sequence with a zero-width space and keep every visible
 * character; text without one is posted exactly as before. (The follow-up question card is covered in
 * src/slack/__tests__/follow-up-question.test.ts: it lives outside this package.)
 */
import { describe, expect, it, vi } from 'vitest';
import { neutralizeSlackMentions as fromReleaseNotesPoster } from '../release-notes-poster';
import { neutralizeSlackMentions } from '../slack-mentions';
import { SummaryService } from '../summary-service';
import { TaskListBlockBuilder, type Todo } from '../task-list-block-builder';
import { ThreadHeaderBuilder } from '../thread-header-builder';

const GROUP = '<!subteam^S0000000001|grp>';
const USER = '<@U0000000001>';
const HERE = '<!here>';
/** A sequence Slack turns into a notification: `<!…>` or `<@…>`. */
const RAW_MENTION = /<[!@]/;
/** What the reader sees: the text without its zero-width spaces. */
const visible = (text: string) => text.replace(/\u200B/g, '');

/** Every text Slack parses as mrkdwn in a block list: section text and fields, context elements. */
function mrkdwnTexts(blocks: any[]): string[] {
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.text?.type === 'mrkdwn') texts.push(block.text.text);
    for (const field of block.fields ?? []) if (field.type === 'mrkdwn') texts.push(field.text);
    for (const element of block.elements ?? []) if (element.type === 'mrkdwn') texts.push(element.text);
  }
  return texts;
}

describe('neutralizeSlackMentions', () => {
  it.each([GROUP, USER, HERE, '<!channel>', '<!everyone>'])('breaks %s and keeps every visible character', (token) => {
    const text = `ping ${token} now`;
    const out = neutralizeSlackMentions(text);
    expect(out).not.toMatch(RAW_MENTION);
    expect(visible(out)).toBe(text);
  });

  it('returns text without a notifying sequence unchanged: channel links, URLs, e-mail, a<b>', () => {
    const text = 'see <#C0000000001>, <https://example.com|the doc>, a@b.co and a<b>c';
    expect(neutralizeSlackMentions(text)).toBe(text);
  });

  it('is idempotent', () => {
    const once = neutralizeSlackMentions(`${GROUP} ${USER}`);
    expect(neutralizeSlackMentions(once)).toBe(once);
  });

  it('is still exported by the release notes poster', () => {
    expect(fromReleaseNotesPoster).toBe(neutralizeSlackMentions);
  });
});

// 75 characters: under the 80-character task title cap.
const NAMING = `post the reply to ${GROUP}, cc ${USER} and ${HERE}`;

describe('task list built from the todos', () => {
  const todos: Todo[] = [
    { id: '1', content: NAMING, status: 'in_progress', priority: 'high' },
    { id: '2', content: `ask ${USER}`, status: 'pending', priority: 'medium' },
  ];

  it('plan message: the top-level text, the mrkdwn fallback and the card titles ping no one', () => {
    const { text, blocks } = TaskListBlockBuilder.buildPlanTasks(todos);

    // Slack reads the top-level text as mrkdwn; on the text-only fallback post it is the whole message.
    expect(text).not.toMatch(RAW_MENTION);
    expect(visible(text)).toBe(`⏳ ${NAMING}\n⬜ ask ${USER}`);

    const mrkdwn = mrkdwnTexts(blocks);
    expect(mrkdwn).toHaveLength(1);
    expect(mrkdwn[0]).not.toMatch(RAW_MENTION);

    const plan = blocks.find((block) => block.type === 'plan');
    for (const card of plan.tasks) expect(card.title).not.toMatch(RAW_MENTION);
    expect(plan.tasks.map((card: any) => visible(card.title))).toEqual([NAMING, `ask ${USER}`]);
  });

  it('native stream rows: the task_update titles ping no one', () => {
    const { title, tasks } = TaskListBlockBuilder.buildTaskChunks(todos);
    expect(title).toBe('Tasks (2)');
    for (const task of tasks) expect(task.title).not.toMatch(RAW_MENTION);
    expect(tasks.map((task) => visible(task.title))).toEqual([NAMING, `ask ${USER}`]);
  });

  it('a long todo is cut at the same visible character, and a mention the cut leaves open is still broken', () => {
    // 97 characters: the 80-character cap cuts inside the group mention.
    const content = `${'x'.repeat(70)} ${GROUP}`;
    const [row] = TaskListBlockBuilder.buildTaskChunks([
      { id: '1', content, status: 'pending', priority: 'low' },
    ]).tasks;
    expect(row.title).not.toMatch(RAW_MENTION);
    expect(visible(row.title)).toBe(`${content.slice(0, 79)}…`);
  });

  it('todos without a notifying sequence render exactly as before', () => {
    const plain: Todo[] = [
      { id: '1', content: 'Run `npm test` & fix <b> issues', status: 'completed', priority: 'high' },
      { id: '2', content: 'Email a@b.co about <#C0000000001>', status: 'pending', priority: 'medium' },
    ];
    const { text, blocks } = TaskListBlockBuilder.buildPlanTasks(plain);
    expect(text).toBe('✅ Run `npm test` & fix <b> issues\n⬜ Email a@b.co about <#C0000000001>');
    expect(blocks[0].tasks.map((card: any) => card.title)).toEqual([plain[0].content, plain[1].content]);
    expect(blocks[1].text.text).toBe(
      '✅ Run ʼnpm testʼ &amp; fix &lt;b&gt; issues\n⬜ Email a@b.co about &lt;#C0000000001&gt;',
    );
    expect(TaskListBlockBuilder.buildTaskChunks(plain).tasks.map((task) => task.title)).toEqual([
      plain[0].content,
      plain[1].content,
    ]);
  });
});

const TLDR = [`Posted the reply to ${GROUP} as asked`, `**PR #1** waits on ${USER}`, `${HERE} the deploy is done`];
const SUMMARY = [
  '<tldr>',
  ...TLDR,
  '</tldr>',
  '',
  '## SSOT',
  '```',
  `post the reply to ${GROUP}`,
  '```',
  '## Outcome',
  `- Replied in the thread and cc'd ${USER}; \`${HERE}\` was not used.`,
].join('\n');
/** The thread head as Slack showed it before: the visible text must stay exactly this. */
const TLDR_SURFACE = [
  '*Executive Summary · TL;DR*',
  `• Posted the reply to ${GROUP} as asked`,
  `• *PR #1* waits on ${USER}`,
  `• ${HERE} the deploy is done`,
].join('\n');
/** The in-thread document as Slack showed it before. */
const DOCUMENT = [
  '*Executive Summary*',
  '*TL;DR*',
  `• Posted the reply to ${GROUP} as asked`,
  `• *PR #1* waits on ${USER}`,
  `• ${HERE} the deploy is done`,
  '',
  '*SSOT*',
  '```',
  `post the reply to ${GROUP}`,
  '```',
  '*Outcome*',
  `- Replied in the thread and cc'd ${USER}; \`${HERE}\` was not used.`,
].join('\n');

describe('Executive Summary: the TL;DR on the thread head', () => {
  it('displayOnThread: the TL;DR lines ping no one, and the reader sees the same text', () => {
    const session: any = { isActive: true, actionPanel: {} };
    new SummaryService().displayOnThread(session, SUMMARY);

    const texts = mrkdwnTexts(session.actionPanel.summaryBlocks);
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toMatch(RAW_MENTION);
    expect(visible(texts[0])).toBe(TLDR_SURFACE);
    // The session keeps the model's words: the dashboard card reads them, and it is not Slack.
    expect(session.executiveSummary.tldr).toEqual(TLDR);
  });

  it('displayEsTldrOnThread: the TL;DR the model-run es wrote pings no one either', () => {
    const session: any = { isActive: true, actionPanel: {}, executiveSummary: { tldr: TLDR, at: 1, source: 'es' } };
    new SummaryService().displayEsTldrOnThread(session);

    const texts = mrkdwnTexts(session.actionPanel.summaryBlocks);
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toMatch(RAW_MENTION);
    expect(visible(texts[0])).toBe(TLDR_SURFACE);
  });
});

describe('Executive Summary: the document posted in the thread', () => {
  it('postInThread: neither the sections nor the fallback text ping anyone, and the reader sees the same text', async () => {
    const postMessage = vi.fn().mockResolvedValue({ ts: '1700000000.000200' });
    const session: any = {
      isActive: true,
      actionPanel: {},
      channelId: 'C0000000001',
      threadTs: '1700000000.000100',
      sessionTitle: `reply to ${GROUP}`,
    };
    await new SummaryService(undefined, { postMessage }).postInThread(session, SUMMARY);

    expect(postMessage).toHaveBeenCalledOnce();
    const [, fallback, options] = postMessage.mock.calls[0];
    expect(fallback).not.toMatch(RAW_MENTION);
    expect(visible(fallback)).toBe(`Executive Summary — reply to ${GROUP}`);
    const texts = mrkdwnTexts(options.blocks);
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toMatch(RAW_MENTION);
    expect(visible(texts[0])).toBe(DOCUMENT);
  });

  it('a document longer than one section: every section stays within 3000 characters and pings no one', () => {
    // 5000 characters and no newline, so the sections are cut at the length limit itself.
    const doc = `ping ${USER} `.repeat(250);
    const sections = new SummaryService().buildSummaryBlocks(doc).filter((block: any) => block.type === 'section');

    expect(sections.length).toBeGreaterThan(1);
    for (const section of sections) {
      expect(section.text.text.length).toBeLessThanOrEqual(3000);
      expect(section.text.text).not.toMatch(RAW_MENTION);
    }
    expect(visible(sections.map((section: any) => section.text.text).join(''))).toBe(`*Executive Summary*\n${doc}`);
  });

  it('a summary without a notifying sequence is posted exactly as before', async () => {
    const plain = [
      '<tldr>',
      'Fixed the **retry** loop in `a<b>`',
      'Email a@b.co, see <#C0000000001> and <https://example.com|the doc>',
      'Next: ship it',
      '</tldr>',
      '',
      '## Outcome',
      '- done & dusted',
    ].join('\n');
    const postMessage = vi.fn().mockResolvedValue({ ts: '1700000000.000200' });
    const service = new SummaryService(undefined, { postMessage });
    const session: any = { isActive: true, actionPanel: {}, channelId: 'C0000000001', threadTs: '1700000000.000100' };

    service.displayOnThread(session, plain);
    await service.postInThread(session, plain);

    const tldrLines = [
      '• Fixed the *retry* loop in `a<b>`',
      '• Email a@b.co, see <#C0000000001> and <https://example.com|the doc>',
      '• Next: ship it',
    ];
    expect(session.actionPanel.summaryBlocks).toEqual([
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: ['*Executive Summary · TL;DR*', ...tldrLines].join('\n') } },
    ]);
    const [, fallback, options] = postMessage.mock.calls[0];
    expect(fallback).toBe('Executive Summary');
    expect(options.blocks).toEqual([
      { type: 'divider' },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: ['*Executive Summary*', '*TL;DR*', ...tldrLines, '', '*Outcome*', '- done & dusted'].join('\n'),
        },
      },
    ]);
  });
});

// The model-generated summary title the header prefers over the stored session title.
const SUMMARY_TITLE = `Reply to ${GROUP} about ${USER}`;

describe('thread header: the summary title', () => {
  it('compact theme: the headline and the text fallback ping no one, and the reader sees the same text', () => {
    const payload = ThreadHeaderBuilder.fromSession(
      { summaryTitle: SUMMARY_TITLE, title: 'stored title', ownerName: 'Ann' },
      { theme: 'compact' },
    );
    const headline = payload.blocks?.[0];
    expect(headline.type).toBe('section');
    expect(headline.text.text).not.toMatch(RAW_MENTION);
    expect(visible(headline.text.text)).toBe(`*Ann — ${SUMMARY_TITLE}*`);
    expect(payload.text).not.toMatch(RAW_MENTION);
    expect(visible(payload.text)).toBe(`${SUMMARY_TITLE}\nAnn`);
  });

  it('minimal theme: the title in the context line pings no one', () => {
    const payload = ThreadHeaderBuilder.fromSession(
      { summaryTitle: SUMMARY_TITLE, ownerName: 'Ann' },
      { theme: 'minimal' },
    );
    const texts = mrkdwnTexts(payload.blocks ?? []);
    for (const text of texts) expect(text).not.toMatch(RAW_MENTION);
    expect(texts.map(visible)).toContain(SUMMARY_TITLE);
  });

  it('default theme: the header line pings no one; the owner mention the header itself carries is left as it is', () => {
    const payload = ThreadHeaderBuilder.fromSession(
      { summaryTitle: SUMMARY_TITLE, ownerId: 'U0000000002' },
      { theme: 'default' },
    );
    const header = (payload.blocks ?? []).find((block) => block.type === 'header');
    expect(header.text.text).not.toMatch(RAW_MENTION);
    expect(visible(header.text.text)).toBe(SUMMARY_TITLE);
    expect(mrkdwnTexts(payload.blocks ?? [])).toContain('<@U0000000002>');
  });

  it('a title without a notifying sequence renders exactly as before', () => {
    const plain = 'Fix the <b> & retry loop, see <#C0000000001>';
    const payload = ThreadHeaderBuilder.fromSession({ summaryTitle: plain, ownerName: 'Ann' }, { theme: 'compact' });
    expect(payload.blocks?.[0]).toEqual({ type: 'section', text: { type: 'mrkdwn', text: `*Ann — ${plain}*` } });
    expect(payload.text).toBe(`${plain}\nAnn`);
  });
});
