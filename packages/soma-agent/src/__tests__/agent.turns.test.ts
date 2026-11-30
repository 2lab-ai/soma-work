/**
 * The node agent's turns on the wire, against the stand-in main host (#1528, .prd/42 §3 as amended by the decision
 * consult of 2026-11-30, conditions C2 · C4 · C5 · C6 · C7 · C9):
 *
 * - one data connection per turn, its one-time token only in the `Authorization` header (never in a URL or a log);
 * - the data connection is opened first — the token is used at once — and the CLI fetched after, frames the main
 *   side sends meanwhile waiting for the executor;
 * - control lost: after the grace G every turn that was running ends; the reconnect `hello` lists the turns not yet
 *   confirmed ended, and `turn-ended {cleared}` follows once the CLI's whole session is gone — the main side (as RN-1
 *   does) keeps the session held until then;
 * - only a data connection lost: that turn alone ends, reported the same way; `turn-ended` waits for control when
 *   control is down;
 * - revoked: no grace;
 * - one turn whose stdout the main side does not read holds back only its own connection.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { toWireData } from '@soma/remote-node/frames';
import { isProcessAlive } from '@soma/remote-node/process-tree';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AgentHarness,
  CLI,
  createAgentHarness,
  FAST,
  SDK,
  startRegistryWithCli,
  type Turn,
  waitFor,
} from '../__fixtures__/agent-harness';
import type { MainChannel } from '../__fixtures__/fake-main';
import type { FakeRegistry } from '../__fixtures__/fake-registry';
import { CONTROL_LOSS_GRACE_MS, DEFAULT_AGENT_TIMING } from '../agent';
import { EXIT_REVOKED } from '../exit-codes';

let work: string;
let registry: FakeRegistry;
let h: AgentHarness;

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-turns-')));
  registry = await startRegistryWithCli(work);
});
afterAll(async () => {
  await registry.close();
  fs.rmSync(work, { recursive: true, force: true });
});
beforeEach(async () => {
  h = await createAgentHarness(work, registry);
});
afterEach(async () => {
  await h.close();
});

function folder(name: string): string {
  const dir = path.join(h.credentials.workRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Spawn a CLI in `mode` on `channel`; for `tree` and `stubborn`, wait for and return the pids it reports. */
async function spawnOn(
  channel: MainChannel,
  turn: Turn,
  mode: 'tree' | 'stubborn' | 'echo',
  args: string[] = [],
): Promise<{ pid: number; child: number }> {
  channel.send({
    type: 'spawn',
    cwd: folder(channel.sessionKey),
    args: [mode, ...args],
    env: {},
    cliVersion: CLI,
    turnId: channel.turnId,
  });
  if (mode === 'echo') return { pid: 0, child: 0 };
  const line = await waitFor(() => turn.stdout().split('\n')[0] || undefined, 15_000, `the ${mode} CLI to report`);
  return JSON.parse(line) as { pid: number; child: number };
}

