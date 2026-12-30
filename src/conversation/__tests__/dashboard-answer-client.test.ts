/**
 * The dashboard's answer buttons, end to end: the shipped client functions
 * (cut out of renderDashboardPage()'s template literal and cooked exactly as
 * the browser receives them, same harness as dashboard-goal-client.test.ts)
 * send their real request through the real Fastify app, and the answer must
 * reach the registered handler.
 *
 * The route tests in dashboard.test.ts inject requests without a
 * Content-Type, which is not what the browser sends. A body-less POST with
 * `Content-Type: application/json` is refused by Fastify's JSON parser before
 * any route code runs (400 FST_ERR_CTP_EMPTY_JSON_BODY), and the hero
 * "추천대로 모두 선택" button showed that as "❌ Bad Request".
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { viewerScope } from '../__fixtures__/viewer-scope';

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
  getArchiveStore: () => ({ listRecent: vi.fn().mockReturnValue([]) }),
}));

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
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
function load<T>(fns: string[], inject: Record<string, unknown>): T {
  ({ fns, inject } = viewerScope(fns, inject));
  const names = Object.keys(inject);
  const body = `${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

/** A disabled-able stand-in for every DOM node the answer functions touch. */
function fakeNode(): any {
  const node: any = {
    disabled: false,
    textContent: '',
    isConnected: true,
    style: {},
    setAttribute() {},
    removeAttribute() {},
    closest: () => node,
    querySelectorAll: () => [],
  };
  return node;
}

const KEY = 'C1:t1';
const AUTH_HEADER = { Authorization: 'Bearer test-token' };

interface AnswerClient {
  submitAllRecommended(key: string): Promise<void>;
  submitMultiChoice(key: string, selections: Record<string, { choiceId: string; label: string }>): Promise<void>;
  answerChoice(key: string, qid: string, choiceId: string, text?: string): Promise<unknown>;
  acQuestionId(q: unknown): string;
  /** The <ui-choice-form>'s events (#599 ⑤ / #637: an action belongs to the ask its form shows). */
  mcOnChange(e: unknown): void;
  mcOnSubmit(e: unknown): void;
  mcStateOf(s: unknown, q: unknown): { answers: Record<string, unknown>; sending?: boolean; sent?: boolean };
}

