/**
 * #767 T2/T3 — "대시보드 승인 요청 일반적인 권한 요청 해서 처리해줘. 승인 /
 * 이세션에서 항상 승인 / 해당 사람의 지시 항상 승인 / 거절".
 *
 * The board carries a session's pending instruction approvals (someone else's
 * instruction waiting on the owner), the shipped client renders each as a
 * <ui-approval-card> with the four answers the owner's DM has, and the
 * dashboard answer runs the one decision path the DM buttons run: the held
 * instructions are released (or dropped), the DM is rewritten, the card leaves.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPublicChannel } from '../__fixtures__/public-channel';

const mockConfig = {
  conversation: {
    summaryModel: 'claude-haiku-4-20250414',
    viewerHost: '127.0.0.1',
    viewerPort: 0,
    viewerUrl: '',
    viewerToken: 'test-token',
  },
  oauth: {
    google: { clientId: '', clientSecret: '' },
    microsoft: { clientId: '', clientSecret: '' },
    jwtSecret: '',
    jwtExpiresIn: 604800,
  },
};

vi.mock('../../config', () => ({ config: mockConfig }));
vi.mock('../../env-paths', () => ({ IS_DEV: true, DATA_DIR: '/tmp/test-data' }));
// Z 2026-11-27 — U9 is the admin (관리자 모드 tests); nobody else in this file is.
process.env.ADMIN_USERS = 'U9';
vi.mock('../recorder', () => ({
  listConversations: vi.fn().mockResolvedValue([]),
  getConversation: vi.fn().mockResolvedValue(null),
  getTurnRawContent: vi.fn().mockResolvedValue(null),
}));
vi.mock('../viewer', () => ({
  renderConversationListPage: vi.fn().mockReturnValue('<html></html>'),
  renderConversationViewPage: vi.fn().mockReturnValue('<html></html>'),
}));
vi.mock('../../session-archive', () => ({
  getArchiveStore: () => ({ listRecent: () => [] }),
}));

const DASHBOARD_TS = fs.readFileSync(path.join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function clientFn(name: string): string {
  const plain = TEMPLATE.indexOf(`\nfunction ${name}(`);
  const start = plain >= 0 ? plain : TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function clientVar(name: string): string {
  const m = TEMPLATE.match(new RegExp(`^(var ${name} = .*?;)(?:\\s*//.*)?$`, 'm'));
  if (!m) throw new Error(`client var ${name} not found`);
  return cook(m[1]);
}

const FNS = [
  'esc',
  'escAttr',
  'toNum',
  'acSlotHtml',
  'viewerAdminMode',
  'acInstructionApprovalLock',
  'acInstructionApprovalData',
  'acInstructionApprovalsHtml',
  'acPost',
  'acRefusal',
  'acDrop',
  'answerInstructionApproval',
] as const;

interface InstrClient {
  acInstructionApprovalData(s: unknown, a: unknown): Record<string, any>;
  acInstructionApprovalsHtml(s: unknown): string;
  answerInstructionApproval(key: string, requestId: string, choiceId: string): Promise<Record<string, unknown> | null>;
}

function load(inject: Record<string, unknown>): InstrClient {
  // Z 2026-11-27 — 관리자 모드 off unless a test turns it on.
  inject = { _viewerIsAdmin: false, _isAdminModeOn: () => false, ...inject };
  const names = Object.keys(inject);
  const body = `${clientVar('AC_SIBLING')}
