/** The Slack DM that tells a person what waits for them in a project (`ChatHost.remind`). */

import type { ChatHostDeps } from './host';
import type { Reminder } from './port';

/** Tasks one message names. The page has them all. */
const NAMED_MAX = 10;
const TITLE_MAX = 150;
const TEXT_MAX = 500;

const TOLD = '프로젝트에서 답이나 허락을 기다리는 작업이 있습니다';
const QUESTION = '❓ 답을 기다립니다';
const PERMISSION = '🔐 허락을 기다립니다';

type Message = NonNullable<ReturnType<Parameters<ChatHostDeps['tell']>[1]>>;

const clip = (text: string, max: number): string => {
  const letters = [...text.trim()];
  return letters.length > max ? `${letters.slice(0, max - 1).join('')}…` : letters.join('');
};
const label = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } });

/**
 * What people wrote — the project's name, a title, a question — is in `rich_text`: there it is neither translated
 * (display-translate.ts) nor read as mrkdwn, so a title pings nobody. `linkOf`: a task's address, none while no page is up.
 */
export function reminderMessage(
  projectName: string,
  waits: readonly Reminder[],
  linkOf: (taskId: string) => string | undefined,
  page?: string,
): Message {
  const name = { type: 'text', text: clip(projectName, TITLE_MAX) || '-', style: { bold: true } };
  const blocks: object[] = [
    label(TOLD),
    { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [name] }] },
  ];
  for (const { taskId, title, kind, text } of waits.slice(0, NAMED_MAX)) {
    const url = linkOf(taskId);
    const named = { text: clip(title, TITLE_MAX) || taskId, style: { bold: true } };
    const asked = clip(text ?? '', TEXT_MAX);
    blocks.push(label(kind === 'question' ? QUESTION : PERMISSION), {
      type: 'rich_text',
      elements: [
        { type: 'rich_text_section', elements: [url ? { type: 'link', url, ...named } : { type: 'text', ...named }] },
        ...(asked ? [{ type: 'rich_text_quote', elements: [{ type: 'text', text: asked }] }] : []),
      ],
    });
  }
  const more = waits.length - NAMED_MAX;
  if (more > 0) blocks.push(label(`그 밖에 ${more}개가 더 기다립니다`));
  // What a reader without the blocks hears: that something waits, and where. No words of people: here they would be mrkdwn.
  const where = (waits.length === 1 ? linkOf(waits[0].taskId) : undefined) ?? page;
  return { text: where ? `${TOLD}\n${where}` : TOLD, blocks };
}