describe('dashboard answer buttons → real server (shipped client code)', () => {
  let injectWebServer: any;
  let stopWebServer: any;
  let dashboard: typeof import('../dashboard');
  let requests: Array<{ url: string; headers: Record<string, string>; body: unknown }>;
  let alerts: string[];
  let client: AnswerClient;
  let sessionCache: Record<string, { key: string; pendingQuestion: unknown }>;
  /** When set, the next request is refused 403 as csrfMiddleware does after a JWT rotation. */
  let staleCsrfOnce: boolean;
  let csrfRefreshes: number;
  let mcState: Record<
    string,
    { id?: string; answers?: Record<string, unknown>; sending?: boolean; sent?: boolean; error?: string }
  >;
  let formPaints: number;
  let formShown: boolean;
  let acState: Record<string, Record<string, unknown>>;
  /** When set, requests ride on this signed-in user's cookie (and its real CSRF token) instead of the bearer. */
  let authAs: { cookie: string; csrf: string } | null;
  let notices: any[];
  let refusedWords: Record<string, boolean>;
  let copied: string[];
  /** Runs once a request has reached the server, before its response is returned (a push arriving meanwhile). */
  let beforeReply: (() => void) | null;
  const form = {
    type: 'user_choices',
    questions: [
      { id: 'q1', question: 'Q1', choices: [{ id: '1', label: 'a' }], recommendedChoiceId: '1' },
      { id: 'q2', question: 'Q2', choices: [{ id: '1', label: 'b' }], recommendedChoiceId: '1' },
    ],
  };
  const SELECTIONS = { q1: { choiceId: '1', label: 'a' }, q2: { choiceId: '1', label: 'b' } };

  beforeEach(async () => {
    vi.resetModules();
    const webServer = await import('../web-server');
    injectWebServer = webServer.injectWebServer;
    stopWebServer = webServer.stopWebServer;
    dashboard = await import('../dashboard');
    // It asks something, by a build whose questions had no names.
    const waiting = { ownerId: 'U1', activityState: 'waiting', actionPanel: { pendingQuestion: form } };
    dashboard.setDashboardSessionAccessor(() => new Map([[KEY, waiting]]) as any);
    await webServer.startWebServer({ listen: false });

    requests = [];
    alerts = [];
    notices = [];
    refusedWords = {};
    copied = [];
    staleCsrfOnce = false;
    csrfRefreshes = 0;
    acState = {};
    authAs = null;
    beforeReply = null;
    // The browser's fetch, bridged onto the real Fastify app. Auth rides on the
    // bearer header (the browser's cookie); every other header and the body
    // are exactly what the client function passed. Bearer auth skips the CSRF
    // check, so a stale-token 403 is stood in by `staleCsrfOnce`; the retry
    // that follows goes to the real server like any other request.
    const fetchBridge = async (
      url: string,
      init: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      requests.push({ url, headers: { ...(init.headers ?? {}) }, body: init.body });
      if (staleCsrfOnce) {
        staleCsrfOnce = false;
        return { ok: false, status: 403, json: async () => ({ error: 'CSRF token validation failed' }) };
      }
      const auth = authAs ? { cookie: authAs.cookie, 'X-CSRF-Token': authAs.csrf } : AUTH_HEADER;
      const res = await injectWebServer({
        method: init.method ?? 'GET',
        url,
        headers: { ...(init.headers ?? {}), ...auth },
        ...(init.body !== undefined ? { payload: init.body } : {}),
      });
      if (beforeReply) {
        const run = beforeReply;
        beforeReply = null;
        run();
      }
      return { ok: res.statusCode < 400, status: res.statusCode, json: async () => JSON.parse(res.body) };
    };
    // affectUI batch 1: the single-choice answer comes from <ui-approval-card> (answerChoice(key, qid, choiceId));
    // failures are error toasts (dashToast), not alert().
    sessionCache = { [KEY]: { key: KEY, pendingQuestion: form } };
    mcState = {};
    formPaints = 0;
    formShown = true;
    client = load<AnswerClient>(
      [
        'submitAllRecommended',
        'submitMultiChoice',
        'mcPost',
        'mcSend',
        'mcStateOf',
        'mcFormId',
        'decisionLines',
        'mcFormEl',
        'mcSettle',
        'mcOnChange',
        'mcKeepOwnWords',
        'mcOnSubmit',
        'mcAnswersIn',
        'mcSelectionsOf',
        'answerChoice',
        'askQuery',
        'answerNotTaken',
        'mcOwnWords',
        'acDrop',
        'acQuestionId',
        'acPost',
        'acRefusal',
        'stripRecommendedMarker',
      ],
      {
        fetch: fetchBridge,
        panelOpen: false,
        panelSessionKey: null,
        renderPanelQuestion: () => {},
        dashToast: (t: { title: string; tone?: string }, press?: () => void) => {
          if (t.tone === 'error') alerts.push(t.title);
          notices.push({ ...t, press });
          return `toast-${notices.length}`;
        },
        _refusedWords: refusedWords,
        copyToClipboard: async (text: string) => {
          copied.push(text);
          return true;
        },
        _acState: acState,
        refreshCard: () => {},
        MC_CUSTOM_ID: '\uC9C1\uC811\uC785\uB825',
        acRepaint: () => {},
        document: {
          querySelector: () => fakeNode(),
          querySelectorAll: () => [],
          // The panel's 입력 필요 holding this session's <ui-choice-form> (or not, formShown false).
          getElementById: (id: string) =>
            id === 'panel-question' && formShown
              ? { firstElementChild: { tagName: 'UI-CHOICE-FORM', getAttribute: () => KEY } }
              : null,
        },
        setTimeout: () => 0,
        console: { error() {}, warn() {} },
        _csrfToken: 'csrf-1',
        refreshCsrfToken: async () => {
          csrfRefreshes++;
        },
        _sessionCache: sessionCache,
        _mcState: mcState,
        renderMultiChoicePanel: () => {
          formPaints++;
        },
      },
    );
  });
  const single = {
    type: 'user_choice',
    question: 'devbox-a:main prod 배포',
    choices: [
      { id: '1', label: 'auto-deploy' },
      { id: '2', label: 'manual-deploy' },
    ],
  };
  function useSingle(): string {
    sessionCache[KEY].pendingQuestion = single;
    return client.acQuestionId(single);
  }

  afterEach(async () => {
    await stopWebServer();
  });

  // D3 E-15: the form is <ui-choice-form>; the page hands it the send's outcome.
  it("a send is the form's submitting state, then its summary (sent) — the push clears the question", async () => {
    dashboard.setDashboardMultiChoiceAnswerHandler(vi.fn().mockResolvedValue(undefined));
    const run = client.submitMultiChoice(KEY, SELECTIONS);
    expect(mcState[KEY]).toMatchObject({ sending: true });
    await run;
    expect(mcState[KEY]).toMatchObject({ sending: false, sent: true });
    expect(mcState[KEY].error).toBeFalsy();
    expect(formPaints).toBe(2);
    expect(alerts).toEqual([]);
  });

  it("a refusal is the form's error line (it stays usable); with the form off screen it is a toast", async () => {
    dashboard.setDashboardMultiChoiceAnswerHandler(
      vi.fn().mockRejectedValue(new Error('Session is not waiting for a choice')),
    );
    await client.submitMultiChoice(KEY, SELECTIONS);
    expect(mcState[KEY]).toMatchObject({ sending: false });
    expect(mcState[KEY].sent).toBeFalsy();
    expect(mcState[KEY].error).toBeTruthy();
    expect(alerts).toEqual([]);

    formShown = false;
    mcState[KEY].error = '';
    await client.submitMultiChoice(KEY, SELECTIONS);
    expect(alerts.length).toBe(1);
  });

  it('a second send while one is out (or after it landed) sends nothing', async () => {
    dashboard.setDashboardSubmitRecommendedHandler(vi.fn().mockResolvedValue(undefined));
    const a = client.submitAllRecommended(KEY);
    const b = client.submitAllRecommended(KEY);
    await Promise.all([a, b]);
    await client.submitAllRecommended(KEY);
    expect(requests.filter((r) => r.url.endsWith('/submit-recommended?ask='))).toHaveLength(1);
  });

  it('T1 — "추천대로 모두 선택" reaches the submit-recommended handler (no "❌ Bad Request")', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    dashboard.setDashboardSubmitRecommendedHandler(handler);

    await client.submitAllRecommended(KEY);

    expect(alerts).toEqual([]);
    // The viewer token names nobody: the answer runs as the owner (SSOT 2026-11-02 — a signed-in user is passed).
    expect(handler).toHaveBeenCalledWith(KEY, undefined);
    // A body-less POST must not claim a JSON body.
    const sent = requests.find((r) => r.url.endsWith('/submit-recommended?ask='));
    expect(sent?.body).toBeUndefined();
    expect(Object.keys(sent?.headers ?? {}).map((h) => h.toLowerCase())).not.toContain('content-type');
    expect(sent?.headers['X-CSRF-Token']).toBe('csrf-1');
  });

  it('T1 — "제출하기" (multi-choice form) reaches the multi-choice handler with every selection', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    dashboard.setDashboardMultiChoiceAnswerHandler(handler);

    await client.submitMultiChoice(KEY, SELECTIONS);

    expect(alerts).toEqual([]);
    expect(handler).toHaveBeenCalledWith(
      KEY,
      {
        q1: { choiceId: '1', label: 'a' },
        q2: { choiceId: '1', label: 'b' },
      },
      undefined, // the viewer token names nobody (SSOT 2026-11-02)
    );
  });

  it('T1 — a single-question choice button reaches the choice handler', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    dashboard.setDashboardChoiceAnswerHandler(handler);

    const st = await client.answerChoice(KEY, useSingle(), '2');

    expect(handler).toHaveBeenCalledWith(KEY, '2', 'manual-deploy', 'devbox-a:main prod 배포', undefined);
    expect(st).toMatchObject({ status: 'resolved', outcome: 'answered', choiceId: '2' });
  });

  // One turn may ask twice, also in the same words; a page that reads slowly may still show the one before.
  it.each([
    {
      name: 'single choice',
      question: single,
      run: () => client.answerChoice(KEY, client.acQuestionId(sessionCache[KEY].pendingQuestion), '1'),
      register: (h: any) => dashboard.setDashboardChoiceAnswerHandler(h),
    },
    {
      name: '제출하기',
      question: form,
      run: () => client.submitMultiChoice(KEY, SELECTIONS),
      register: (h: any) => dashboard.setDashboardMultiChoiceAnswerHandler(h),
    },
    {
      name: '추천대로 모두 선택',
      question: form,
      run: () => client.submitAllRecommended(KEY),
      register: (h: any) => dashboard.setDashboardSubmitRecommendedHandler(h),
    },
  ])('$name — an answer to a question the task no longer asks is refused, whatever is asked now', async (answer) => {
    const handler = vi.fn().mockResolvedValue(undefined);
    answer.register(handler);
    const at = { channelId: 'C1', threadTs: 't1', conversationId: 'c1', sessionId: 's1' };
    const session: any = { ...at, ownerId: 'U1', activityState: 'waiting', actionPanel: { questionTurnId: 'turn-1' } };
    dashboard.setDashboardSessionAccessor(() => new Map([[KEY, session]]) as any);
    const asks = (askRef?: string) => {
      session.actionPanel.pendingQuestion = { ...answer.question, askRef };
    };
    /** The page has read the board. */
    const read = async () => {
      const res = await injectWebServer({ method: 'GET', url: '/api/dashboard/sessions', headers: AUTH_HEADER });
      const card = Object.values(JSON.parse(res.body).board as Record<string, any[]>)
        .flat()
        .find(({ pendingQuestion }) => pendingQuestion);
      sessionCache[KEY] = { key: KEY, pendingQuestion: card.pendingQuestion };
    };
    // Asked by the build before this one: without a name.
    asks();
    await read();
    asks('second');
    await answer.run();
    expect(handler).not.toHaveBeenCalled();
    await read();
    asks('third');
    await answer.run();
    expect(handler).not.toHaveBeenCalled();
    // Answered elsewhere, and nothing is asked now.
    const { url, body } = requests[requests.length - 1];
    delete session.actionPanel.pendingQuestion;
    const send = async (to: string) => {
      const res = await injectWebServer({
        method: 'POST',
        url: to,
        headers: { ...AUTH_HEADER, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { payload: body } : {}),
      });
      return [res.statusCode, JSON.parse(res.body).error ?? ''];
    };
    expect(await send(url)).toEqual([409, expect.stringContaining('이미 답한')]);
    // A page of a build whose questions had no names says nothing of which it showed; twice named is not named.
    asks('third');
    const [route] = url.split('?');
    for (const old of [route, `${route}?ask=third&ask=second`]) {
      expect(await send(old)).toEqual([409, expect.stringContaining('새로고침')]);
    }
    expect(handler).not.toHaveBeenCalled();
    asks();
    expect(await send(route)).toEqual([200, '']);
    asks('third');
    await read();
    await answer.run();
    expect(handler).toHaveBeenCalledTimes(2);
  });

  const words = 'my own words '.repeat(30).trim();
  it.each([
    [
      'a pick',
      single,
      () => client.answerChoice(KEY, client.acQuestionId(sessionCache[KEY].pendingQuestion), '1'),
      undefined,
    ],
    [
      'own words',
      single,
      () => client.answerChoice(KEY, client.acQuestionId(sessionCache[KEY].pendingQuestion), '', words),
      words,
    ],
    ['the picks of a form', form, () => client.submitMultiChoice(KEY, SELECTIONS), undefined],
    [
      'own words in a form',
      form,
      () => {
        client.mcStateOf(sessionCache[KEY], sessionCache[KEY].pendingQuestion).answers = {
          q1: { choiceId: '1' },
          q2: { custom: words },
        };
        return client.submitMultiChoice(KEY, { ...SELECTIONS, q2: { choiceId: '직접입력', label: words } });
      },
      words,
    ],
  ])('%s, refused once the page shows the next question: the page says so, and keeps what was written', async (_name, question, answer, written) => {
    const asks = (askRef: string) => {
      const pendingQuestion = { ...question, askRef };
      const session = { ownerId: 'U1', activityState: 'waiting', actionPanel: { pendingQuestion } };
      dashboard.setDashboardSessionAccessor(() => new Map([[KEY, session]]) as any);
      return pendingQuestion;
    };
    sessionCache[KEY].pendingQuestion = asks('first');
    const next = asks('second');
    // The socket brings it before the refusal is back.
    beforeReply = () => {
      sessionCache[KEY].pendingQuestion = next;
      delete mcState[KEY];
    };
    await answer();
    expect(alerts).toEqual(['답이 전달되지 않았어요']);
    expect(acState[KEY]).toBeUndefined();
    expect(mcState[KEY]).toBeUndefined();
    const [notice] = notices;
    expect(notice.duration === 0).toBe(!!written);
    expect(Object.keys(refusedWords)).toEqual(written ? ['toast-1'] : []);
    notice.press?.();
    expect(copied).toEqual(written ? [written] : []);
  });

  // After a JWT rotation the first POST is refused 403; each answer button
  // refreshes the CSRF token and retries once. The retry is a request of its
  // own (separate header object), so it must reach the handler too.
  it.each([
    {
      name: '추천대로 모두 선택',
      run: () => client.submitAllRecommended(KEY),
      register: (h: any) => dashboard.setDashboardSubmitRecommendedHandler(h),
    },
    {
      name: '제출하기',
      run: () => client.submitMultiChoice(KEY, SELECTIONS),
      register: (h: any) => dashboard.setDashboardMultiChoiceAnswerHandler(h),
    },
    {
      name: 'single choice',
      run: () => client.answerChoice(KEY, useSingle(), '2'),
      register: (h: any) => dashboard.setDashboardChoiceAnswerHandler(h),
    },
  ])('T1 — $name retried after a stale-CSRF 403 still reaches its handler', async ({ run, register }) => {
    const handler = vi.fn().mockResolvedValue(undefined);
    register(handler);
    staleCsrfOnce = true;

    await run();

    expect(csrfRefreshes).toBe(1);
    expect(requests).toHaveLength(2);
    expect(alerts).toEqual([]);
    expect(handler).toHaveBeenCalledTimes(1);
    const retry = requests[1];
    expect(retry.headers['X-CSRF-Token']).toBe('csrf-1');
    const claimsJson = Object.keys(retry.headers).some((h) => h.toLowerCase() === 'content-type');
    expect(claimsJson).toBe(retry.body !== undefined);
  });
});