describe('node agent turns on the wire', { timeout: 60_000 }, () => {
  it('C5: the control-loss grace G is a number — 10 s — and the default', () => {
    expect(CONTROL_LOSS_GRACE_MS).toBe(10_000);
    expect(DEFAULT_AGENT_TIMING.controlLossGraceMs).toBe(CONTROL_LOSS_GRACE_MS);
  });

  it('C2: the channel token crosses only in the Authorization header — not in the URL, not in any log or file', async () => {
    h.start();
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    channel.send({
      type: 'spawn',
      cwd: folder('c2'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin', data: toWireData(Buffer.from('ok')) });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(h.main.issuedTokens.length).toBe(1);
    const [issued] = h.main.issuedTokens;
    const opened = h.main.events.find((e) => e.type === 'channel');
    expect(opened && 'url' in opened ? opened.url : '').toBe(`/agent/channel/${channel.channelId}`);
    expect(h.logs.join('\n')).not.toContain(issued);
    const files = fs.readdirSync(h.paths.home, { recursive: true }).map(String);
    for (const file of files) {
      const full = path.join(h.paths.home, file);
      if (fs.statSync(full).isFile() && fs.statSync(full).size < 1_000_000) {
        expect(fs.readFileSync(full, 'utf8'), file).not.toContain(issued);
      }
    }
  });

  it('C4: the data connection is opened (its token used) before the CLI is fetched; frames sent meanwhile reach the CLI', async () => {
    const slow = await startRegistryWithCli(work, { tarballDelayMs: 1_500 });
    try {
      h.start({ registryUrl: slow.url });
      await h.main.waitFor('hello');
      const { channel, turn } = await h.turn();
      // The connection is up while the CLI is still on its way.
      expect(fs.existsSync(path.join(h.paths.cliCache, SDK, 'claude'))).toBe(false);
      channel.send({
        type: 'spawn',
        cwd: folder('c4'),
        args: ['echo'],
        env: {},
        cliVersion: CLI,
        turnId: channel.turnId,
      });
      channel.send({ type: 'stdin', data: toWireData(Buffer.from('sent before the CLI was here')) });
      channel.send({ type: 'stdin-end' });
      await waitFor(() => turn.exit(), 20_000, 'the turn to end');
      expect(turn.exit()).toEqual({ type: 'exit', code: 0, signal: null, cleared: true });
      expect(turn.stdout()).toBe('sent before the CLI was here');
      expect(slow.tarballRequests()).toBe(1);
    } finally {
      await slow.close();
    }
  });

  it('C6: only the data connection drops — that turn ends, turn-ended{cleared} releases its session, another turn runs on', async () => {
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-A', turnId: 'a1' });
    const { pid, child } = await spawnOn(a.channel, a.turn, 'tree');
    const b = await h.turn({ sessionKey: 'sess-B', turnId: 'b1' });
    await spawnOn(b.channel, b.turn, 'echo');

    const dropped = Date.now();
    h.main.dropChannel(a.channel.channelId);
    await h.main.waitFor('held', (e) => e.sessionKey === 'sess-A');
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-A', 15_000);
    expect(ended).toMatchObject({ turnId: 'a1', cleared: true });
    expect(ended.at).toBeGreaterThanOrEqual(dropped);
    await h.main.waitFor('released', (e) => e.sessionKey === 'sess-A');
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);

    // The other turn never noticed.
    b.channel.send({ type: 'stdin', data: toWireData(Buffer.from('b still here')) });
    b.channel.send({ type: 'stdin-end' });
    await waitFor(() => b.turn.exit(), 15_000, 'turn B to end');
    expect(b.turn.stdout()).toBe('b still here');
    // And the released session takes a new turn.
    const again = await h.turn({ sessionKey: 'sess-A', turnId: 'a2' });
    expect(again.channel.turnId).toBe('a2');
  });

  it('C5 · C6: control drops mid-turn — the reconnect hello lists the turn, the grace ends it, turn-ended releases the session', async () => {
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-C', turnId: 'c1' });
    const { pid, child } = await spawnOn(a.channel, a.turn, 'tree');
    const firstHello = h.main.events.filter((e) => e.type === 'hello').length;

    const dropped = Date.now();
    h.main.dropControl(h.credentials.nodeId);
    const hello = await h.main.waitFor('hello', (e) => e.at > dropped, 10_000);
    expect(h.main.events.filter((e) => e.type === 'hello').length).toBe(firstHello + 1);
    expect(hello.frame.liveTurns).toEqual([{ sessionKey: 'sess-C', turnId: 'c1' }]);
    // Before the grace: the turn still runs, and the main side starts nothing else in that session.
    expect(isProcessAlive(pid)).toBe(true);
    await expect(
      h.main.openChannel(h.credentials.nodeId, { sdkVersion: SDK, cliVersion: CLI, sessionKey: 'sess-C' }),
    ).rejects.toThrow(/held|busy/);

    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-C', 15_000);
    expect(ended).toMatchObject({ turnId: 'c1', cleared: true });
    expect(ended.at - dropped).toBeGreaterThanOrEqual(FAST.controlLossGraceMs as number);
    await h.main.waitFor('released', (e) => e.sessionKey === 'sess-C');
    expect(isProcessAlive(pid)).toBe(false);
    expect(isProcessAlive(child)).toBe(false);
    const again = await h.turn({ sessionKey: 'sess-C', turnId: 'c2' });
    expect(again.channel.turnId).toBe('c2');
  });

  it('C6: a turn-ended that happens while control is down is sent after the next successful auth', async () => {
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-D', turnId: 'd1' });
    const { pid } = await spawnOn(a.channel, a.turn, 'tree');
    h.main.refuseAuth(true);
    h.main.dropControl(h.credentials.nodeId);
    h.main.dropChannel(a.channel.channelId);
    await waitFor(() => !isProcessAlive(pid), 10_000, 'the turn to end');
    await new Promise((r) => setTimeout(r, 500));
    expect(h.main.count('turn-ended')).toBe(0);

    const accepted = Date.now();
    h.main.refuseAuth(false);
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-D', 15_000);
    expect(ended).toMatchObject({ turnId: 'd1', cleared: true });
    const auth = h.main.events.find((e) => e.type === 'auth' && e.verdict === 'ok' && e.at >= accepted);
    expect(auth && ended.at >= auth.at).toBe(true);
  });

  it('an exit the main side never read — its data socket destroyed before the close completed — is reported over control', async () => {
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-unread', turnId: 'u1' });
    // The main side stops reading; the CLI writes less than the node's hold bound and exits: its exit is queued on
    // the data connection behind the output, and the close that follows cannot complete.
    h.main.pauseChannel(a.channel.channelId);
    a.channel.send({
      type: 'spawn',
      cwd: folder('unread'),
      args: ['flood', '4'],
      env: {},
      cliVersion: CLI,
      turnId: a.channel.turnId,
    });
    await waitFor(
      () => h.logs.some((line) => line.includes(a.channel.channelId) && /CLI pid \d+ exited/.test(line)),
      20_000,
      'the CLI to exit',
    );
    expect(a.turn.exit()).toBeUndefined();
    h.main.dropChannel(a.channel.channelId);
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-unread', 10_000);
    expect(ended).toMatchObject({ turnId: 'u1', cleared: true });
    await waitFor(() => a.turn.closed(), 5_000, 'the data connection to be gone');
    // Whichever came first — the result over control or the dropped connection — the session is free.
    expect(h.main.isHeld('sess-unread')).toBe(false);
  });

  it('every final result goes over control too — a turn whose exit arrived is reported once more, and the main side ignores the repeat', async () => {
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-clean', turnId: 'k0' });
    await spawnOn(a.channel, a.turn, 'echo');
    a.channel.send({ type: 'stdin', data: toWireData(Buffer.from('clean')) });
    a.channel.send({ type: 'stdin-end' });
    await waitFor(() => a.turn.exit() && a.turn.closed(), 15_000, 'the turn to end');
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-clean', 10_000);
    expect(ended).toMatchObject({ turnId: 'k0', cleared: true });
    expect(h.main.isHeld('sess-clean')).toBe(false);
    // Acknowledged: no report is left on disk.
    await waitFor(() => !fs.readdirSync(h.paths.run).some((n) => n.startsWith('ended-')), 5_000, 'the report to go');
  });

  it('the main side began a clean close just as the node queued the exit (its channel took no more frames): turn-ended still releases the session', async () => {
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-raced', turnId: 'q1' });
    await spawnOn(a.channel, a.turn, 'echo');
    a.channel.send({ type: 'stdin', data: toWireData(Buffer.from('raced')) });
    a.channel.send({ type: 'stdin-end' });
    h.main.ignoreThenClose(a.channel.channelId, 1_500);
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-raced' && e.cleared, 15_000);
    expect(ended.turnId).toBe('q1');
    await waitFor(() => a.turn.closed(), 10_000, 'the clean close to complete');
    // The main side never took the exit on the data connection; the result over control is what frees the session.
    expect(h.main.isHeld('sess-raced')).toBe(false);
    const other = await h.turn({ sessionKey: 'sess-raced', turnId: 'q2' });
    expect(other.channel.turnId).toBe('q2');
  });

  it('a turn-end result outlives the agent: control down, the CLI cleanup finishes, the agent restarts before it could re-auth — after auth the main side gets turn-ended and releases the session', async () => {
    // What is tested is the result's life on disk, not RN-1's marker scan (which a busy machine can leave incomplete,
    // and then the cleanup rightly never confirms): the scan here finds nothing.
    const processes = { findMarked: async () => [] };
    const first = h.start({ processes });
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-restart', turnId: 'r1' });
    const { pid, child } = await spawnOn(a.channel, a.turn, 'tree');
    h.main.refuseAuth(true);
    h.main.dropControl(h.credentials.nodeId);
    h.main.dropChannel(a.channel.channelId);
    await waitFor(() => !isProcessAlive(pid) && !isProcessAlive(child), 15_000, 'the CLI tree to end');
    await waitFor(
      () => !fs.readdirSync(h.paths.run).some((n) => /^turn-[0-9a-f]{32}\.json$/.test(n)),
      15_000,
      'the CLI cleanup to finish (its record gone)',
    );
    await first.stop();
    expect(h.main.count('turn-ended')).toBe(0);

    h.main.refuseAuth(false);
    const accepted = Date.now();
    h.start({ processes });
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-restart', 15_000);
    expect(ended).toMatchObject({ turnId: 'r1', cleared: true });
    const auth = h.main.events.find((e) => e.type === 'auth' && e.verdict === 'ok' && e.at >= accepted);
    expect(auth && ended.at >= auth.at).toBe(true);
    await h.main.waitFor('released', (e) => e.sessionKey === 'sess-restart', 5_000);
    // Acknowledged: no report is left on disk.
    await waitFor(() => !fs.readdirSync(h.paths.run).some((n) => n.startsWith('ended-')), 5_000, 'the report to go');
  });

  it('turn-ended stays queued until the main side acknowledges it: control lost before the ack, it is sent again', async () => {
    h.main.ackTurnEnded(false);
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-ack', turnId: 'k1' });
    await spawnOn(a.channel, a.turn, 'tree');
    h.main.dropChannel(a.channel.channelId);
    await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-ack', 15_000);
    const sent = () => h.main.events.filter((e) => e.type === 'turn-ended' && e.sessionKey === 'sess-ack').length;
    expect(sent()).toBe(1);

    // The ack never came; the main side answers from now on.
    h.main.ackTurnEnded(true);
    const dropped = Date.now();
    h.main.dropControl(h.credentials.nodeId);
    const again = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-ack' && e.at > dropped, 15_000);
    expect(again).toMatchObject({ turnId: 'k1', cleared: true });
    expect(sent()).toBe(2);

    // Acknowledged: the next reconnect does not send it again.
    const droppedAgain = Date.now();
    h.main.dropControl(h.credentials.nodeId);
    await h.main.waitFor('hello', (e) => e.at > droppedAgain, 15_000);
    await new Promise((r) => setTimeout(r, 700));
    expect(sent()).toBe(2);
  });

  it('C7: revoked ends every CLI at once — no grace, even one that ignores SIGTERM', async () => {
    // A grace of 10 s that revoke must not wait for: the CLI (which ignores SIGTERM) and its child die well before.
    const agent = h.start({ timing: { ...FAST, killGraceMs: 10_000, controlLossGraceMs: 10_000 } });
    await h.main.waitFor('hello');
    const a = await h.turn();
    const { pid, child } = await spawnOn(a.channel, a.turn, 'stubborn');
    const revoked = Date.now();
    h.main.revoke(h.credentials.nodeId);
    await waitFor(() => !isProcessAlive(pid) && !isProcessAlive(child), 5_000, 'the CLI tree to die without a grace');
    expect(Date.now() - revoked).toBeLessThan(5_000);
    expect(await agent.done).toBe(EXIT_REVOKED);
  });

  it('C9: one turn whose stdout the main side does not read holds back only its own connection', async () => {
    h.start();
    await h.main.waitFor('hello');
    const a = await h.turn({ sessionKey: 'sess-flood' });
    h.main.pauseChannel(a.channel.channelId);
    const megabytes = 24;
    a.channel.send({
      type: 'spawn',
      cwd: folder('flood'),
      args: ['flood', String(megabytes)],
      env: {},
      cliVersion: CLI,
      turnId: a.channel.turnId,
    });
    // Let turn A's connection fill up (the node holds the CLI's stdout once its send backlog passes the bound).
    await new Promise((r) => setTimeout(r, 2_000));
    expect(a.turn.exit()).toBeUndefined();

    // Control stays responsive …
    const rtt = await h.main.pingNode(h.credentials.nodeId);
    expect(rtt).toBeLessThan(1_000);
    // … and another turn runs at its own pace.
    const startedB = Date.now();
    const b = await h.turn({ sessionKey: 'sess-other' });
    b.channel.send({
      type: 'spawn',
      cwd: folder('other'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: b.channel.turnId,
    });
    b.channel.send({ type: 'stdin', data: toWireData(Buffer.from('unblocked')) });
    b.channel.send({ type: 'stdin-end' });
    await waitFor(() => b.turn.exit(), 10_000, 'turn B to end');
    expect(b.turn.stdout()).toBe('unblocked');
    expect(Date.now() - startedB).toBeLessThan(5_000);

    // Turn A was only held: reading again, every byte arrives and it ends normally.
    h.main.resumeChannel(a.channel.channelId);
    await waitFor(() => a.turn.exit(), 30_000, 'turn A to end');
    expect(a.turn.stdoutBytes()).toBe(megabytes * 1024 * 1024);
    expect(a.turn.exit()).toMatchObject({ code: 0, cleared: true });
    console.log(
      `[rn2a-receipt] C9: control ping ${rtt.toFixed(1)} ms and turn B ${Date.now() - startedB} ms while turn A (${megabytes} MiB) was unread`,
    );
  });
});
