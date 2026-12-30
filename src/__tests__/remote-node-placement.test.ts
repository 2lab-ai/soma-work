/**
 * #1535 (RN-3, .prd/42 §7 · §8, R17 · D5 · D4) — the user's own placements: where a card's first turn runs, decided
 * once before it (`planTurn`, at the ingress gate) and applied to the new session (`placeNewCard`, the session
 * initializer's step before the first turn).
 *
 * - V3.2: a person whose default run location is their own node starts a new card there from its first turn — outside
 *   the task-queue limit (D5);
 * - V3.4: the node offline before the first turn → the card runs on the main host, the thread is told, the main limit
 *   applies; a card already pinned to its node (its first node turn ran) stays there, offline or not — never on the
 *   main host instead;
 * - only one's own card, only one's own node (D4's cost, R16): nobody — an admin neither — places someone else's card,
 *   or anyone's card on someone else's personal node;
 * - with either switch off nothing of this exists (`userNodeDirectory()` is undefined).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNodePlacement } from '../agent-runtime/node-placement';
import {
  createNodeRunPlanner,
  fallBackToMain,
  hasRunOnNode,
  isPinnedPlacement,
  nodeFolderName,
  nodeSpeaksFirst,
  noteNodesCanConnect,
  ownNodePlacement,
  pinNodePlacement,
  runWaitingCardOnNode,
  setDefaultRunLocation,
  setNodeRunLine,
  setNodeSandbox,
  setUserNodeDirectory,
  type UserNode,
  type UserNodeDirectory,
  userNodeDirectory,
} from '../remote-node-placement';
import { parseRemoteNodesConfig, setRemoteNodesConfig } from '../remote-nodes-config';
import type { NodePlacement } from '../types';
import { UserTaskQueue } from '../user-task-queue/user-task-queue';

const OWNER = 'U0OWNER1535';
const OTHER = 'U0OTHER1535';
const ADMIN = 'U0ADMIN1535';

const MINE: UserNode = { id: 'node_mine', owner: OWNER, name: 'owner-mac', workRoot: '/Users/owner/soma-work' };
const SECOND: UserNode = { id: 'node_two', owner: OWNER, name: 'owner-mini', workRoot: '/Users/owner/soma-work' };
const THEIRS: UserNode = { id: 'node_theirs', owner: OTHER, name: 'other-mac', workRoot: '/Users/other/soma-work' };
const GONE: UserNode = { ...MINE, id: 'node_gone', revokedAt: '2026-11-30T00:00:00.000Z' };

function directory(online: Set<string> = new Set([MINE.id, SECOND.id, THEIRS.id])): UserNodeDirectory & {
  sandbox: Map<string, boolean>;
} {
  const nodes = [MINE, SECOND, THEIRS, GONE];
  const sandbox = new Map<string, boolean>();
  return {
    sandbox,
    get: (id) => {
      const n = nodes.find((x) => x.id === id);
      return n && sandbox.get(id) ? { ...n, sandboxOff: true } : n;
    },
    ownedBy: (user) => nodes.filter((n) => n.owner === user && n.revokedAt === undefined),
    isOnline: (id) => online.has(id),
    setSandbox: (id, user, off) => {
      const n = nodes.find((x) => x.id === id);
      if (!n || n.revokedAt !== undefined) throw new Error('no such node');
      if (n.owner !== user) throw new Error("only the node's owner changes its sandbox");
      sandbox.set(id, off);
      return off ? { ...n, sandboxOff: true } : n;
    },
  };
}

function bothOn(): void {
  setRemoteNodesConfig(
    parseRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' }),
  );
}

afterEach(() => {
  setRemoteNodesConfig({ registration: false });
  setUserNodeDirectory(undefined);
});

function plannerOf(dir: UserNodeDirectory, defaults: Record<string, string> = {}) {
  const notices: Array<{ channel: string; threadTs: string; text: string }> = [];
  const save = vi.fn();
  const planner = createNodeRunPlanner({
    directory: () => dir,
    defaults: {
      get: (user) => defaults[user],
      set: (user, nodeId) => {
        if (nodeId) defaults[user] = nodeId;
        else delete defaults[user];
      },
    },
    notify: (channel, threadTs, text) => notices.push({ channel, threadTs, text }),
    save,
  });
  return { planner, notices, save };
}

const event = (over: Record<string, unknown> = {}) => ({
  user: OWNER,
  channel: 'C1535',
  ts: '10.01',
  thread_ts: '10.0',
  text: 'build it',
  ...over,
});

describe('the switches (fixed design 1)', () => {
  it('the user surfaces exist only with registration and dispatch both on', () => {
    setUserNodeDirectory(directory());
    expect(userNodeDirectory()).toBeUndefined();
    setRemoteNodesConfig(parseRemoteNodesConfig({ registration: true, publicUrl: 'https://soma.example.com' }));
    expect(userNodeDirectory()).toBeUndefined();
    setRemoteNodesConfig(parseRemoteNodesConfig({ dispatch: true }));
    expect(userNodeDirectory()).toBeUndefined();
    bothOn();
    expect(userNodeDirectory()).toBeDefined();
  });
});

describe('own card, own node only (V3.5 · R16)', () => {
  it('places one’s own card on one’s own node, in the card’s folder under its work root', () => {
    const result = ownNodePlacement(directory(), {
      userId: OWNER,
      cardOwner: OWNER,
      sessionKey: 'C1535:10.0',
      nodeId: MINE.id,
    });
    expect(result).toEqual({
      ok: true,
      node: MINE,
      placement: {
        nodeId: MINE.id,
        workDir: `/Users/owner/soma-work/${nodeFolderName('C1535:10.0')}`,
        placedBy: OWNER,
      },
    });
  });

  it('refuses someone else’s card, someone else’s node and a deleted node — for an admin as well', () => {
    const dir = directory();
    const of = (userId: string, cardOwner: string, nodeId: string) =>
      ownNodePlacement(dir, { userId, cardOwner, sessionKey: 'C1535:10.0', nodeId });
    expect(of(OWNER, OTHER, MINE.id)).toMatchObject({ ok: false });
    expect(of(OWNER, OWNER, THEIRS.id)).toMatchObject({ ok: false });
    expect(of(OWNER, OWNER, GONE.id)).toMatchObject({ ok: false });
    expect(of(OWNER, OWNER, 'node_nowhere')).toMatchObject({ ok: false });
    // An admin: not someone else's card onto someone else's personal node, nor their own card onto it.
    expect(of(ADMIN, OTHER, THEIRS.id)).toMatchObject({ ok: false });
    expect(of(ADMIN, ADMIN, THEIRS.id)).toMatchObject({ ok: false });
    expect(of(ADMIN, OTHER, MINE.id)).toMatchObject({ ok: false });
  });
});

describe('pinned (R17)', () => {
  it('the first node turn pins the placement, once', () => {
    const session: { nodePlacement?: NodePlacement } = {
      nodePlacement: { nodeId: MINE.id, workDir: '/Users/owner/soma-work/x', placedBy: OWNER },
    };
    expect(isPinnedPlacement(session.nodePlacement)).toBe(false);
    expect(pinNodePlacement(session, 5)).toBe(true);
    expect(session.nodePlacement).toMatchObject({ pinnedAt: 5 });
    expect(isPinnedPlacement(session.nodePlacement)).toBe(true);
    expect(pinNodePlacement(session, 9)).toBe(false);
    expect(session.nodePlacement?.pinnedAt).toBe(5);
    const local: { nodePlacement?: NodePlacement } = {};
    expect(pinNodePlacement(local, 5)).toBe(false);
    expect(local.nodePlacement).toBeUndefined();
  });

  it('the pin survives the placement check (a restore keeps it); a damaged one does not start', () => {
    expect(assertNodePlacement({ nodeId: 'node_a', workDir: '/w/x', placedBy: OWNER, pinnedAt: 5 })).toEqual({
      nodeId: 'node_a',
      workDir: '/w/x',
      placedBy: OWNER,
      pinnedAt: 5,
    });
    expect(() => assertNodePlacement({ nodeId: 'node_a', workDir: '/w/x', pinnedAt: 'yes' })).toThrow();
  });
});

describe('V3.2 — the default run location: a new card runs on the node from its first turn', () => {
  it('a new card of a person whose default is their online node: planned there, outside the limit', () => {
    const { planner, notices } = plannerOf(directory(), { [OWNER]: MINE.id });
    const plan = planner.plan({
      sessionKey: 'C1535:10.0',
      userId: OWNER,
      session: undefined,
      event: event(),
      admitted: false,
    });
    expect(plan.offLimit).toBe(true);
    expect(plan.event.routeContext).toMatchObject({ nodeRun: MINE.id });
    expect(notices).toEqual([]);
  });

  it('the initializer’s step places the new card on that node before its first turn', () => {
    const { planner } = plannerOf(directory());
    const session: { ownerId: string; nodePlacement?: NodePlacement } = { ownerId: OWNER };
    expect(planner.placeNewCard(session, 'C1535:10.0', MINE.id)).toBe(true);
    expect(session.nodePlacement).toEqual({
      nodeId: MINE.id,
      workDir: `/Users/owner/soma-work/${nodeFolderName('C1535:10.0')}`,
      placedBy: OWNER,
    });
    // Someone else's node (a forged or stale plan): not placed — the card stays on the main host.
    const other: { ownerId: string; nodePlacement?: NodePlacement } = { ownerId: OWNER };
    expect(planner.placeNewCard(other, 'C1535:11.0', THEIRS.id)).toBe(false);
    expect(other.nodePlacement).toBeUndefined();
  });

  it('the node a claimed card names is checked again at the gate: someone else’s or offline → main, told', () => {
    const base = { sessionKey: 'C1535:10.0', userId: OWNER, session: undefined, admitted: true };
    const theirs = plannerOf(directory());
    const planTheirs = theirs.planner.plan({ ...base, event: event({ routeContext: { nodeRun: THEIRS.id } }) });
    expect(planTheirs.offLimit).toBe(false);
    // Its admission was node-only (it took no main slot): it goes through the main admission again, not as admitted.
    expect(planTheirs.claimLost).toBe(true);
    expect(planTheirs.event.routeContext?.nodeRun).toBeUndefined();
    expect(theirs.notices).toHaveLength(1);
    const offline = plannerOf(directory(new Set()));
    const planOffline = offline.planner.plan({ ...base, event: event({ routeContext: { nodeRun: MINE.id } }) });
    expect(planOffline.offLimit).toBe(false);
    expect(planOffline.claimLost).toBe(true);
    expect(planOffline.event.routeContext?.nodeRun).toBeUndefined();
    expect(offline.notices[0].text).toContain('오프라인');
    // Mine and online: it goes, outside the limit, the replay's own words kept.
    const ok = plannerOf(directory()).planner.plan({ ...base, event: event({ routeContext: { nodeRun: MINE.id } }) });
    expect(ok).toMatchObject({ offLimit: true, event: { routeContext: { nodeRun: MINE.id } } });
    expect(ok.claimLost).toBeFalsy();
  });

  it('bot review of #1571 (P1): a claimed card that may not run on a node (an epic child, a placed folder, an incident) loses its claim', () => {
    const { planner } = plannerOf(directory());
    const base = { sessionKey: 'C1535:10.0', userId: OWNER, session: undefined, admitted: true };
    for (const extra of [
      { epicChild: { taskId: 't' } },
      { workingDirectoryOverride: '/tmp/x' },
      { routeContext: { nodeRun: MINE.id, incidentRequest: { id: 1 } } },
    ]) {
      const ev = event({ routeContext: { nodeRun: MINE.id }, ...extra });
      const plan = planner.plan({ ...base, event: ev });
      expect(plan.offLimit).toBe(false);
      expect(plan.claimLost).toBe(true);
      expect(plan.event.routeContext?.nodeRun).toBeUndefined();
    }
  });

  it('bot review of #1571 (P1): such a waiting card cannot be claimed for a node at all', () => {
    const queue = new UserTaskQueue({
      store: { load: () => undefined, save: () => undefined },
      limitFor: () => 1,
      runningTasks: () => [{ sessionKey: 'C1535:1.0', channel: 'C1535', threadTs: '1.0', title: 'running' }],
      start: () => undefined,
      interrupt: () => 'stopped',
      newId: () => 'e1',
    });
    queue.gate({
      userId: OWNER,
      sessionKey: 'C1535:10.0',
      channel: 'C1535',
      threadTs: '10.0',
      text: 'child',
      message: event({ workingDirectoryOverride: '/tmp/x' }),
      continuation: 'none',
      admitted: false,
    });
    expect(
      runWaitingCardOnNode({ directory: directory(), queue, entryId: 'e1', by: OWNER, cardStarted: () => false }),
    ).toMatchObject({ ok: false, status: 409 });
  });

  it('no default, an existing main card, an epic child, an incident, a queued replay: no plan (golden)', () => {
    const { planner } = plannerOf(directory(), { [OWNER]: MINE.id });
    const base = { sessionKey: 'C1535:10.0', userId: OWNER, admitted: false };
    const none = plannerOf(directory()).planner.plan({ ...base, session: undefined, event: event() });
    expect(none).toMatchObject({ offLimit: false });
    expect(none.event.routeContext).toBeUndefined();
    for (const plan of [
      planner.plan({ ...base, session: { ownerId: OWNER }, event: event() }),
      planner.plan({ ...base, session: undefined, event: event({ epicChild: { taskId: 't' } }) }),
      planner.plan({ ...base, session: undefined, event: event({ workingDirectoryOverride: '/tmp/x' }) }),
      planner.plan({ ...base, session: undefined, event: event({ routeContext: { incidentRequest: { id: 1 } } }) }),
      planner.plan({ ...base, session: undefined, event: event(), admitted: true }),
    ]) {
      expect(plan.offLimit).toBe(false);
      expect((plan.event.routeContext as { nodeRun?: string } | undefined)?.nodeRun).toBeUndefined();
    }
  });
});

describe('V3.4 — offline before the first turn: main + notice + main limit; a pinned card never reruns on main', () => {
  it('a new card whose default node is offline runs on main, and the thread is told', () => {
    const { planner, notices } = plannerOf(directory(new Set()), { [OWNER]: MINE.id });
    const plan = planner.plan({
      sessionKey: 'C1535:10.0',
      userId: OWNER,
      session: undefined,
      event: event(),
      admitted: false,
    });
    expect(plan.offLimit).toBe(false);
    expect((plan.event.routeContext as { nodeRun?: string } | undefined)?.nodeRun).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ channel: 'C1535', threadTs: '10.0' });
    expect(notices[0].text).toContain('오프라인');
    expect(notices[0].text).toContain('메인');
  });

  it('a placed card whose node is offline before its first node turn goes back to main', () => {
    const { planner, notices, save } = plannerOf(directory(new Set()));
    const session = {
      ownerId: OWNER,
      nodePlacement: { nodeId: MINE.id, workDir: '/Users/owner/soma-work/x', placedBy: OWNER } as NodePlacement,
    };
    const plan = planner.plan({ sessionKey: 'C1535:10.0', userId: OWNER, session, event: event(), admitted: false });
    expect(plan.offLimit).toBe(false);
    expect(session.nodePlacement).toBeUndefined();
    expect(save).toHaveBeenCalled();
    expect(notices.map((n) => n.text).join('\n')).toContain('오프라인');
  });

  it('… but not while its node’s last hello names a CLI of it: the card stays there, and its turn waits', () => {
    const away = { ...directory(new Set()), leftBehind: (key: string, id: string) => [`${key} ${id}`] };
    const { planner, notices } = plannerOf(away);
    const placement: NodePlacement = { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER };
    const session = { ownerId: OWNER, nodePlacement: placement };
    const plan = planner.plan({ sessionKey: 'C1535:10.0', userId: OWNER, session, event: event(), admitted: false });
    expect(plan).toMatchObject({ offLimit: true, firstNodeTurn: MINE.id });
    expect(session.nodePlacement).toBe(placement);
    expect(notices).toEqual([]);
  });

  it('… and not on the resume of its cut turn while the nodes come back after a restart: that one waits for the node', () => {
    const { planner } = plannerOf(directory(new Set()));
    const placed = () => ({ ownerId: OWNER, nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER } });
    const goesToNode = (route: object, session = placed()) => {
      const turn = event({ routeContext: route });
      const plan = planner.plan({ sessionKey: 'C1535:10.0', userId: OWNER, session, event: turn, admitted: false });
      expect(session.nodePlacement !== undefined).toBe(plan.firstNodeTurn === MINE.id);
      return plan.firstNodeTurn === MINE.id;
    };
    noteNodesCanConnect();
    try {
      expect(goesToNode({ autoResume: true })).toBe(true);
      expect(goesToNode({ goalContinuation: true })).toBe(false); // any other turn, as ever
      noteNodesCanConnect(performance.now() - 90_000);
      expect(goesToNode({ autoResume: true })).toBe(false);
    } finally {
      noteNodesCanConnect(Number.NEGATIVE_INFINITY);
    }
  });

  it('a request that an earlier process sent to a node waits for the node’s word, while the nodes come back', () => {
    const online = new Set<string>();
    const left = ['turn-before'];
    setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
    setUserNodeDirectory({ ...directory(online), leftBehind: (key) => (key === 'C1535:10.0' ? left : []) });
    try {
      const waits = (key = 'C1535:10.0') => nodeSpeaksFirst(MINE.id, key);
      expect(waits()).toBe(false); // no node can connect to this host
      noteNodesCanConnect();
      expect(waits('C1535:11.0')).toBe(true); // away: it said nothing yet
      online.add(MINE.id);
      expect(waits('C1535:11.0')).toBe(false); // back, and it has no CLI of that card
      expect(waits()).toBe(true); // it has one of this card
      left.length = 0;
      expect(waits()).toBe(false);
      online.clear();
      noteNodesCanConnect(performance.now() - 90_000);
      expect(waits()).toBe(false); // it does not come back
    } finally {
      noteNodesCanConnect(Number.NEGATIVE_INFINITY);
      setUserNodeDirectory(undefined);
      setRemoteNodesConfig({ registration: false });
    }
  });

  it('bot review of #1571 (P1): a placement from before the pin whose card already ran on its node stays there offline', () => {
    // RN-5's `agent place` cleared the CLI session; a node turn that ran set it again (the node CLI's own), with no
    // `pinnedAt` written then. Such a card already ran on its node: it is not sent back to the main host.
    const { planner, notices, save } = plannerOf(directory(new Set()));
    const placement: NodePlacement = { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER };
    const session = { ownerId: OWNER, sessionId: 'node-cli-session-1', nodePlacement: placement };
    const plan = planner.plan({ sessionKey: 'C1535:10.0', userId: OWNER, session, event: event(), admitted: false });
    expect(plan.offLimit).toBe(true);
    expect(session.nodePlacement).toBe(placement);
    expect(save).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    expect(hasRunOnNode(session)).toBe(true);
    expect(hasRunOnNode({ nodePlacement: placement })).toBe(false);
    expect(hasRunOnNode({ nodePlacement: { ...placement, pinnedAt: 1 } })).toBe(true);
  });

  it('a pinned card keeps its node offline or not, outside the limit (its turn fails there, never on main)', () => {
    const { planner, notices } = plannerOf(directory(new Set()));
    const placement: NodePlacement = { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER, pinnedAt: 1 };
    const session = { ownerId: OWNER, nodePlacement: placement };
    const plan = planner.plan({ sessionKey: 'C1535:10.0', userId: OWNER, session, event: event(), admitted: false });
    expect(plan.offLimit).toBe(true);
    expect(session.nodePlacement).toBe(placement);
    expect(notices).toEqual([]);
  });

  it('an online node card is outside the limit (D5), placed or pinned', () => {
    const { planner } = plannerOf(directory());
    for (const pinnedAt of [undefined, 3]) {
      const session = {
        ownerId: OWNER,
        nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER, ...(pinnedAt ? { pinnedAt } : {}) },
      };
      expect(planner.plan({ sessionKey: 'k', userId: OWNER, session, event: event(), admitted: false }).offLimit).toBe(
        true,
      );
      expect(planner.isNodeCard(session)).toBe(true);
    }
    expect(planner.isNodeCard({ ownerId: OWNER })).toBe(false);
    expect(planner.isNodeCard(undefined)).toBe(false);
  });

  // Review round 1 of #1571 (astra P1 6): the card is a main card now — its main session folder is made (the plan says
  // so; a node card had none). A carried node (the host's own re-entry of the request) is gated again as main.
  it('the placement dropped at the gate: the plan says the card fell back to main (its main folder is due)', () => {
    const { planner } = plannerOf(directory(new Set()));
    const session = {
      ownerId: OWNER,
      nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER } as NodePlacement,
    };
    const plan = planner.plan({ sessionKey: 'k', userId: OWNER, session, event: event(), admitted: false });
    expect(plan).toMatchObject({ offLimit: false, mainFallback: true });
    expect(plan.claimLost).toBeFalsy();
    const again = {
      ownerId: OWNER,
      nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER } as NodePlacement,
    };
    const carried = planner.plan({
      sessionKey: 'k',
      userId: OWNER,
      session: again,
      event: event({ routeContext: { nodeRun: MINE.id } }),
      admitted: false,
    });
    expect(carried).toMatchObject({ offLimit: false, mainFallback: true, claimLost: true });
    expect((carried.event.routeContext as { nodeRun?: string }).nodeRun).toBeUndefined();
    // A node card that stays a node card makes no main folder.
    const online = plannerOf(directory()).planner.plan({
      sessionKey: 'k',
      userId: OWNER,
      session: { ownerId: OWNER, nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER } },
      event: event(),
      admitted: false,
    });
    expect(online.mainFallback).toBeFalsy();
  });
});

// Review round 1 of #1571 (fable P2): a replay that carries a node (`routeContext.nodeRun`, host-only) to a thread whose
// card exists already (and is no node card) had a node-only admission — no main slot. It is gated again as a main
// request (`claimLost`), never run as admitted on the main host past the owner's limit.
// #1665 (owner decision pin-main) — a node card's token covers one repository and it has no main-host files, so a
// scheduled job's new card starts on the main host whatever the owner's default run location says, unless its job
// opted into the node (`runOn: 'node'` → the host-only `cronRunsOnNode`). A person's new card is unchanged.
describe('#1665 — a cron fire’s new card starts on the main host unless its job opted into the node', () => {
  const base = { sessionKey: 'C1535:10.0', userId: OWNER, session: undefined, admitted: false };
  const cron = (route: Record<string, unknown> = {}) =>
    event({ routeContext: { skipAutoBotThread: true, cronFire: true, ...route } });

  it('owner default = their online node: the cron fire’s new card is a main card — no plan, no notice', () => {
    const { planner, notices } = plannerOf(directory(), { [OWNER]: MINE.id });
    const plan = planner.plan({ ...base, event: cron() });
    expect(plan.offLimit).toBe(false);
    expect(plan.firstNodeTurn).toBeUndefined();
    expect((plan.event.routeContext as { nodeRun?: string }).nodeRun).toBeUndefined();
    expect(plan.event.routeContext).toMatchObject({ cronFire: true, skipAutoBotThread: true });
    expect(notices).toEqual([]);
  });

  it('a job that opted into the node (cronRunsOnNode) follows the owner’s default run location', () => {
    const { planner } = plannerOf(directory(), { [OWNER]: MINE.id });
    const plan = planner.plan({ ...base, event: cron({ cronRunsOnNode: true }) });
    expect(plan.offLimit).toBe(true);
    expect(plan.firstNodeTurn).toBe(MINE.id);
    expect(plan.event.routeContext).toMatchObject({ nodeRun: MINE.id, cronFire: true });
    // The opt-in only follows the default: none set → main, as for a person's card.
    const none = plannerOf(directory()).planner.plan({ ...base, event: cron({ cronRunsOnNode: true }) });
    expect(none.offLimit).toBe(false);
    expect((none.event.routeContext as { nodeRun?: string }).nodeRun).toBeUndefined();
  });

  it('the opt-in flag alone (no cron fire) changes nothing: a person’s new card still follows the default', () => {
    const { planner } = plannerOf(directory(), { [OWNER]: MINE.id });
    expect(planner.plan({ ...base, event: event() })).toMatchObject({ offLimit: true, firstNodeTurn: MINE.id });
    expect(planner.plan({ ...base, event: event({ routeContext: { cronRunsOnNode: true } }) })).toMatchObject({
      offLimit: true,
      firstNodeTurn: MINE.id,
    });
  });

  it('a cron fire into an existing card keeps the card where it is — a node card stays on its node', () => {
    const { planner } = plannerOf(directory(), { [OWNER]: MINE.id });
    const pinned: NodePlacement = { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER, pinnedAt: 1 };
    const onNode = planner.plan({ ...base, session: { ownerId: OWNER, nodePlacement: pinned }, event: cron() });
    expect(onNode.offLimit).toBe(true);
    const onMain = planner.plan({ ...base, session: { ownerId: OWNER }, event: cron({ cronRunsOnNode: true }) });
    expect(onMain).toMatchObject({ offLimit: false });
    expect(onMain.firstNodeTurn).toBeUndefined();
  });

  it('a cron-opened card the owner sent to their node from the line (내 맥에서 실행) still goes there', () => {
    const { planner } = plannerOf(directory(), { [OWNER]: MINE.id });
    const plan = planner.plan({ ...base, event: cron({ nodeRun: MINE.id, userTaskEntryId: 'e1' }), admitted: true });
    expect(plan).toMatchObject({ offLimit: true, firstNodeTurn: MINE.id });
  });

  it('switches off (no directory): the cron fire’s event is not touched (golden)', () => {
    const planner = createNodeRunPlanner({
      directory: () => undefined,
      defaults: { get: () => MINE.id, set: () => {} },
      notify: () => {},
      save: () => {},
    });
    const fire = cron({ cronRunsOnNode: true });
    expect(planner.plan({ ...base, event: fire })).toEqual({ event: fire, offLimit: false });
  });
});

describe('a carried node reaching a card that exists already', () => {
  it('loses its claim: no node, not off the limit, gated again', () => {
    const { planner } = plannerOf(directory());
    const plan = planner.plan({
      sessionKey: 'C1535:10.0',
      userId: OWNER,
      session: { ownerId: OWNER },
      event: event({ routeContext: { nodeRun: MINE.id, userTaskEntryId: 'e1' } }),
      admitted: true,
    });
    expect(plan.offLimit).toBe(false);
    expect(plan.claimLost).toBe(true);
    expect((plan.event.routeContext as { nodeRun?: string }).nodeRun).toBeUndefined();
    // golden: an existing card's ordinary message (no carried node) is not touched.
    const plain = planner.plan({
      sessionKey: 'C1535:10.0',
      userId: OWNER,
      session: { ownerId: OWNER },
      event: event(),
      admitted: false,
    });
    expect(plain).toEqual({ event: event(), offLimit: false });
  });
});

// Review round 3 of #1571 (astra P1 1–3) — the plan reads the node request's state, not only the card's placement.
describe('review round 3 of #1571 — the plan and the node request’s state', () => {
  const unpinned = (): NodePlacement => ({ nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER });

  // P1 1: the card was pinned (its node turn's CLI opened) and the process died before the line let the request go: the
  // request the line tries again reaches a card that already ran it on its node — it is not run a second time.
  it('a node request carried to a card already pinned to its node: its node turn started — not run again', () => {
    const { planner, notices, save } = plannerOf(directory());
    const session = { ownerId: OWNER, nodePlacement: { ...unpinned(), pinnedAt: 1 } };
    const plan = planner.plan({
      sessionKey: 'C1535:10.0',
      userId: OWNER,
      session,
      event: event({ routeContext: { nodeRun: MINE.id, userTaskEntryId: 'e1' } }),
      admitted: true,
    });
    expect(plan.alreadyStarted).toBe(true);
    expect(session.nodePlacement.pinnedAt).toBe(1);
    expect(save).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    // golden: the pinned card's own message runs on its node as before.
    expect(planner.plan({ sessionKey: 'C1535:10.0', userId: OWNER, session, event: event(), admitted: false })).toEqual(
      { event: event(), offLimit: true },
    );
  });

  // P1 2: the fallback handed the request to the line and the process died before the placement went: the hand-off wins
  // over what is left of the placement, the node online again or not — the card is a main card, the placement goes.
  it('the line handed the card’s request to main: the hand-off wins over a placement a restart left behind', () => {
    const { planner, notices, save } = plannerOf(directory());
    const session: { ownerId: string; nodePlacement?: NodePlacement } = { ownerId: OWNER, nodePlacement: unpinned() };
    const plan = planner.plan({
      sessionKey: 'C1535:10.0',
      userId: OWNER,
      session,
      event: event({ routeContext: { mainFallback: true, userTaskEntryId: 'e1' } }),
      admitted: true,
      handedToMain: true,
    });
    expect(plan).toMatchObject({ offLimit: false, mainFallback: true });
    expect(plan.firstNodeTurn).toBeUndefined();
    expect(session.nodePlacement).toBeUndefined();
    expect(save).toHaveBeenCalled();
    // The thread was told at the hand-off.
    expect(notices).toEqual([]);
    // A pinned card is never moved (R17).
    const pinned = { ownerId: OWNER, nodePlacement: { ...unpinned(), pinnedAt: 2 } };
    expect(
      planner.plan({
        sessionKey: 'C1535:10.0',
        userId: OWNER,
        session: pinned,
        event: event(),
        admitted: false,
        handedToMain: true,
      }).offLimit,
    ).toBe(true);
    expect(pinned.nodePlacement.pinnedAt).toBe(2);
  });

  // P1 3: every turn that may be its card's first on the node is marked for the line, which holds its request — a card
  // placed by `agent place` (no carried node) too; a pinned card's turn is not.
  it('a turn that may be its card’s first on the node is marked for the line — a placed card’s too', () => {
    const { planner } = plannerOf(directory(), { [OWNER]: MINE.id });
    const placed = planner.plan({
      sessionKey: 'k',
      userId: OWNER,
      session: { ownerId: OWNER, nodePlacement: unpinned() },
      event: event(),
      admitted: false,
    });
    expect(placed).toMatchObject({ offLimit: true, firstNodeTurn: MINE.id });
    const byDefault = planner.plan({
      sessionKey: 'k',
      userId: OWNER,
      session: undefined,
      event: event(),
      admitted: false,
    });
    expect(byDefault).toMatchObject({ offLimit: true, firstNodeTurn: MINE.id });
    const claimed = planner.plan({
      sessionKey: 'k',
      userId: OWNER,
      session: undefined,
      event: event({ routeContext: { nodeRun: MINE.id, userTaskEntryId: 'e1' } }),
      admitted: true,
    });
    expect(claimed).toMatchObject({ offLimit: true, firstNodeTurn: MINE.id });
    const pinned = planner.plan({
      sessionKey: 'k',
      userId: OWNER,
      session: { ownerId: OWNER, nodePlacement: { ...unpinned(), pinnedAt: 1 } },
      event: event(),
      admitted: false,
    });
    expect(pinned.firstNodeTurn).toBeUndefined();
  });
});

// Review round 1 of #1571 (astra P1 2): the dispatch gate found the node offline before anything went to it (the card
// not pinned, no node CLI session — no spawn was sent): the card is a main card now and its request is gated again as
// main by the host. A card that already ran on its node is never moved (R17).
describe('fallBackToMain — the dispatch gate’s fallback before a first node turn', () => {
  afterEach(() => setNodeRunLine(undefined));

  // Review round 2 of #1571 (astra P1 2): the request is handed to the line (persisted) before the placement goes — a
  // restart in between finds either the placement (tried again) or the handed request, never neither.
  it('hands the request to the line first, then drops the placement — once', () => {
    const seen: Array<{ key: string; placedThen: boolean }> = [];
    setNodeRunLine({
      handOff: (s, key) => {
        seen.push({ key, placedThen: (s as { nodePlacement?: unknown }).nodePlacement !== undefined });
        return true;
      },
      started: () => undefined,
    });
    const session: { nodePlacement?: NodePlacement; sessionId?: string } = {
      nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER },
    };
    expect(fallBackToMain(session, 'C1535:10.0')).toBe(true);
    expect(session.nodePlacement).toBeUndefined();
    expect(seen).toEqual([{ key: 'C1535:10.0', placedThen: true }]);
    expect(fallBackToMain(session, 'C1535:10.0')).toBe(false);
    expect(seen).toHaveLength(1);
  });

  // Review round 3 of #1571 (astra P1 3): only a request the line took back makes the card a main card. Nothing held
  // for it (a card `agent place` placed, before this round), the line failing, or no line: the placement stays — the
  // turn fails with an error that says the request did not run — never a main card with its request lost.
  it('nothing handed to the line — nothing held, the line failing, no line: the placement stays', () => {
    const lines: Array<Parameters<typeof setNodeRunLine>[0]> = [
      { handOff: () => false, started: () => undefined },
      {
        handOff: () => {
          throw new Error('the ledger could not be written');
        },
        started: () => undefined,
      },
      undefined,
    ];
    for (const line of lines) {
      setNodeRunLine(line);
      const placement: NodePlacement = { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER };
      const session: { nodePlacement?: NodePlacement; sessionId?: string } = { nodePlacement: placement };
      expect(fallBackToMain(session, 'C1535:10.0')).toBe(false);
      expect(session.nodePlacement).toBe(placement);
    }
  });

  it('never moves a card whose node named a CLI of it: that one may still run', () => {
    setNodeRunLine({ handOff: () => true, started: () => undefined });
    setRemoteNodesConfig({ registration: true, dispatch: true, publicUrl: 'https://soma.example.com' });
    setUserNodeDirectory({
      ...directory(new Set()),
      leftBehind: (key, id) => (key === 'k' && id === MINE.id ? ['t'] : []),
    });
    try {
      const placed = () => ({ nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER } });
      expect(fallBackToMain(placed(), 'k')).toBe(false);
      expect(fallBackToMain(placed(), 'another')).toBe(true);
    } finally {
      setUserNodeDirectory(undefined);
      setRemoteNodesConfig({ registration: false });
    }
  });

  it('never moves a card that ran on its node: pinned, or a placement from before the pin with its node CLI session', () => {
    const seen: string[] = [];
    setNodeRunLine({ handOff: (_s, key) => (seen.push(key), true), started: () => undefined });
    const pinned = { nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER, pinnedAt: 1 } };
    const legacy = { nodePlacement: { nodeId: MINE.id, workDir: '/w/x', placedBy: OWNER }, sessionId: 'node-cli' };
    for (const session of [pinned, legacy]) {
      const before = session.nodePlacement;
      expect(fallBackToMain(session, 'k')).toBe(false);
      expect(session.nodePlacement).toBe(before);
    }
    expect(seen).toEqual([]);
  });
});

describe('V3.1 — 내 맥에서 실행: the waiting card leaves the line and starts on the node once', () => {
  function line() {
    const started: Array<{ id: string; node?: string }> = [];
    const queue = new UserTaskQueue({
      store: { load: () => undefined, save: () => undefined },
      limitFor: () => 1,
      runningTasks: () => [{ sessionKey: 'C1535:1.0', channel: 'C1535', threadTs: '1.0', title: 'running' }],
      start: (entry) => started.push({ id: entry.id, ...(entry.node ? { node: entry.node } : {}) }),
      interrupt: () => 'stopped',
      newId: () => 'e1',
    });
    const gated = queue.gate({
      userId: OWNER,
      sessionKey: 'C1535:10.0',
      channel: 'C1535',
      threadTs: '10.0',
      text: 'build it',
      message: event(),
      continuation: 'none',
      admitted: false,
    });
    expect(gated.action).toBe('queued');
    return { queue, started };
  }

  it('claims the entry for the owner’s online node; a second click finds it gone', () => {
    const { queue, started } = line();
    const dir = directory();
    const claim = () =>
      runWaitingCardOnNode({ directory: dir, queue, entryId: 'e1', by: OWNER, cardStarted: () => false });
    expect(claim()).toMatchObject({ ok: true, node: { id: MINE.id } });
    expect(claim()).toMatchObject({ ok: false });
    expect(started).toEqual([{ id: 'e1', node: MINE.id }]);
  });

  it('refuses someone else’s card (an admin’s click included), an offline node, a card that already started', () => {
    const { queue, started } = line();
    const dir = directory(new Set([THEIRS.id]));
    const claim = (by: string, nodeRef?: string, cardStarted = false) =>
      runWaitingCardOnNode({ directory: dir, queue, entryId: 'e1', by, nodeRef, cardStarted: () => cardStarted });
    expect(claim(ADMIN)).toMatchObject({ ok: false, status: 403 });
    expect(claim(OTHER, THEIRS.id)).toMatchObject({ ok: false, status: 403 });
    expect(claim(OWNER, THEIRS.id)).toMatchObject({ ok: false });
    expect(claim(OWNER, MINE.id)).toMatchObject({ ok: false, status: 409 });
    expect(claim(OWNER, MINE.id, true)).toMatchObject({ ok: false, status: 409 });
    expect(started).toEqual([]);
  });

  it('with two nodes the person names one; with one it is taken', () => {
    const { queue } = line();
    const dir = directory();
    expect(
      runWaitingCardOnNode({ directory: dir, queue, entryId: 'e1', by: OWNER, cardStarted: () => false }),
    ).toMatchObject({ ok: true });
    const two = line();
    expect(
      runWaitingCardOnNode({
        directory: dir,
        queue: two.queue,
        entryId: 'e1',
        by: OWNER,
        nodeRef: 'owner-mini',
        cardStarted: () => false,
      }),
    ).toMatchObject({ ok: true, node: { id: SECOND.id } });
  });
});

describe('the default run location and the sandbox switch', () => {
  it('a default is one’s own live node, or the main host', () => {
    const dir = directory();
    const saved: Record<string, string> = {};
    const defaults = {
      get: (u: string) => saved[u],
      set: (u: string, id: string | undefined) => {
        if (id) saved[u] = id;
        else delete saved[u];
      },
    };
    expect(setDefaultRunLocation(dir, defaults, OWNER, 'owner-mac')).toMatchObject({ ok: true });
    expect(saved[OWNER]).toBe(MINE.id);
    expect(setDefaultRunLocation(dir, defaults, OWNER, THEIRS.id)).toMatchObject({ ok: false });
    expect(setDefaultRunLocation(dir, defaults, OWNER, GONE.id)).toMatchObject({ ok: false });
    expect(saved[OWNER]).toBe(MINE.id);
    expect(setDefaultRunLocation(dir, defaults, OWNER, null)).toMatchObject({ ok: true });
    expect(saved[OWNER]).toBeUndefined();
  });

  it('only the node’s owner switches its sandbox — an admin neither', () => {
    const dir = directory();
    expect(setNodeSandbox(dir, OWNER, MINE.id, true)).toMatchObject({ ok: true });
    expect(dir.sandbox.get(MINE.id)).toBe(true);
    expect(setNodeSandbox(dir, ADMIN, MINE.id, false)).toMatchObject({ ok: false });
    expect(setNodeSandbox(dir, OTHER, MINE.id, false)).toMatchObject({ ok: false });
    expect(dir.sandbox.get(MINE.id)).toBe(true);
    expect(setNodeSandbox(dir, OWNER, MINE.id, false)).toMatchObject({ ok: true });
    expect(dir.sandbox.get(MINE.id)).toBe(false);
  });
});
