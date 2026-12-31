/**
 * How much of a small or folding screen the words of a project get: the project's page and the dashboard's project
 * cards, on the example server, in Chromium. It fails where the conversation has less than its share, something is
 * wider than the screen, or words and buttons are too small for a finger.
 *
 *   CONVERSATION_VIEWER_PORT=33991 … npx tsx scripts/projects-page-server.ts     (see there; it prints READY {…})
 *   node scripts/verification/probe-projects-screens.mjs '<the JSON after READY>' [folder for screenshots]
 *
 * Where the sizes come from. iPhone Duo: what WebKit says Safari 27.1 gives a page while its bars show
 * (https://webkit.org/blog/18486/webkit-features-for-safari-27-1/). Galaxy Z Fold8: Samsung publishes pixels only
 * (1248 × 1972 folded, 1848 × 2448 unfolded); at 3 pixels to one the folded page is 416 wide, and unfolded it is
 * somewhere from 616 to 840, as the ratio may be 3 to 2.2 and the owner can change it. Its heights leave room for the
 * browser's bars and are ours.
 */

import * as path from 'node:path';
import { chromium } from 'playwright';

/** Width, height, and the least share of the height for the chat (a line under it says when an answer is being written) and for an open task. */
const SCREENS = {
  'duo-folded': [382, 580, 0.55, 0.65],
  'duo-folded-sideways': [594, 368, 0.5, 0.5],
  'duo-unfolded': [669, 867, 0.7, 0.75],
  'duo-unfolded-sideways': [951, 585, 0.6, 0.45],
  'fold8-folded': [416, 560, 0.55, 0.65],
  'fold8-unfolded-616': [616, 700, 0.65, 0.75],
  'fold8-unfolded-704': [704, 830, 0.7, 0.75],
  'fold8-unfolded-840': [840, 1000, 0.75, 0.8],
  'fold8-unfolded-sideways': [933, 600, 0.6, 0.45],
};
const TEXT_MIN = 12;
const FINGER_MIN = 38;

const [ready, folder] = process.argv.slice(2);
if (!ready) throw new Error('give the JSON the example server prints after READY');
const at = JSON.parse(ready);
const wrong = [];
let signedIn;

/** What the page looks like now, to someone who sees it. */
const measure = (page) =>
  page.evaluate(() => {
    const height = (id) => document.getElementById(id)?.getBoundingClientRect().height ?? 0;
    const small = new Set();
    const thin = new Set();
    const named = (e) => e.id || String(e.className).split(' ')[0] || e.tagName;
    for (const e of document.querySelectorAll('body *')) {
      const box = e.getBoundingClientRect();
      if (!e.getClientRects().length || box.width < 2 || box.bottom < 0 || box.top > innerHeight) continue;
      const size = Number.parseFloat(getComputedStyle(e).fontSize);
      if ([...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) small.add(`${size}px ${named(e)}`);
      // A row's title covers the row.
      const covers = getComputedStyle(e, '::after').position === 'absolute';
      if (e.matches('button, a, [role="tab"], summary') && !covers) thin.add(`${Math.round(box.height)}px ${named(e)}`);
    }
    return {
      wider: document.documentElement.scrollWidth - innerWidth,
      chat: height('ch-scroll') / innerHeight,
      task: height('ts-scroll') / innerHeight,
      small: [...small],
      thin: [...thin],
    };
  });

for (const [name, [width, height, chat, task]] of Object.entries(SCREENS)) {
  const browser = await chromium.launch({ args: (process.env.CHROMIUM_ARGS ?? '').split(' ').filter(Boolean) });
  const context = await browser.newContext({
    ...{ viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'ko-KR' },
    ...(signedIn ? { storageState: signedIn } : {}),
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => wrong.push(`${name}: ${error}`));
  if (!signedIn) {
    await page.goto(at.signIn);
    signedIn = await context.storageState();
  }
  const look = async (what) => {
    await page.waitForTimeout(1_000);
    if (folder) await page.screenshot({ path: path.join(folder, `${name}-${what}.png`) });
    const seen = await measure(page);
    const under = (all, least) => all.filter((each) => Number.parseFloat(each) < least);
    if (seen.wider > 0) wrong.push(`${name}, ${what}: ${seen.wider}px wider than the screen`);
    for (const each of under(seen.small, TEXT_MIN)) wrong.push(`${name}, ${what}: text of ${each}`);
    for (const each of under(seen.thin, FINGER_MIN)) wrong.push(`${name}, ${what}: a button of ${each}`);
    return seen;
  };
  await page.goto(new URL('/dashboard', at.project).href);
  await page.waitForSelector('#project-strip-cards li');
  const cards = await page.locator('#project-strip').boundingBox();
  if (width < 840 && (cards?.y ?? height) > height / 2) wrong.push(`${name}: the project cards are off the screen`);
  await page.goto(at.project);
  await page.waitForSelector('#ch-posts > li');
  const talk = await look('chat');
  const tab = page.locator('#pp-tab-tasks');
  if (await tab.isVisible()) await tab.tap();
  await look('tasks');
  await page.locator('a.pt-title').first().tap();
  const open = await look('task');
  console.log(`${name} ${width}×${height}: chat ${Math.round(talk.chat * 100)}%, task ${Math.round(open.task * 100)}%`);
  if (talk.chat < chat) wrong.push(`${name}: the chat has ${talk.chat.toFixed(2)} of the height, not ${chat}`);
  if (open.task < task) wrong.push(`${name}: an open task has ${open.task.toFixed(2)} of the height, not ${task}`);
  await browser.close();
}
console.log(wrong.length ? `\n${wrong.join('\n')}` : '\nall of it can be read and pressed');
process.exit(wrong.length ? 1 : 0);
