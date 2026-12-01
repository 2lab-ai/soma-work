/**
 * #1535 (RN-3, V3.1) — the 대기큐 card's 내 맥에서 실행 button (client half): an entry the server says may run on its
 * owner's node (`nodes`, only with both switches on) gets the button for its owner — disabled while the node is offline;
 * someone else viewing it (an admin included) sees no button; an entry without `nodes` is drawn as before (golden).
 * Executes the shipped client code, cut out of renderDashboardPage()'s template literal.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DASHBOARD_TS = readFileSync(join(__dirname, '..', 'dashboard.ts'), 'utf-8');
const TEMPLATE = DASHBOARD_TS.slice(DASHBOARD_TS.indexOf('function renderDashboardPage('));

function cook(fragment: string): string {
  if (fragment.includes('`') || fragment.includes('${')) throw new Error('fragment is not a plain template slice');
  return new Function(`return \`${fragment}\`;`)() as string;
}
function clientFn(name: string): string {
  const start = TEMPLATE.indexOf(`\nfunction ${name}(`);
  if (start < 0) throw new Error(`client function ${name} not found`);
  const end = TEMPLATE.indexOf('\n}\n', start);
  return cook(TEMPLATE.slice(start + 1, end + 2));
}
function load<T>(fns: string[], inject: Record<string, unknown> = {}): T {
  const names = Object.keys(inject);
  const body = `${fns.map(clientFn).join('\n')}\nreturn { ${fns.join(', ')} };`;
  return new Function(...names, body)(...names.map((n) => inject[n])) as T;
}

const item = (over: Record<string, unknown> = {}) => ({
  key: 'C1:t2',
  entryId: 'q1',
  ownerId: 'U1',
  ownerName: 'Zed',
  channelId: 'C1',
  threadTs: 't2',
  kind: 'request',
  state: 'waiting',
  position: 1,
  preview: '두 번째 일',
  enqueuedAt: 1000,
  limit: 1,
  running: [{ key: 'C1:t1', title: '첫 일' }],
  ...over,
});

const ownerView = load<any>(['uqCardOf', 'uqCardKey', 'uqSibling'], {
  SELF_INSTANCE_NAME: 'dev',
  currentUserId: 'U1',
  viewerOwns: (s: { ownerId?: string }) => s.ownerId === 'U1',
  viewerCanManage: () => true,
});
const otherView = load<any>(['uqCardOf', 'uqCardKey', 'uqSibling'], {
  SELF_INSTANCE_NAME: 'dev',
  currentUserId: 'U1',
  viewerOwns: () => false,
  viewerCanManage: () => true,
});

describe('uqCardOf — 내 맥에서 실행', () => {
  it('the owner gets the button for their online node', () => {
    const card = ownerView.uqCardOf(item({ nodes: [{ id: 'node_mine', name: 'owner-mac', online: true }] }));
    const action = (card.actions || []).find((a: { id: string }) => a.id === 'uq-node:node_mine');
    expect(action).toMatchObject({ label: '내 맥에서 실행' });
    expect(action.disabled).toBeFalsy();
  });

  it('an offline node: the button says why it cannot', () => {
    const card = ownerView.uqCardOf(item({ nodes: [{ id: 'node_mine', name: 'owner-mac', online: false }] }));
    const action = (card.actions || []).find((a: { id: string }) => a.id === 'uq-node:node_mine');
    expect(String(action.disabled)).toContain('오프라인');
  });

  it('two nodes: one button each, named', () => {
    const card = ownerView.uqCardOf(
      item({
        nodes: [
          { id: 'node_a', name: 'owner-mac', online: true },
          { id: 'node_b', name: 'owner-mini', online: true },
        ],
      }),
    );
    const labels = (card.actions || [])
      .filter((a: { id: string }) => a.id.startsWith('uq-node:'))
      .map((a: { label: string }) => a.label);
    expect(labels).toEqual(['내 맥에서 실행 · owner-mac', '내 맥에서 실행 · owner-mini']);
  });

  it('someone else viewing the entry (an admin included) sees no button; no nodes = as before', () => {
    const theirs = otherView.uqCardOf(item({ nodes: [{ id: 'node_mine', name: 'owner-mac', online: true }] }));
    expect((theirs.actions || []).some((a: { id: string }) => a.id.startsWith('uq-node:'))).toBe(false);
    const plain = ownerView.uqCardOf(item());
    expect(plain.actions).toEqual([{ id: 'uq-cancel', label: '대기 취소', disabled: false }]);
  });
});
