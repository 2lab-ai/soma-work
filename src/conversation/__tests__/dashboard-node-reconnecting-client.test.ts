/**
 * RN-10b (#1676) — a node card whose turn lost its connection to the node says "노드 재연결 중…" (since when) on its
 * face while the resume window runs, instead of a plain running card. Run from the shipped template (the harness of
 * dashboard-safeguard-client.test.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { viewerScope } from '../__fixtures__/viewer-scope';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function assertUnique(name: string) {
  const re = new RegExp(`^(?:async function|function|var|let|const) ${name}\\b`, 'gm');
  const n = (TEMPLATE.match(re) ?? []).length;
  if (n > 1) throw new Error(`client ${name} is declared ${n} times`);
}
function clientFn(name: string): string {
  assertUnique(name);
  const plain = TEMPLATE.indexOf(`\nfunction ${name}(`);
  const start = plain >= 0 ? plain : TEMPLATE.indexOf(`\nasync function ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function clientVar(name: string): string {
  assertUnique(name);
  const m = TEMPLATE.match(new RegExp(`^(var ${name} = .*?;)(?:\\s*//.*)?$`, 'm'));
  if (!m) throw new Error(`client var ${name} not found`);
  return cook(m[1]);
}
const PAGE_STRINGS = new Function(
  `${cook(TEMPLATE.slice(TEMPLATE.indexOf('var STRINGS = {'), TEMPLATE.indexOf('\n};\n', TEMPLATE.indexOf('var STRINGS = {')) + 3))}\nreturn STRINGS;`,
)();
function load<T>(fns: string[], vars: string[], inject: Record<string, unknown> = {}): T {
  ({ fns, inject } = viewerScope(fns, inject));
  inject = { STRINGS: PAGE_STRINGS, ...inject };
  const names = Object.keys(inject);
  const body = `${vars.map(clientVar).join('\n')}\n${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

const CARD_ENV = {
  dhShow: () => true,
  dhTruncate: () => null,
  currentUserId: 'U1',
  _ownerIndex: null,
  SELF_INSTANCE_NAME: 'inst',
};
const CARD_OF_FNS = [
  'toNum',
  'formatTokens',
  'formatTaskTime',
  'permissionSummary',
  'cardSummary',
  'pendingAutoResume',
  'pendingQueueWait',
  'autoResumeLabel',
  'queueWaitLabel',
  'cardCurrentTask',
  'cardTaskRow',
  'agentStatusOf',
  'agentCounts',
  'agentDotOf',
  'cardTotalTokens',
  'ctxLevel',
  'ctxPercent',
  'cardCtxTitle',
  'cardPrMetric',
  'cardLinksFace',
  'cardRepoOf',
  'cardChannelOf',
  '_hashStr',
  'ownerBadgeHue',
  'isSiblingSession',
  'cardOf',
];
const CARD_OF_VARS = [
  'PR_STATE_LABEL',
  'CARD_LINK_KIND',
  'CARD_LINK_TONES',
  'PR_STATE_TONE',
  'AGENT_STATUS_LABEL',
  'OWNER_BADGE_HUES',
];
function card(over: Record<string, unknown> = {}) {
  return {
    key: 'inst::C1:t1',
    displayHeadline: 'task',
    title: 'task',
    ownerId: 'U1',
    ownerName: 'Z',
    activityState: 'working',
    lastActivity: '2026-12-21T04:00:30.000Z',
    activeLegStartedAtMs: 1_000,
    ...over,
  };
}

describe('RN-10b — a node card reconnecting to its node', () => {
  const face = load<{ cardOf: (s: unknown, col: string) => Record<string, unknown> }>(
    CARD_OF_FNS,
    CARD_OF_VARS,
    CARD_ENV,
  );

  it('says 노드 재연결 중… since the drop, while its turn runs', () => {
    const c = face.cardOf(card({ nodeReconnecting: { since: 5_000 } }), 'working');
    expect(c.status).toBe('running');
    expect(c.statusText).toBe('노드 재연결 중…');
    expect(c.since).toBe(5_000);
  });

  it('a running card without it is the plain running card', () => {
    const c = face.cardOf(card(), 'working');
    expect(c.statusText).toBeUndefined();
    expect(c.since).toBe(1_000);
  });
});
