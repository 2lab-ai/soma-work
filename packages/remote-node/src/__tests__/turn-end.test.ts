/**
 * One judgment of "nothing of this turn runs any more" (#1528, review round 2), used by the executor when a turn's CLI
 * exits and by the node agent when it recovers the turns a killed agent left: the turn's processes are the CLI's
 * session members, its noted descendants that are still the same process, and every same-user process holding the
 * turn marker — read again each round; each signal goes only to a target the process list still shows as the same
 * process (RN-1's loop, review-of-legends round at 1d104d72).
 */
import { describe, expect, it } from 'vitest';
import { IncompleteScanError, type ProcessRow } from '../process-tree';
import { endTurnProcesses, type TurnLookups, turnProcesses } from '../turn-end';

const row = (pid: number, started: string, state = 'S'): ProcessRow => ({ pid, ppid: 1, state, started, command: 'x' });

interface World {
  session: number[];
  marked: number[];
  rows: ProcessRow[];
  signals: Array<[number, string]>;
  /** What each signal does to the world. */
  onSignal?: (pid: number, signal: string) => void;
}

function lookups(world: World, calls: string[] = []): TurnLookups {
  return {
    listSession: async (sid) => {
      calls.push(`session ${sid}`);
      return [...world.session];
    },
    // The process list shows every live process: the listed rows, and the session members and marked processes.
    listProcesses: async () => [
      ...world.rows,
      ...[...world.session, ...world.marked]
        .filter((pid) => !world.rows.some((r) => r.pid === pid))
        .map((pid) => row(pid, `T${pid}`)),
    ],
    findMarked: async (name, value, since) => {
      calls.push(`marked ${name}=${value} since ${since}`);
      return [...world.marked];
    },
    signal: (pids, signal) => {
      for (const pid of pids) {
        world.signals.push([pid, signal]);
        world.onSignal?.(pid, signal);
      }
    },
    sleep: async () => undefined,
  };
}

describe('the turn’s processes', () => {
  it('are the session members, the marked processes and the noted descendants still the same process', async () => {
    const world: World = {
      session: [100, 101],
      marked: [200],
      rows: [row(300, 'T3'), row(301, 'T9'), row(302, 'T2', 'Z')],
      signals: [],
    };
    const calls: string[] = [];
    const noted = new Map([
      [300, 'T3'],
      [301, 'T1'], // reused: another start time
      [302, 'T2'], // a zombie: gone
    ]);
    const { found, failures } = await turnProcesses({ sid: 100, marker: 'm1', since: 5, noted }, lookups(world, calls));
    expect(found.sort()).toEqual([100, 101, 200, 300]);
    expect(failures).toEqual([]);
    expect(calls).toEqual(['session 100', 'marked SOMA_NODE_TURN=m1 since 5']);
  });

  // Bot review of #1768 at d774c3ff: the agent was gone for a while, and nobody saw what the helper started then.
  it('… with what such a descendant has started itself: once it is ended, nothing leads to those', async () => {
    const child = (pid: number, ppid: number, state = 'S'): ProcessRow => ({ ...row(pid, `T${pid}`, state), ppid });
    const world: World = {
      session: [],
      marked: [],
      rows: [row(300, 'T3'), child(310, 300), child(311, 310), child(312, 300, 'Z'), row(301, 'T9'), child(320, 301)],
      signals: [],
    };
    const noted = new Map([
      [300, 'T3'],
      [301, 'T1'], // another program's now, and so is what that one starts
    ]);
    expect((await turnProcesses({ marker: 'm1', since: 5, noted }, lookups(world))).found.sort()).toEqual([
      300, 310, 311,
    ]);

    // The helper ends at the first signal, and its worker, which does not, goes on without it.
    world.onSignal = (pid, signal) => {
      if (signal === 'SIGKILL') world.rows = world.rows.filter((one) => one.pid !== pid);
      if (pid !== 300) return;
      world.rows = world.rows.flatMap((one) =>
        one.pid === 300 ? [] : one.pid === 310 ? [{ ...one, ppid: 1 }] : [one],
      );
    };
    expect(await endTurnProcesses({ marker: 'm1', since: 5, noted }, lookups(world), { killGraceMs: 50 })).toBe(
      'ended',
    );
    expect(world.signals).toContainEqual([310, 'SIGKILL']);
    expect(world.signals).toContainEqual([311, 'SIGKILL']);
    expect(world.rows.map((one) => one.pid)).toEqual([312, 301, 320]);
  });

  it('without a session id (the CLI’s pid is another process now) the session is not read', async () => {
    const world: World = { session: [999], marked: [200], rows: [], signals: [] };
    const calls: string[] = [];
    expect((await turnProcesses({ marker: 'm1', since: 0 }, lookups(world, calls))).found).toEqual([200]);
    expect(calls.some((call) => call.startsWith('session'))).toBe(false);
  });
});

