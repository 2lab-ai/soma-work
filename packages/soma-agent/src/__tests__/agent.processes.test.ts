/**
 * The node agent's hold on the CLI processes it starts (#1528, review round 1):
 *
 * - every CLI is recorded (pid + start time) before the binary runs, and a CLI the agent cannot record never runs;
 * - a record goes only once the CLI's whole session is confirmed gone — a cleanup the executor could not see
 *   (`cleanup-blind`, an `exit` with `cleared: false`) keeps it for a later sweep;
 * - a process list that fails does not stop the agent: at startup it logs, connects, and keeps the records for the
 *   next try; when the node is revoked it still deletes the credentials and exits with the revoked code;
 * - a CLI's turn the agent confirms ended at startup is reported to the main side (`turn-ended`) after auth;
 * - the first turn into a session folder that does not exist yet runs: the executor makes it inside the work root.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { toWireData } from '@soma/remote-node/frames';
import { isProcessAlive, ProcessListError, sessionMembers } from '@soma/remote-node/process-tree';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type AgentHarness,
  CLI,
  createAgentHarness,
  startRegistryWithCli,
  waitFor,
} from '../__fixtures__/agent-harness';
import type { FakeRegistry } from '../__fixtures__/fake-registry';
import { createCliProcessLedger, processStartTime } from '../cli-processes';
import { readCredentials } from '../credentials';
import { EXIT_REVOKED } from '../exit-codes';

let work: string;
let registry: FakeRegistry;
let h: AgentHarness;
const strays: number[] = [];

beforeAll(async () => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soma-agent-procs-')));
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
  if (fs.existsSync(h.paths.run)) fs.chmodSync(h.paths.run, 0o700);
  await h.close();
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
});

const failingList = () => Promise.reject(new ProcessListError('ps: injected failure'));

describe('node agent and its CLI processes', { timeout: 60_000 }, () => {
  it('runs the first turn into a session folder that does not exist yet, made inside the work root', async () => {
    h.start();
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    const cwd = path.join(h.credentials.workRoot, 'sessions', 'first-turn');
    expect(fs.existsSync(cwd)).toBe(false);
    channel.send({ type: 'spawn', cwd, args: ['echo'], env: {}, cliVersion: CLI, turnId: channel.turnId });
    channel.send({ type: 'stdin', data: toWireData(Buffer.from('first')) });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toEqual({ type: 'exit', code: 0, signal: null, cleared: true });
    expect(turn.stdout()).toBe('first');
    expect(fs.statSync(cwd).mode & 0o777).toBe(0o700);
    expect(h.logs.join('\n')).toMatch(/made the working folder/);
  });

  it('records each CLI before its binary runs (the binary finds its record already there)', async () => {
    // Recording is slow here (the start time takes 400 ms to read): without the launch gate the binary would start
    // first and find no record.
    h.start({
      processes: {
        startTime: (pid) => {
          const until = Date.now() + 400;
          while (Date.now() < until) {
            // Busy: a slow `ps`.
          }
          return processStartTime(pid);
        },
      },
    });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    const marker = path.join(h.root, 'marker');
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'mark'),
      args: ['mark', marker, h.paths.run],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(fs.readFileSync(marker, 'utf8')).toBe('recorded');
    // The turn ended with its session confirmed gone, so its record went too.
    expect(createCliProcessLedger(h.paths.run).list()).toEqual([]);
  });

  it('never starts a CLI it cannot record — the spawn fails and the binary does not run', async () => {
    h.start();
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn();
    fs.chmodSync(h.paths.run, 0o500);
    const marker = path.join(h.root, 'never');
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'never'),
      args: ['mark', marker, h.paths.run],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    const errors = turn.frames.filter((f) => f.type === 'error').map((f) => (f.type === 'error' ? f.message : ''));
    expect(errors.join('\n')).toMatch(/could not record/);
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('keeps the record of a CLI whose cleanup the executor could not confirm (cleanup-blind)', async () => {
    h.start({ processes: { listSession: failingList } });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-blind', turnId: 'blind-1' });
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'blind'),
      args: ['echo'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    channel.send({ type: 'stdin-end' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toMatchObject({ cleared: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(createCliProcessLedger(h.paths.run).list()).toMatchObject([{ sessionKey: 'sess-blind', turnId: 'blind-1' }]);
    expect(h.logs.join('\n')).toMatch(/cleanup-blind|could not confirm/);
    // Not confirmed: the main side keeps the session held, and a reconnect hello still lists the turn.
    expect(h.main.isHeld('sess-blind')).toBe(true);
    const dropped = Date.now();
    h.main.dropControl(h.credentials.nodeId);
    const hello = await h.main.waitFor('hello', (e) => e.at > dropped, 10_000);
    expect(hello.frame.liveTurns).toEqual([{ sessionKey: 'sess-blind', turnId: 'blind-1' }]);
  });

  it('keeps the record when the executor went blind during the turn, even if its final check came out clear', async () => {
    // The session listing fails once (while a kill is under way) and works after: the exit says cleared, but part
    // of the cleanup was not seen — the record stays.
    let failures = 1;
    h.start({
      processes: {
        listSession: async (sid) => {
          if (failures-- > 0) throw new ProcessListError('injected once');
          return sessionMembers(sid);
        },
      },
    });
    await h.main.waitFor('hello');
    const { channel, turn } = await h.turn({ sessionKey: 'sess-half', turnId: 'half-1' });
    channel.send({
      type: 'spawn',
      cwd: path.join(h.credentials.workRoot, 'half'),
      args: ['tree'],
      env: {},
      cliVersion: CLI,
      turnId: channel.turnId,
    });
    await waitFor(() => turn.stdout().includes('\n'), 15_000, 'the CLI to start');
    channel.send({ type: 'kill', signal: 'SIGKILL' });
    await waitFor(() => turn.exit(), 15_000, 'the turn to end');
    expect(turn.exit()).toMatchObject({ cleared: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(createCliProcessLedger(h.paths.run).list()).toMatchObject([{ sessionKey: 'sess-half' }]);
  });

  it('a process list that fails at startup: logged, connects anyway, the record kept for the next start', async () => {
    const leftover = spawn('sleep', ['83'], { detached: true, stdio: 'ignore' });
    const pid = leftover.pid as number;
    strays.push(pid);
    createCliProcessLedger(h.paths.run).record({
      pid,
      startedAt: processStartTime(pid) as string,
      sessionKey: 'old',
      turnId: 'old-1',
      channelId: 'old',
    });
    h.start({ processes: { table: failingList, listSession: failingList } });
    await h.main.waitFor('hello');
    expect(h.logs.join('\n')).toMatch(/cannot list processes/);
    expect(
      createCliProcessLedger(h.paths.run)
        .list()
        .map((r) => r.pid),
    ).toEqual([pid]);
    expect(isProcessAlive(pid)).toBe(true);
  });

  it('revoked while the process list fails: the credentials are still deleted and the exit code is still revoked', async () => {
    const agent = h.start({ processes: { table: failingList, listSession: failingList } });
    await h.main.waitFor('hello');
    h.main.revoke(h.credentials.nodeId);
    expect(await agent.done).toBe(EXIT_REVOKED);
    expect(readCredentials(h.paths)).toBeUndefined();
  });

  it('reports to the main side, after auth, a turn whose CLI session it confirmed gone at startup', async () => {
    // A record left by an earlier agent whose CLI is long gone (no process holds that pid as a session id).
    createCliProcessLedger(h.paths.run).record({
      pid: 2 ** 22 + 4321,
      startedAt: 'Mon Nov 30 10:00:00 2026',
      sessionKey: 'sess-left',
      turnId: 'left-1',
      channelId: 'ch_left',
    });
    h.start();
    const ended = await h.main.waitFor('turn-ended', (e) => e.sessionKey === 'sess-left', 15_000);
    expect(ended).toMatchObject({ turnId: 'left-1', cleared: true });
    const auth = h.main.events.find((e) => e.type === 'auth' && e.verdict === 'ok');
    expect(auth && ended.at >= auth.at).toBe(true);
    expect(createCliProcessLedger(h.paths.run).list()).toEqual([]);
  });

  it('the launch gate execs the CLI only once its record exists', async () => {
    h.start();
    await h.main.waitFor('hello');
    const gate = path.join(h.paths.run, 'launch-gate.sh');
    expect(fs.statSync(gate).mode & 0o777).toBe(0o700);
    const ran = path.join(h.root, 'gate-ran');
    const cli = path.join(h.root, 'gate-cli.sh');
    fs.writeFileSync(cli, `#!/bin/sh\necho "$@" > "${ran}"\n`, { mode: 0o755 });
    const child = spawn(gate, ['a', 'b'], {
      env: { PATH: process.env.PATH, SOMA_AGENT_RUN_DIR: h.paths.run, SOMA_AGENT_CLI: cli },
      stdio: 'ignore',
    });
    strays.push(child.pid as number);
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(ran)).toBe(false);
    fs.writeFileSync(path.join(h.paths.run, `cli-${child.pid}.json`), '{}');
    await waitFor(() => fs.existsSync(ran), 5_000, 'the gate to exec the CLI');
    expect(fs.readFileSync(ran, 'utf8')).toBe('a b\n');
    fs.rmSync(path.join(h.paths.run, `cli-${child.pid}.json`));
  });
});
