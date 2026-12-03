/**
 * #854 — epics as Slack sessions, the wiring in `src/index.ts` and the session initializer (source
 * contract, as `shutdown-followup-contract.test.ts`: importing `index.ts` would boot the bot).
 *
 *   W1 the epic's tools act through the Slack host: children are threads, instructions are
 *      messages, the tree's limits gate them.
 *   W2 a settled chain: a child reports its end to its epic; an epic may wake.
 *   W3 an event on an epic wakes it on its own path (a dashboard task's epic on the task path,
 *      a Slack epic on the Slack path); the boot scan wakes a Slack epic too.
 *   W4 a new child placed in its epic's folder works there (the session initializer's override).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
const routeHelper = fs.readFileSync(path.join(__dirname, '..', 'dashboard-inject-route.ts'), 'utf8');

function section(from: string, to: string, text = source): string {
  const start = text.indexOf(from);
  expect(start, `missing: ${from}`).toBeGreaterThan(-1);
  const end = text.indexOf(to, start + from.length);
  expect(end, `missing after ${from}: ${to}`).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe('index.ts — epics as Slack sessions (#854)', () => {
  it('W1 — the epic host is the Slack host, gated by the tree’s limits', () => {
    const host = section('setEpicHost(\n      createSlackEpicHost({', '\n    );');
    expect(host).toMatch(/reserveEpicChild: \(epicTaskId, planNodeId\) => epicRegistry\.reserveEpicChild/);
    expect(host).toMatch(
      /onTurnAccepted: \(channel, ts, accepted\) => slackHandler\.onTurnAccepted\(channel, ts, accepted\)/,
    );
    expect(host).toMatch(/sendToThread: sendAsOwner/);
    expect(host).toMatch(/gate: epicTreeGate/);
    const send = section('const sendAsOwner = ', 'setEpicHost(');
    expect(send).toMatch(
      /injectDashboardMessage\(key, text, undefined, \[\], undefined, undefined, \{[\s\S]*verbatim: true,[\s\S]*echoLabel: opts\.label/,
    );
    // An epic's wake and its word to a child are host turns (review #872 astra): never the owner's answer.
    expect(send).toMatch(/\.\.\.\(opts\.hostTurn \? \{ hostTurn: true as const \} : \{\}\)/);
    // The injection's route context: verbatim, and a host turn when the host says so — built in one helper (#1533).
    expect(source).toMatch(/const route = injectedRouteContext\(extra, actorUserId, session\);/);
    expect(routeHelper).toMatch(/\.\.\.\(extra\.verbatim \? \{ verbatimPrompt: true as const \} : \{\}\),/);
    expect(routeHelper).toMatch(
      /\.\.\.\(extra\.verbatim && extra\.hostTurn \? \{ hostTurn: true as const \} : \{\}\),/,
    );
  });

  it('W1b (#1020) — the host finds the owner’s tasks in the registry and adopts through it, in the report timezone', () => {
    const host = section('setEpicHost(\n      createSlackEpicHost({', '\n    );');
    expect(host).toMatch(/getAllSessions: \(\) => epicRegistry\.getAllSessions\(\)/);
    expect(host).toMatch(
      /adoptEpicChild: \(epicTaskId, childTaskId, planNodeId\) =>\s*epicRegistry\.adoptEpicChild\(epicTaskId, childTaskId, planNodeId\)/,
    );
    expect(host).toMatch(/timezone: getReportTimezone\(\)/);
  });

  it('W2 — a settled chain: a child records its end on its epic; an epic may wake', () => {
    const settled = section('slackHandler.setChainSettledListener((key, outcome) => {', '\n    });');
    expect(settled).toMatch(/const end = chainEndOf\(outcome\);/);
    expect(settled).toMatch(/epicRegistry\.recordSessionChainEnd\(key, end, hold \? \{ hold: true \} : \{\}\)/);
    // 재개 대기 (2026-12-01): a child's cut turn the boot held tells its epic without waking it, and holds the epic —
    // decided by the handler from the child's own hold (`isHeldChildCutEnd`), never from the boot flag alone.
    expect(settled).toMatch(/const hold = slackHandler\.isHeldChildCutEnd\(key, end\);/);
    // An epic's chain end settles the wakes it ran (never one still being sent), then it may wake again.
    expect(settled).toMatch(/if \(session\.kind === 'epic'\) slackEpicWaker\.chainEnded\(key\);/);
    const waker = section('const slackEpicWaker = createSlackEpicWaker({', '\n    });');
    expect(waker).toMatch(/settle: \(key, keep\) => epicRegistry\.settleEpicWakes\(key, keep\)/);
  });

  it('W2b — after a host boot the reboot is settled through the boot recovery (재개 대기, 2026-12-01)', () => {
    // Behaviour: src/__tests__/boot-recovery.test.ts. Here: the wiring — read under the PID lock, handed to the load
    // and to the recovery, settled only there.
    expect(source).toMatch(/timing\('PID lock acquired'\);[\s\S]{0,400}const hostRebooted = noteHostBoot\(DATA_DIR\);/);
    // Right after the load, a reboot it holds nothing for is settled (a graceful stop before a planned reboot).
    expect(source).toMatch(
      /slackHandler\.loadSavedSessions\(\{ hostRebooted \}\);[\s\S]{0,400}settleRebootUnlessHeld\(slackHandler, \{\s*hostRebooted,\s*settleRebootRecovery: \(\) => settleHostBootRecovery\(DATA_DIR\),\s*\}\);/,
    );
    expect(source).toMatch(
      /runBootRecovery\(slackHandler, \{\s*hostRebooted,\s*settleRebootRecovery: \(\) => settleHostBootRecovery\(DATA_DIR\),\s*confirmSessionsSaved: \(\) => claudeHandler\.saveSessionsOrThrow\(\),/,
    );
    expect(source.match(/settleHostBootRecovery\(/g)).toHaveLength(2);
  });

  it('W3 — an event wakes the epic (the Slack path, the only one since #855); the boot scan wakes a Slack epic', () => {
    expect(source).toMatch(/setEpicEventListener\(\(key\) => slackEpicWaker\.wake\(key\)\)/);
    expect(source).not.toMatch(/createEpicWaker\(/);
    // The boot scan (held after an unclean exit across a host boot — `SlackHandler.wakeEpicsAtBoot`).
    expect(source).toMatch(/slackHandler\.wakeEpicsAtBoot\(\(key\) => slackEpicWaker\.wake\(key\)\);/);
    const handler = fs.readFileSync(path.join(__dirname, '..', 'slack-handler.ts'), 'utf8');
    const scan = section('  wakeEpicsAtBoot(wake: (sessionKey: string) => void): void {', '\n  }\n', handler);
    expect(scan).toMatch(/if \(session\.kind !== 'epic' \|\| session\.parentTaskId\) continue;/);
    expect(scan).toMatch(
      /if \(this\.recovery\.heldAfterUncleanExit \|\| typeof session\.resumeHeldAt === 'number'\) \{/,
    );
    expect(scan).toMatch(/\n {6}wake\(key\);/);
  });

  it('W4 — a new child placed in its epic’s folder works there, not registered for cleanup', () => {
    const init = fs.readFileSync(
      path.join(__dirname, '..', '..', 'packages', 'slack', 'src', 'pipeline', 'session-initializer.ts'),
      'utf8',
    );
    // #1535 — the main folder is made in one place (`makeMainFolder`: made for the owner, registered for cleanup); a
    // placed child takes its epic's folder before that and is not registered.
    const block = section(
      'const placedDir = event.workingDirectoryOverride',
      'this.makeMainFolder(session, user, channel, threadTs, sessionKey);',
      init,
    );
    expect(block).toMatch(/if \(placedDir\) \{\s*session\.sessionWorkingDir = placedDir;/);
    expect(block).not.toMatch(/addSourceWorkingDir/);
    const made = section('private makeMainFolder(', '\n  }\n', init);
    expect(made).toMatch(/createSessionBaseDir\(owner\)/);
    expect(made).toMatch(/addSourceWorkingDir\(channel, threadTs, sessionDir\)/);
  });
});

describe('#854 — a placed folder is checked again where it is used (review #872 grok P0)', () => {
  it('W5 — the initializer takes the override only through the host’s validator; the handler wires the owner-root check', () => {
    const init = fs.readFileSync(
      path.join(__dirname, '..', '..', 'packages', 'slack', 'src', 'pipeline', 'session-initializer.ts'),
      'utf8',
    );
    expect(init).toMatch(
      /const placedDir = event\.workingDirectoryOverride\s*\?\s*this\.deps\.placedDirOf\?\.\(user, event\.workingDirectoryOverride\)\s*:\s*undefined;/,
    );
    const handler = fs.readFileSync(path.join(__dirname, '..', 'slack-handler.ts'), 'utf8');
    expect(handler).toMatch(/placedDirOf: \(user, dir\) => \{\s*try \{\s*return taskDirectoryFor\(user, dir\);/);
  });
});

describe('#854 — every door a Slack event comes in by drops the host-only fields (review #872 R2 fable)', () => {
  it('W6 — the assistant-thread door (app.assistant → handleMessage) strips them as EventRouter does', () => {
    const handler = fs.readFileSync(path.join(__dirname, '..', 'slack-handler.ts'), 'utf8');
    const door = section('createAssistantContainer({', '}),', handler);
    expect(door).toMatch(/handleMessage: \(event, say\) => this\.handleMessage\(withoutHostOnlyFields\(event\), say\)/);
  });
});