describe('ending a turn', () => {
  it('confirms at once when nothing runs', async () => {
    const world: World = { session: [], marked: [], rows: [], signals: [] };
    expect(await endTurnProcesses({ sid: 1, marker: 'm', since: 0 }, lookups(world), { killGraceMs: 50 })).toBe('none');
    expect(world.signals).toEqual([]);
  });

  it('SIGTERM to what is found, SIGKILL after the grace to what is still there — a process that joined meanwhile gets the same', async () => {
    const world: World = { session: [10], marked: [20], rows: [], signals: [] };
    world.onSignal = (pid, signal) => {
      // 10 ignores SIGTERM and lets a new member in (which ignores it too); SIGKILL ends whatever it hits.
      if (signal === 'SIGTERM' && pid === 10) world.session = [10, 11];
      if (signal === 'SIGTERM' && pid === 20) world.marked = [];
      if (signal === 'SIGKILL') world.session = world.session.filter((p) => p !== pid);
    };
    expect(await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, lookups(world), { killGraceMs: 50 })).toBe(
      'ended',
    );
    expect(world.signals.filter(([, s]) => s === 'SIGTERM').map(([p]) => p)).toEqual([10, 20, 11]);
    expect(world.signals.filter(([, s]) => s === 'SIGKILL').map(([p]) => p)).toEqual([10, 11]);
  });

  it('signals only a target the process list still shows as the same process (pid and start time)', async () => {
    const world: World = { session: [10], marked: [], rows: [row(10, 'T-first')], signals: [] };
    world.onSignal = (pid, signal) => {
      // On SIGTERM, 10 exits and the OS gives its pid to another program at once (another start time).
      if (signal === 'SIGTERM' && pid === 10) {
        world.session = [];
        world.rows = [row(10, 'T-other')];
      }
    };
    expect(await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, lookups(world), { killGraceMs: 30 })).toBe(
      'ended',
    );
    expect(world.signals).toEqual([[10, 'SIGTERM']]);
  });

  it('not confirmed while anything of the turn is still read after SIGKILL — the confirmation reads the whole set', async () => {
    // The marked process outlives SIGKILL (stands for one that cannot be ended): the session alone looks empty.
    const world: World = { session: [10], marked: [20], rows: [], signals: [] };
    world.onSignal = (pid) => {
      if (pid === 10) world.session = [];
    };
    // Real (short) pauses: the loop ends by its deadline, not by a test timeout.
    const timed: TurnLookups = { ...lookups(world), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) };
    expect(
      await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, timed, { killGraceMs: 50, deadlineMs: 300 }),
    ).toBe('left');
    // It was still there at the deadline: SIGKILL again then.
    expect(world.signals.filter(([p, s]) => p === 20 && s === 'SIGKILL').length).toBeGreaterThanOrEqual(1);
  });

  it('a target no scan finds any more but the process list still shows as the same process is not gone: it gets SIGKILL before any confirmation', async () => {
    // 20 holds the marker, ignores SIGTERM and then hides from the marker scan — still running.
    const world: World = { session: [], marked: [20], rows: [row(20, 'T20')], signals: [] };
    world.onSignal = (pid, signal) => {
      if (signal === 'SIGTERM') world.marked = [];
      if (signal === 'SIGKILL') world.rows = world.rows.filter((r) => r.pid !== pid);
    };
    expect(await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, lookups(world), { killGraceMs: 30 })).toBe(
      'ended',
    );
    expect(world.signals).toEqual([
      [20, 'SIGTERM'],
      [20, 'SIGKILL'],
    ]);
  });

  it('no grace (0): SIGKILL at once, no SIGTERM', async () => {
    const world: World = { session: [10], marked: [20], rows: [], signals: [] };
    world.onSignal = (pid, signal) => {
      if (signal === 'SIGKILL') {
        world.session = world.session.filter((p) => p !== pid);
        world.marked = world.marked.filter((p) => p !== pid);
      }
    };
    expect(await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, lookups(world), { killGraceMs: 0 })).toBe(
      'ended',
    );
    expect(world.signals).toEqual([
      [10, 'SIGKILL'],
      [20, 'SIGKILL'],
    ]);
  });

  it('a lookup that fails makes the turn blind — never confirmed — and what the others found, and the group, still get SIGTERM, the whole grace, then SIGKILL', async () => {
    const world: World = { session: [10], marked: [], rows: [], signals: [] };
    const blindReasons: string[] = [];
    const groupSignals: string[] = [];
    const slept: number[] = [];
    const failing: TurnLookups = {
      ...lookups(world),
      findMarked: async () => {
        throw new Error('scan incomplete');
      },
      signalGroup: (signal) => groupSignals.push(signal),
      sleep: async (ms) => {
        slept.push(ms);
      },
    };
    const end = await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, failing, {
      killGraceMs: 50,
      onBlind: (reason) => blindReasons.push(reason),
    });
    expect(end).toBe('blind');
    expect(blindReasons).toEqual(['scan incomplete']);
    expect(world.signals).toEqual([
      [10, 'SIGTERM'],
      [10, 'SIGKILL'],
    ]);
    expect(groupSignals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it("a blind turn whose group signal goes out later than its targets' still sends each target one SIGKILL before the deadline", async () => {
    // The group's grace starts when its SIGTERM goes out, a moment after the targets' — here 15 ms later. In that gap
    // the target is due and the group is not; the target must not get SIGKILL again on every round of the gap.
    const world: World = { session: [10], marked: [], rows: [], signals: [] };
    const groupSignals: string[] = [];
    const end = await endTurnProcesses(
      { sid: 10, marker: 'm', since: 0 },
      {
        ...lookups(world),
        findMarked: async () => {
          throw new Error('scan incomplete');
        },
        signalGroup: (signal) => {
          groupSignals.push(signal);
          if (signal === 'SIGTERM') {
            const until = Date.now() + 15;
            while (Date.now() < until) {
              // the group signal is slow to go out
            }
          }
        },
        sleep: async () => {},
      },
      { killGraceMs: 30 },
    );
    expect(end).toBe('blind');
    expect(world.signals).toEqual([
      [10, 'SIGTERM'],
      [10, 'SIGKILL'],
    ]);
    expect(groupSignals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('an incomplete marker scan still names what it found marked: those are ended too, and the turn is not confirmed', async () => {
    const world: World = { session: [], marked: [], rows: [row(30, 'T30')], signals: [] };
    world.onSignal = (pid, signal) => {
      if (signal === 'SIGKILL') world.rows = world.rows.filter((r) => r.pid !== pid);
    };
    const incomplete: TurnLookups = {
      ...lookups(world),
      findMarked: async () => {
        throw new IncompleteScanError('an unreadable orphan', [30]);
      },
    };
    const end = await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, incomplete, { killGraceMs: 0 });
    expect(end).toBe('blind');
    expect(world.signals).toEqual([[30, 'SIGKILL']]);
  });

  it('blind with nothing found still waits the grace and is not confirmed (nothing seen is not nothing there)', async () => {
    const world: World = { session: [], marked: [], rows: [], signals: [] };
    const failing: TurnLookups = {
      ...lookups(world),
      listSession: async () => {
        throw new Error('cannot read session ids');
      },
    };
    expect(await endTurnProcesses({ sid: 10, marker: 'm', since: 0 }, failing, { killGraceMs: 0 })).toBe('blind');
  });
});
