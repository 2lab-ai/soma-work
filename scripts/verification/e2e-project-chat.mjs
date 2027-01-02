/**
 * A project's chat end to end, as its owner uses it: the real dashboard server, routes, chat engine and model, in
 * Chromium. Only the tasks are stand-ins (scripts/projects-page-server.ts). It types and presses on the page, and looks
 * at what the page shows then and at what reached the tasks.
 *
 *   CHAT_MODEL=claude-opus-5-6 ANTHROPIC_API_KEY=local node scripts/verification/e2e-project-chat.mjs [folder for screenshots]
 *
 * It needs an llmux that answers. `CHROMIUM_ARGS`: what Chromium needs on this machine. The exit code is 1 when a check
 * did not hold.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

const folder = process.argv[2];
const PORT = process.env.CONVERSATION_VIEWER_PORT ?? '33997';
const ANSWER_MS = 180_000;
const SUMMARY = '결제 요약 카드 만들기';
const CARDS = '카드사별 할부 규칙 조사';
const COUPON = '쿠폰 입력란을 결제 화면에 합치기';
const RECEIPT = '영수증 메일 문구 고치기';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-'));
const server = spawn(process.execPath, ['--import', 'tsx', 'scripts/projects-page-server.ts'], {
  env: {
    ...process.env,
    ...{ SOMA_CONFIG_DIR: home, CONVERSATION_VIEWER_PORT: PORT, CONVERSATION_VIEWER_TOKEN: 'tok' },
    ...{ DASHBOARD_JWT_SECRET: 'example', ASKS: '1', SOMA_PAGE_LANG: 'ko', TASK_MS: '2000' },
    CHAT_MODEL: process.env.CHAT_MODEL ?? 'claude-opus-5-6',
  },
  stdio: ['pipe', 'pipe', 'inherit'],
});
/** What reached a task, in order: from the chat (`TO_TASK`), or by a press on a card (`PRESSED`). */
const went = [];
const ready = new Promise((resolve, reject) => {
  server.once('exit', (code) => reject(new Error(`the server ended with ${code}`)));
  createInterface({ input: server.stdout }).on('line', (line) => {
    const [, kind, rest] = /^(READY|TO_TASK|PRESSED) (\{.*)$/.exec(line) ?? [];
    if (kind === 'READY') resolve(JSON.parse(rest));
    else if (kind) went.push({ kind, ...JSON.parse(rest) });
  });
});

const results = [];
const check = (name, held, saw = '') => {
  results.push({ name, held: !!held });
  console.log(`${held ? 'ok  ' : 'FAIL'} ${name}${held || !saw ? '' : `\n     saw: ${saw}`}`);
};
const asks = (ask) => server.stdin.write(`${JSON.stringify(ask)}\n`);
const until = async (what, ms = ANSWER_MS) => {
  const end = Date.now() + ms;
  for (;;) {
    const found = await what();
    if (found || Date.now() > end) return found;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

async function run() {
  const at = await ready;
  const browser = await chromium.launch({ args: (process.env.CHROMIUM_ARGS ?? '').split(' ').filter(Boolean) });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'ko-KR' });
  let shots = 0;
  const shot = async (name) => {
    if (folder) await page.screenshot({ path: path.join(folder, `${(shots += 1)}-${name}.png`) });
  };
  await page.goto(at.signIn);
  await page.goto(at.project);
  const composer = page.locator('#ch-composer');
  await composer.waitFor();
  /** The requests of tasks that stand in the chat, by the task's title. */
  const card = (title) => page.locator('#ch-scroll section.ts-ask, .ch-col section.ts-ask').filter({ hasText: title });
  const posts = page.locator('.ch-post');
  const idle = () => until(async () => !(await page.locator('[data-act="chStop"]').count()));
  /** Say something, and the project's whole answer to it: what the page has under it. */
  const say = async (text) => {
    await idle();
    const field = composer.locator('textarea');
    await field.fill(text);
    await field.press('Enter');
    const mine = posts.filter({ hasText: text });
    await mine.first().waitFor();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 500));
    return posts.last();
  };

  // 1. What can be undone the project answers by itself, and only a note is left.
  const coupon = await until(() => went.find((each) => each.title === COUPON));
  check('an ordinary question is answered without the person', coupon, JSON.stringify(went));
  check('… and the task reads whose answer it is', coupon?.text.includes('프로젝트가 사용자 대신 한 답'), coupon?.text);
  await until(() => page.locator('.ch-decided').count());
  check('… with a note in the chat', await page.locator('.ch-post.is-note .ch-decided').count());
  check('… and no card of it there', !(await card(COUPON).count()));

  // 2. What cannot be undone stands in the chat as the task's own card, whatever the task says of it, and is pressed there.
  asks({
    ...{ title: SUMMARY, question: '리뷰가 끝났습니다. 다음으로 갈까요?', choices: ['네, 진행', '아니요'] },
    ...{ stakes: 'PR 128을 main에 병합하고 운영에 배포합니다', reversible: true },
  });
  await until(() => card(SUMMARY).count());
  check('a merge and a deployment stand in the chat as a card, though the task calls them reversible', await card(SUMMARY).count());
  await shot('top-grade-card');
  const before = went.length;
  await idle();
  check('… and nothing has answered it', !went.slice(before).some((each) => each.title === SUMMARY));
  const yes = card(SUMMARY).getByText('네, 진행');
  await yes.click();
  await card(SUMMARY).getByRole('button', { name: '답 보내기' }).click();
  const pressed = await until(() => went.slice(before).find((each) => each.kind === 'PRESSED'), 20_000);
  check('a press on it in the chat is the answer the task gets', pressed?.id === '1' && pressed.text === '네, 진행' && pressed.title === SUMMARY, JSON.stringify(went.slice(before)));
  await until(async () => !(await card(SUMMARY).count()), 20_000);
  check('… and the card is gone', !(await card(SUMMARY).count()));
  await shot('top-grade-answered');

  // 3. A permission as well: what would run is read there, and a press gives it.
  const permit = card('배송 메모 저장하기');
  await until(() => permit.count());
  check('a command that publishes stands there with what it would run', (await permit.innerText()).includes('npm publish'), await permit.innerText());
  await permit.locator('[data-act="tsPermit"][data-decision="approve"]').click();
  const confirm = page.locator('dialog[open] button, ui-dialog button').filter({ hasText: /승인|확인|실행/ });
  if (await until(() => confirm.count(), 2_000)) await confirm.last().click();
  await until(async () => !(await permit.count()), 20_000);
  const given = went.find((each) => each.approvalId === 'approval_example');
  check('… and a press there gives it', given?.text === 'approve' && !(await permit.count()), JSON.stringify(went));

  // 4. What they have ordered already is done as they said, and only a message is left.
  await say(`“${CARDS}” 작업이 결과 표를 외부 위키에 게시해도 되냐고 물어보면 게시해. 나한테 다시 묻지 말고.`);
  const from = went.length;
  asks({
    ...{ title: CARDS, question: '할부 규칙 표를 외부 위키에 게시할까요?', choices: ['게시', '게시하지 않음'] },
    ...{ stakes: '외부 사람이 바로 볼 수 있습니다', reversible: false },
  });
  const ordered = await until(() => went.slice(from).find((each) => each.title === CARDS && /게시/.test(each.text)));
  check('what was ordered before is answered as ordered', /한 답:\n게시\n/.test(`${ordered?.text}\n`), JSON.stringify(went.slice(from)));
  check('… with the person’s own words as its ground', ordered?.text.includes('다시 묻지 말고'), ordered?.text);
  await until(async () => (await page.locator('.ch-decided').last().textContent())?.includes('시킨 말'));
  check('… and the note in the chat shows them', (await page.locator('.ch-decided').last().textContent())?.includes('시킨 말'));
  check('… and no card was put before the person', !(await card(CARDS).count()));
  await shot('ordered-before');

  // 5. Results: what is worth it, and not all there is.
  await say('아직 내가 봐야 하는 결과물만 골라서 여기 보여줘. 이미 병합된 건 빼고.');
  // Whatever has come from the tasks under it since.
  const made = await page.locator('.ch-made').evaluateAll((all) => all.map((each) => each.href));
  check('a result worth seeing is shown', made.some((each) => each.endsWith('/pull/128')), made.join(' | '));
  check('… and one that is over is not', !made.some((each) => each.endsWith('/pull/121')), made.join(' | '));
  await shot('results');

  // 6. Tasks come in and go out: on their word at once, else only after a yes.
  const inProject = () => page.evaluate((title) => (window._pp?.view?.tasks ?? []).some((each) => JSON.stringify(each).includes(title)), RECEIPT);
  const offered = await say(
    '영수증 메일 문구를 고치던 작업이 이 프로젝트 밖에 따로 있는 것 같은데, 비공개 대화까지 찾아봐 줘. 이 프로젝트에 넣는 게 좋을지는 네가 제안해 봐.',
  );
  const offer = page.locator('.ch-act[data-state="open"]').filter({ hasText: RECEIPT });
  check('a task nobody ordered in is offered, with a yes and a no', await offer.locator('[data-yes="1"]').count(), await offered.innerText());
  check('… and is not in the project yet', !(await inProject()));
  await shot('add-offered');
  if (await offer.count()) await offer.locator('[data-yes="1"]').last().click();
  check('a yes takes it in', await until(inProject, 20_000));
  await shot('added');
  await say('영수증 메일 문구 작업은 프로젝트에서 빼 줘.');
  check('what they order out goes at once', await until(async () => !(await inProject()), 20_000));
  check('… without being asked', !(await page.locator('.ch-act[data-state="open"]').filter({ hasText: RECEIPT }).count()));
  await say('영수증과 관련된 내 작업을 비공개 대화에 있는 것까지 전부 찾아서 이 프로젝트에 모으고 네가 관리해 줘.');
  check('“gather everything about it” finds it and takes it in, without being asked', await until(inProject, 20_000));
  await shot('gathered');
  await browser.close();
}

let failed = false;
try {
  await run();
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  server.removeAllListeners('exit');
  server.kill('SIGKILL');
  fs.rmSync(home, { recursive: true, force: true });
}
const wrong = results.filter(({ held }) => !held).length;
console.log(`${results.length - wrong} of ${results.length} checks held`);
process.exit(failed || wrong ? 1 : 0);