${clientVar('INSTRUCTION_APPROVAL_CHOICES')}
${clientVar('INSTRUCTION_APPROVAL_SENT')}
${clientVar('PROJECT_APPROVAL_CHOICES')}
${clientVar('PROJECT_APPROVAL_SENT')}
var _acState = Object.create(null);
${FNS.map(clientFn).join('\n')}
return { ${FNS.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as InstrClient;
}

describe('dashboard instruction approvals — board, route, shipped client (#767)', () => {
  let injectWebServer: any;
  let stopWebServer: any;
  let dashboard: any;
  let mod: typeof import('../../instruction-approval');
  let blocks: typeof import('../../slack/instruction-approval-blocks');
  let issueSlackToken: typeof import('../oauth').issueSlackToken;
  let key: string;
  let live: any;
  let approvals: import('../../instruction-approval').InstructionApprovals;
  let dir: string;
  let released: string[];
  let dmUpdates: string[];
  let owner: { cookie: string; csrf: string };

  beforeAll(async () => {
    vi.resetModules();
    const webServer = await import('../web-server');
    injectWebServer = webServer.injectWebServer;
    stopWebServer = webServer.stopWebServer;
    dashboard = await import('../dashboard');
    mod = await import('../../instruction-approval');
    blocks = await import('../../slack/instruction-approval-blocks');
    ({ issueSlackToken } = await import('../oauth'));
    await webServer.startWebServer({ listen: false });
  }, 60_000);

  afterAll(async () => {
    await stopWebServer();
  });

  beforeEach(async () => {
    const channel = `C_IA_${Math.random().toString(36).slice(2, 10)}`;
    // #1315 — another signed-in user reads this task: its channel is a public one.
    await registerPublicChannel(channel);
    key = `${channel}:t1`;
    released = [];
    dmUpdates = [];
    live = {
      sessionId: 'sid1',
      ownerId: 'U1',
      ownerName: 'Owner',
      channelId: channel,
      threadTs: 't1',
      activityState: 'idle',
      state: 'MAIN',
      lastActivity: new Date(),
    };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-instr-'));
    approvals = new mod.InstructionApprovals({
      storeFile: path.join(dir, 'instruction-approvals.json'),
      getSession: (k) => (k === key ? live : undefined),
      saveSessions: () => {},
      isTrusted: () => false,
      trust: () => {},
      postOwnerDm: async () => ({ channel: 'D-U1', ts: '1.1' }),
      updateDm: async (_ref, msg) => {
        dmUpdates.push(msg.text);
      },
      release: async (_r, held) => {
        released.push(held.kind === 'message' ? held.text : '');
      },
      broadcast: () => dashboard.broadcastSessionUpdate(),
    });
    await approvals.hold({
      sessionKey: key,
      session: live,
      senderId: 'U2',
      senderName: 'Helper',
      instruction: {
        kind: 'message',
        ts: '2.2',
        text: '배포해줘',
        at: 1,
        event: { user: 'U2', channel, thread_ts: 't1', ts: '2.2', text: '배포해줘' },
      },
    });
    dashboard.setDashboardSessionAccessor(() => new Map([[key, live]]));
    dashboard.setDashboardInstructionApprovals(approvals);
    owner = await signIn('U1');
  });

  afterEach(() => {
    dashboard.setDashboardInstructionApprovals(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function signIn(userId: string) {
    const token = issueSlackToken({ slackUserId: userId, email: `${userId}@slack.local`, name: userId });
    const sso = await injectWebServer({ method: 'GET', url: `/auth/sso?token=${encodeURIComponent(token)}` });
    const cookie = String(sso.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await injectWebServer({ method: 'GET', url: '/auth/me', headers: { cookie } })).body);
    return { cookie, csrf: me.csrfToken as string };
  }

  async function card() {
    const res = await injectWebServer({
      method: 'GET',
      url: '/api/dashboard/sessions',
      headers: { Authorization: 'Bearer test-token' },
    });
    const board = JSON.parse(res.body).board;
    return [...board.working, ...board.waiting, ...board.idle].find((c: any) => c.key === key);
  }

  function post(body: unknown, who = owner) {
    return injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent(key)}/instruction-approval`,
      headers: { cookie: who.cookie, 'x-csrf-token': who.csrf, 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });
  }

  it('T2 — the board carries the pending request (no instruction beyond a preview) and the card waits on the owner', async () => {
    const c = await card();
    expect(c.pendingInstructionApprovals).toHaveLength(1);
    expect(c.pendingInstructionApprovals[0]).toMatchObject({
      ownerId: 'U1',
      requesterId: 'U2',
      requesterName: 'Helper',
      count: 1,
      preview: '배포해줘',
    });
    expect(c.activityState).toBe('waiting');
  });

  // Z 2026-12-18 — "중간에 다른 유저가 입력하고 그거 유저에게 승인할꺼냐고 입력 여부 물어봤는데 이건 그냥 물어만 보고
  // 작업은 계속 진행중인데 입력 대기로 떠있음 … 실제 유저에게 요청하고 작업을 멈췄을때만 "응답 필요" 상태로 가야함. 작업은
  // 계속 진행중이면 계속 "실행 중"에 있어야함". Asking the owner is not stopping the work.
  // The card from one board read, asserted in its column.
  async function cardIn(col: 'working' | 'waiting' | 'idle'): Promise<any> {
    const res = await injectWebServer({
      method: 'GET',
      url: '/api/dashboard/sessions',
      headers: { Authorization: 'Bearer test-token' },
    });
    const c = JSON.parse(res.body).board[col].find((x: any) => x.key === key);
    expect(c, `expected ${key} in ${col}`).toBeDefined();
    return c;
  }

  /** Still RUNNING, the request on the card for the owner to answer, no 응답 대기 clock. */
  async function runsWithRequest(): Promise<any> {
    const c = await cardIn('working');
    expect(c.pendingInstructionApprovals).toHaveLength(1);
    expect(c.waitingSince).toBeUndefined();
    return c;
  }

  it('a running turn with a held instruction stays 실행 중 — the request rides on the card, nothing waits', async () => {
    live.activityState = 'working';
    live.activityStateChangedAt = Date.now() - 60_000;
    expect((await runsWithRequest()).activityState).toBe('working');
    // The turn ends with the request still open: now the work has stopped on the owner — 응답 필요.
    live.activityState = 'idle';
    live.activityStateChangedAt = Date.now();
    const after = await cardIn('waiting');
    expect(after.activityState).toBe('waiting');
    expect(after.waitingSince).toBe(after.pendingInstructionApprovals[0].createdAt);
  });

  it('work that goes on without a running turn (an armed retry) stays 실행 중 with a held instruction', async () => {
    live.sessionId = 'sid1';
    live.pendingRetryAt = Date.now() + 60_000;
    live.pendingRetrySessionId = 'sid1';
    const c = await runsWithRequest();
    expect(c.autoResume).toMatchObject({ kind: 'error-retry' });
    expect(c.activityState).toBe('idle');
  });

  it('a session that waits on the host (its work-queue entry) stays 실행 중 with a held instruction', async () => {
    const { setActiveWorkQueueHost } = await import('../../work-queue/host');
    setActiveWorkQueueHost({
      statusFor: (_c: string, t: string) =>
        t === 't1'
          ? { queue: 'qa-dev2', entry: 'wq-1', state: 'waiting', position: 1, keys: ['ABC-1'], since: 10 }
          : undefined,
    } as any);
    try {
      const c = await runsWithRequest();
      expect(c.queueWait).toMatchObject({ kind: 'queued' });
      expect(c.activityState).toBe('idle');
    } finally {
      setActiveWorkQueueHost(undefined);
    }
  });

  it('an idle session that holds its lane (its own entry runs, no turn) is not waiting on the host: 응답 필요', async () => {
    const { setActiveWorkQueueHost } = await import('../../work-queue/host');
    setActiveWorkQueueHost({
      statusFor: (_c: string, t: string) =>
        t === 't1'
          ? { queue: 'qa-dev2', entry: 'wq-1', state: 'running', position: 0, keys: ['ABC-1'], since: 10 }
          : undefined,
    } as any);
    try {
      const c = await cardIn('waiting');
      expect(c.queueWait).toMatchObject({ kind: 'running' });
      expect(c.activityState).toBe('waiting');
      expect(c.waitingSince).toBe(c.pendingInstructionApprovals[0].createdAt);
    } finally {
      setActiveWorkQueueHost(undefined);
    }
  });

  it('a turn that is still starting (held, state not yet working) stays 실행 중 with a held instruction', async () => {
    dashboard.setDashboardGoalRuntime(() => ({ turnHeld: true, driven: false, resumePending: false }));
    try {
      const c = await runsWithRequest();
      expect(c.goalBoard).toMatchObject({ col: 'working', why: 'turn' });
      expect(c.activityState).toBe('idle');
    } finally {
      dashboard.setDashboardGoalRuntime(null);
    }
  });

  it('between a turn and the follow-up queued behind it (the chain still open) the request does not make it 응답 필요', async () => {
    dashboard.setDashboardFollowupHandler({
      view: () => undefined,
      busy: () => false,
      chainOpen: (k: string) => k === key,
      act: async () => ({ ok: true }),
    });
    try {
      // For that moment nothing holds the slot: the card reads as it would without the request — its own idle state,
      // where the board puts any card between two runs — with the request on it and no 응답 대기 clock.
      const c = await cardIn('idle');
      expect(c.activityState).toBe('idle');
      expect(c.pendingInstructionApprovals).toHaveLength(1);
      expect(c.waitingSince).toBeUndefined();
    } finally {
      dashboard.setDashboardFollowupHandler(null);
    }
    // The chain ended: nothing runs and nothing is about to — 응답 필요.
    expect((await cardIn('waiting')).activityState).toBe('waiting');
  });

  it('a permission prompt stops the running turn: 응답 필요 from the prompt, the older held instruction stays on the card', async () => {
    const { sharedStore } = await import('somalib/permission/shared-store');
    live.activityState = 'working';
    const heldAt = (approvals.pendingFor(key)[0] as { createdAt: number }).createdAt;
    const id = `approval_ia_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await sharedStore.storePendingApproval(id, {
      kind: 'tool_permission',
      tool_name: 'Bash',
      input: { command: 'ls' },
      channel: live.channelId,
      thread_ts: 't1',
      user: 'U1',
      created_at: heldAt + 1_000,
      expires_at: Date.now() + 60_000,
      rule_ids: [],
    } as any);
    try {
      await dashboard.refreshPendingPermissions();
      const c = await cardIn('waiting');
      expect(c.activityState).toBe('waiting');
      expect(c.pendingPermissions).toHaveLength(1);
      expect(c.pendingInstructionApprovals).toHaveLength(1);
      // The clock is the prompt's: the held instruction never stopped the turn.
      expect(c.waitingSince).toBe(heldAt + 1_000);
    } finally {
      await sharedStore.cleanup(id);
      await dashboard.refreshPendingPermissions();
    }
  });

  it('T2 — the card has the DM’s four answers; only the owner may press them', async () => {
    const c = await card();
    const a = c.pendingInstructionApprovals[0];
    const d = load({ _viewerUserId: 'U1', isSiblingSession: () => false }).acInstructionApprovalData(c, a);
    expect(d).toMatchObject({ kind: 'question', id: a.requestId, allowOther: false });
    expect(d.canAnswer).toBeUndefined();
    expect(d.choices.map((x: any) => x.id)).toEqual([...blocks.SESSION_DECISIONS]);
    expect(d.choices.map((x: any) => x.label)).toEqual(
      blocks.SESSION_DECISIONS.map((id) => blocks.INSTRUCTION_APPROVAL_LABELS[id]),
    );
    expect(d.question).toContain('Helper');
    expect(d.description).toContain('배포해줘');
    expect(load({ _viewerUserId: 'U1', isSiblingSession: () => false }).acInstructionApprovalsHtml(c)).toContain(
      `data-ac-kind="instr" data-ac-id="${a.requestId}"`,
    );
    const other = load({ _viewerUserId: 'U2', isSiblingSession: () => false }).acInstructionApprovalData(c, a);
    expect(other.canAnswer).toContain('소유자만');
    // Z 2026-11-27 (review R1) — an admin in 관리자 모드 answers it for the owner, but not with "항상 승인" (the owner's
    // own trust list): the card offers the other three.
    const admin = load({
      _viewerUserId: 'U9',
      _viewerIsAdmin: true,
      _isAdminModeOn: () => true,
      isSiblingSession: () => false,
    }).acInstructionApprovalData(c, a);
    expect(admin.canAnswer).toBeUndefined();
    expect(admin.choices.map((x: any) => x.id)).toEqual(['approve', 'approve_session', 'deny']);
  });

  it('a project’s task: this task alone, the project from now on, or no; the project’s owner is who answers', async () => {
    const c = await card();
    const a = { ...c.pendingInstructionApprovals[0], project: true };
    const own = load({ _viewerUserId: 'U1', isSiblingSession: () => false });
    const d = own.acInstructionApprovalData(c, a);
    expect(d.choices.map((x: any) => x.id)).toEqual(['approve', 'approve_project', 'deny']);
    expect(d.canAnswer).toBeUndefined();
    const other = load({ _viewerUserId: 'U2', isSiblingSession: () => false }).acInstructionApprovalData(c, a);
    expect(other.canAnswer).toContain('프로젝트를 만든 사람만 응답할 수 있습니다');
    // An answer that is another kind of card's is not sent.
    const client = load({
      _viewerUserId: 'U1',
      isSiblingSession: () => false,
      _sessionCache: { [key]: { ...c, pendingInstructionApprovals: [a] } },
    });
    expect(await client.answerInstructionApproval(key, a.requestId, 'approve_session')).toBeNull();
  });

  it('T3 — answered on the dashboard: released, the DM rewritten, the card leaves; a second answer is 409', async () => {
    const [{ requestId }] = (await card()).pendingInstructionApprovals;
    const res = await post({ requestId, decision: 'approve_session' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, decision: 'approve_session' });
    await vi.waitFor(() => expect(released).toEqual(['배포해줘']));
    expect(live.approvedInstructors).toEqual(['U2']);
    expect(dmUpdates[dmUpdates.length - 1]).toContain('대시보드');
    const c = await card();
    expect(c.pendingInstructionApprovals).toBeUndefined();
    expect(c.activityState).toBe('idle');
    expect((await post({ requestId, decision: 'deny' })).statusCode).toBe(409);
  });

  it('T3 — 거절 drops the instruction', async () => {
    const [{ requestId }] = (await card()).pendingInstructionApprovals;
    const res = await post({ requestId, decision: 'deny' });
    expect(res.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(released).toEqual([]);
  });

  it('refuses the requester and strangers (403), a malformed answer (400), an unknown or foreign request (404)', async () => {
    const [{ requestId }] = (await card()).pendingInstructionApprovals;
    expect((await post({ requestId, decision: 'maybe' })).statusCode).toBe(400);
    expect((await post({ decision: 'approve' })).statusCode).toBe(400);
    expect((await post({ requestId: 'iap_nope', decision: 'approve' })).statusCode).toBe(404);
    const requester = await signIn('U2');
    expect((await post({ requestId, decision: 'approve' }, requester)).statusCode).toBe(403);
    expect(released).toEqual([]);
    expect((await card()).pendingInstructionApprovals).toHaveLength(1);
  });

  it('T3 — the shipped client answer: sending → resolved, a toast, the request names the request id', async () => {
    const c = await card();
    const toasts: any[] = [];
    const calls: Array<{ url: string; body: any }> = [];
    const client = load({
      _viewerUserId: 'U1',
      isSiblingSession: () => false,
      console: { error() {} },
      _csrfToken: owner.csrf,
      refreshCsrfToken: async () => {},
      acRepaint: vi.fn(),
      dashToast: (t: any) => toasts.push(t),
      _sessionCache: { [key]: c },
      fetch: async (url: string, init: any) => {
        calls.push({ url, body: JSON.parse(init.body) });
        const res = await injectWebServer({
          method: init.method,
          url,
          headers: { ...init.headers, cookie: owner.cookie },
          payload: init.body,
        });
        return { ok: res.statusCode < 400, status: res.statusCode, json: async () => JSON.parse(res.body) };
      },
    });
    const requestId = c.pendingInstructionApprovals[0].requestId;
    const st = await client.answerInstructionApproval(key, requestId, 'approve');
    expect(st).toMatchObject({ status: 'resolved', choiceId: 'approve' });
    expect(calls[0]).toEqual({
      url: `/api/dashboard/session/${encodeURIComponent(key)}/instruction-approval`,
      // The card's version (how many instructions it shows) rides along: astra R3.
      body: { requestId, decision: 'approve', revision: 1 },
    });
    expect(toasts[0]).toMatchObject({ tone: 'success' });
    const again = await client.answerInstructionApproval(key, requestId, 'deny');
    expect(again).toMatchObject({ status: 'resolved', choiceId: 'approve' });
    expect(calls).toHaveLength(1);
  });

  it('a dashboard instruction from someone else is answered with pendingApproval', async () => {
    const commands: Array<{ key: string; actor?: string }> = [];
    dashboard.setDashboardCommandHandler(async (k: string, _m: string, _a: unknown, actor?: string) => {
      commands.push({ key: k, actor });
    });
    const helper = await signIn('U2');
    const res = await injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent(key)}/command`,
      headers: { cookie: helper.cookie, 'x-csrf-token': helper.csrf, 'content-type': 'application/json' },
      payload: JSON.stringify({ message: '테스트도 돌려줘' }),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, pendingApproval: true });
    // It still goes into the thread (the gate there holds it).
    expect(commands).toEqual([{ key, actor: 'U2' }]);
    const mine = await injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent(key)}/command`,
      headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf, 'content-type': 'application/json' },
      payload: JSON.stringify({ message: '내 지시' }),
    });
    expect(JSON.parse(mine.body)).toEqual({ ok: true });
  });

  // Z 2026-11-27 — "권한 물어볼필요 없이 다른 사람의 세션에 직접 지시를 내릴 수 있어야함" (관리자 모드).
  it('an admin in 관리자 모드 instructs someone else’s task at once — no pendingApproval, the mode rides to the thread', async () => {
    const commands: Array<{ actor?: string; opts?: unknown; args: number }> = [];
    dashboard.setDashboardCommandHandler(async (...args: any[]) => {
      commands.push({ actor: args[3], opts: args[5], args: args.length });
    });
    const admin = await signIn('U9');
    const send = (who: { cookie: string; csrf: string }, mode: string, message: string) =>
      injectWebServer({
        method: 'POST',
        url: `/api/dashboard/session/${encodeURIComponent(key)}/command`,
        headers: {
          cookie: who.cookie,
          'x-csrf-token': who.csrf,
          'content-type': 'application/json',
          'x-admin-mode': mode,
        },
        payload: JSON.stringify({ message }),
      });
    const on = await send(admin, 'on', '바로 배포해');
    expect(on.statusCode).toBe(200);
    expect(JSON.parse(on.body)).toEqual({ ok: true });
    expect(commands[0]).toMatchObject({ actor: 'U9', opts: { adminMode: true } });
    // 관리자 모드 off: the admin is anyone else — the words wait for the owner, and nothing extra rides along.
    const off = await send(admin, 'off', '바로 배포해');
    expect(JSON.parse(off.body)).toEqual({ ok: true, pendingApproval: true });
    expect(commands[1]).toMatchObject({ actor: 'U9', args: 4 });
    // A non-admin sending the header gets nothing from it.
    const helper = await signIn('U2');
    const notAdmin = await send(helper, 'on', '나도');
    expect(JSON.parse(notAdmin.body)).toEqual({ ok: true, pendingApproval: true });
    expect(commands[2]).toMatchObject({ actor: 'U2', args: 4 });
  });

  it('an admin in 관리자 모드 answers someone’s held instruction for the owner; without the mode it is 403', async () => {
    const [{ requestId }] = (await card()).pendingInstructionApprovals;
    const admin = await signIn('U9');
    expect((await post({ requestId, decision: 'approve' }, admin)).statusCode).toBe(403);
    const res = await injectWebServer({
      method: 'POST',
      url: `/api/dashboard/session/${encodeURIComponent(key)}/instruction-approval`,
      headers: {
        cookie: admin.cookie,
        'x-csrf-token': admin.csrf,
        'content-type': 'application/json',
        'x-admin-mode': 'on',
      },
      payload: JSON.stringify({ requestId, decision: 'approve' }),
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(released).toEqual(['배포해줘']));
    expect(approvals.get(requestId)).toMatchObject({ status: 'approved', decidedBy: 'U9' });
  });

  it('the page script still parses with the instruction approval card wired in', async () => {
    const res = await injectWebServer({
      method: 'GET',
      url: '/dashboard',
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(res.statusCode).toBe(200);
    const scripts = [
      ...String(res.body).matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type="module")[^>]*>([\s\S]*?)<\/script>/g),
    ].map((m) => m[1]);
    for (const src of scripts) expect(() => new Function(src)).not.toThrow();
    const all = scripts.join('\n');
    expect(all).toContain('answerInstructionApproval');
    expect(all).toContain('acInstructionApprovalsHtml(s)');
  });
});
