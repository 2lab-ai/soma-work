/**
 * W13 (llmux account-lending trace T5) — the `auth` card's "내 구독 풀"
 * section: the viewer's own pools from `GET /llmux/me`, in walk order, each
 * subscription with its state, weekly remaining, reset and loan end, then the
 * last request llmux served for them. Read-only, overview only — the admin
 * card does not change. When there is nothing to show (not llmux, no key, a
 * daemon without the endpoint, an error) the section is left out and one plain
 * line says why.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerDisplayCatalog, translateText } from '@soma/common/i18n';
import { describe, expect, it } from 'vitest';
import type { AuthRuntimeState } from '../../../auth/auth-runtime';
import type { LlmuxMe, LlmuxStatus } from '../../../auth/llmux-client';
import { buildAuthCardBlocks, buildMyPoolsBlocks, type MyPoolsView, myPoolsDmText } from '../builder';

const CATALOG = join(__dirname, '..', '..', '..', '..', 'packages', 'common', 'src', 'i18n-catalog');
registerDisplayCatalog('en', JSON.parse(readFileSync(join(CATALOG, 'en-text.json'), 'utf8')));
const HANGUL = /[ㄱ-ㆎ가-힣]/;

const RUNTIME: AuthRuntimeState = {
  mode: 'llmux',
  llmux: { baseUrl: 'http://localhost:3456', apiKey: 'proxy-key-xyz1' },
};

const NOW_MS = 1_900_000_000_000;
const NOW = NOW_MS / 1000;

const STATUS: LlmuxStatus = {
  version: '0.3.0',
  uptime_secs: 60,
  port: 3456,
  current: 'claude-a',
  accounts: [{ name: 'claude-a', type: 'oauth', group: 'claude', status: 'active', order: 1 }],
};

/** T4 output for a non-admin key: own pool, a named pool, then `shared` (label `global`). */
const ME: LlmuxMe = {
  key: { id: 'k-1', name: 'Z' },
  order: [
    {
      pool: 'key:k-1',
      label: 'Z',
      mode: 'default',
      members: [
        {
          label: 'claude #1',
          group: 'claude',
          plan: 'max20',
          used: 0.25,
          resets_at: NOW + 2 * 86_400,
          state: 'active',
          current: true,
          until: NOW + 3_600,
        },
        {
          label: 'claude #2',
          group: 'claude',
          plan: null,
          used: null,
          resets_at: null,
          state: 'paused',
          current: false,
          until: null,
        },
        {
          label: 'codex #3',
          group: 'codex',
          plan: null,
          used: 1,
          resets_at: NOW + 5_400,
          state: 'spent',
          current: false,
          until: null,
        },
      ],
    },
    {
      pool: 'lent',
      label: 'lent',
      mode: 'round-robin',
      members: [
        {
          label: 'claude #1',
          group: 'claude',
          plan: 'pro',
          used: 0,
          resets_at: null,
          state: 'some new word',
          current: false,
          until: null,
        },
      ],
    },
    { pool: 'shared', label: 'global', mode: 'default', members: [] },
  ],
  last_served: { at: NOW - 30, group: 'claude', pool_label: 'Z', member: 'claude #2' },
};

function card(myPools: MyPoolsView | undefined, viewerMode: 'admin' | 'readonly' = 'readonly') {
  return buildAuthCardBlocks({
    runtime: RUNTIME,
    llmuxStatus: STATUS,
    viewerMode,
    nowMs: NOW_MS,
    canManage: true,
    ...(myPools ? { myPools } : {}),
  });
}

type TextBlock = { text?: { text?: string }; elements?: Array<{ type?: string; text?: unknown }> };

function texts(blocks: unknown[]): string[] {
  const out: string[] = [];
  for (const block of blocks as TextBlock[]) {
    if (block.text?.text) out.push(String(block.text.text));
    for (const el of block.elements ?? []) if (el.type === 'mrkdwn') out.push(String(el.text));
  }
  return out;
}

describe('auth card — 내 구독 풀 (T5)', () => {
  it('renders the pools in walk order with each subscription, then the last served request', () => {
    const blocks = buildMyPoolsBlocks({ kind: 'ok', me: ME }, NOW_MS);
    const all = texts(blocks).join('\n');

    // Walk order: the key's own pool, the named pool, then global — label and mode each.
    const own = all.indexOf('*1. Z*');
    const named = all.indexOf('*2. lent*');
    const global = all.indexOf('*3. global*');
    expect(own).toBeGreaterThan(-1);
    expect(named).toBeGreaterThan(own);
    expect(global).toBeGreaterThan(named);
    expect(all).toContain('*1. Z* · 방식 default · 구독 3개');
    expect(all).toContain('*2. lent* · 방식 round-robin · 구독 1개');
    expect(all).toContain('*3. global* · 방식 default · 구독 없음');

    const lines = all.split('\n');
    const line = (label: string, pool: number) =>
      lines.filter((l) => l.includes(`*${label}*`))[pool] ?? `<no line for ${label}>`;
    // The current subscription: marker, plan, state, remaining = 1 − used, reset in, loan end.
    expect(line('claude #1', 0)).toBe(
      `▶ *claude #1* (max20) · 사용 중 · 남은 75% · 리셋 2d 0h 후 · 대여 기한 <!date^${NOW + 3_600}^{date_short_pretty} {time}|2030-03-17 18:46:40 UTC>`,
    );
    // No reading → no remaining, no reset; no plan, no loan.
    expect(line('claude #2', 0)).toBe('• *claude #2* · 일시정지 · 남은 양 미제공');
    expect(line('codex #3', 0)).toBe('• *codex #3* · 주간 소진 · 남은 0% · 리셋 1h 30m 후');
    // An unknown state word is shown as llmux wrote it.
    expect(line('claude #1', 1)).toBe('• *claude #1* (pro) · some new word · 남은 100%');

    expect(all).toContain(`마지막 처리: Z · claude #2 · <!date^${NOW - 30}^{ago}|`);
    expect(all).toContain('▶ 지금 쓰는 구독');
  });

  it('says so when nothing has been served yet, and when the serving subscription left the pool', () => {
    const none = texts(buildMyPoolsBlocks({ kind: 'ok', me: { ...ME, last_served: null } }, NOW_MS)).join('\n');
    expect(none).toContain('마지막 처리: 아직 없음');
    const left = texts(
      buildMyPoolsBlocks(
        { kind: 'ok', me: { ...ME, last_served: { at: NOW - 30, group: 'claude', pool_label: 'Z', member: null } } },
        NOW_MS,
      ),
    ).join('\n');
    expect(left).toContain('마지막 처리: Z · 풀에서 빠진 구독 · ');
  });

  it("a served pool that left the key's order (pool_label null) reads as such, never as the text null", () => {
    const me: LlmuxMe = { ...ME, last_served: { at: NOW - 30, group: 'claude', pool_label: null, member: null } };
    const card = texts(buildMyPoolsBlocks({ kind: 'ok', me }, NOW_MS)).join('\n');
    const dm = myPoolsDmText({ kind: 'ok', me }, NOW_MS);
    for (const text of [card, dm]) {
      expect(text).toContain('마지막 처리: 지금 순서에 없는 풀 · 풀에서 빠진 구독 · ');
      expect(text).not.toContain('null');
    }
  });

  it('the DM summary is capped like the card: 6 pools, then one "…외 N개 풀" line', () => {
    const pools = Array.from({ length: 8 }, (_, i) => ({
      pool: `p${i + 1}`,
      label: `pool-${i + 1}`,
      mode: 'default',
      members: [],
    }));
    const dm = myPoolsDmText({ kind: 'ok', me: { ...ME, order: pools } }, NOW_MS);
    for (let i = 1; i <= 6; i++) expect(dm).toContain(`*${i}. pool-${i}*`);
    expect(dm).not.toContain('pool-7');
    expect(dm).not.toContain('pool-8');
    expect(dm).toContain('…외 2개 풀');
    const card = texts(buildMyPoolsBlocks({ kind: 'ok', me: { ...ME, order: pools } }, NOW_MS)).join('\n');
    expect(card).toContain('…외 2개 풀');
    expect(card).not.toContain('pool-7');
  });

  it('times a Date cannot hold are left out instead of throwing', () => {
    const far = 1e13;
    const me: LlmuxMe = {
      ...ME,
      order: [
        {
          ...ME.order[0],
          members: [{ ...ME.order[0].members[0], resets_at: far, until: far }],
        },
      ],
      last_served: { at: far, group: 'claude', pool_label: 'Z', member: 'claude #1' },
    };
    const all = texts(buildMyPoolsBlocks({ kind: 'ok', me }, NOW_MS)).join('\n');
    expect(all).toContain('▶ *claude #1* (max20) · 사용 중 · 남은 75%\n');
    expect(all).not.toContain('<!date^');
    expect(all).toContain('마지막 처리: Z · claude #1');
    expect(() => myPoolsDmText({ kind: 'ok', me }, NOW_MS)).not.toThrow();
  });

  it('keeps upstream labels from turning into Slack markup', () => {
    const me: LlmuxMe = {
      ...ME,
      order: [{ ...ME.order[0], label: '<!channel> *x*' }],
      last_served: null,
    };
    const all = texts(buildMyPoolsBlocks({ kind: 'ok', me }, NOW_MS)).join('\n');
    expect(all).not.toContain('<!channel>');
    expect(all).toContain('&lt;!channel&gt;');
  });

  it('the overview card carries the section; the admin card is unchanged by it', () => {
    const overview = texts(card({ kind: 'ok', me: ME })).join('\n');
    expect(overview).toContain('*내 구독 풀*');
    expect(overview).toContain('*1. Z*');
    expect(card({ kind: 'ok', me: ME }, 'admin')).toEqual(card(undefined, 'admin'));
    expect(card({ kind: 'unsupported' }, 'admin')).toEqual(card(undefined, 'admin'));
  });

  it.each([
    ['not-llmux', 'llmux 모드가 아니어서 내 구독 풀을 표시하지 않습니다.'],
    ['no-key', '아직 llmux 키가 없습니다 — 첫 작업 때 발급됩니다.'],
    ['dm-only', '내 구독 풀은 봇과의 DM에서 `auth`로 볼 수 있습니다.'],
    ['unsupported', '이 llmux는 풀 보기를 지원하지 않습니다.'],
    ['rejected', 'llmux가 내 키를 받지 않아(폐기·정지·교체) 구독 풀을 표시하지 않습니다.'],
    ['error', '구독 풀을 불러오지 못했습니다.'],
  ] as const)('%s: the section is left out with one plain line saying why', (kind, reason) => {
    const blocks = card({ kind });
    const all = texts(blocks);
    expect(all.join('\n')).not.toContain('내 구독 풀*');
    expect(all.filter((t) => t === reason)).toHaveLength(1);
    expect(buildMyPoolsBlocks({ kind }, NOW_MS)).toEqual([
      { type: 'context', elements: [{ type: 'mrkdwn', text: reason }] },
    ]);
    expect(myPoolsDmText({ kind }, NOW_MS)).toBe(reason);
  });

  it('no view → no section and no line (callers that do not ask keep the card as it was)', () => {
    const before = card(undefined);
    expect(texts(before).join('\n')).not.toMatch(/구독 풀/);
  });

  it('the DM summary is the same rows as plain text', () => {
    const dm = myPoolsDmText({ kind: 'ok', me: ME }, NOW_MS);
    const cardText = texts(buildMyPoolsBlocks({ kind: 'ok', me: ME }, NOW_MS));
    for (const chunk of cardText) expect(dm).toContain(chunk);
  });

  it('reads in English with the catalog — no Korean left', () => {
    const rendered = [
      myPoolsDmText({ kind: 'ok', me: ME }, NOW_MS),
      myPoolsDmText({ kind: 'ok', me: { ...ME, last_served: null } }, NOW_MS),
      myPoolsDmText(
        { kind: 'ok', me: { ...ME, last_served: { at: NOW - 30, group: 'claude', pool_label: null, member: null } } },
        NOW_MS,
      ),
      myPoolsDmText(
        { kind: 'ok', me: { ...ME, last_served: { at: NOW - 30, group: 'claude', pool_label: 'Z', member: null } } },
        NOW_MS,
      ),
      ...(['not-llmux', 'no-key', 'unsupported', 'rejected', 'error', 'dm-only'] as const).map((kind) =>
        myPoolsDmText({ kind }, NOW_MS),
      ),
    ];
    for (const text of rendered) {
      const english = translateText(text, 'en');
      expect(english, english).not.toMatch(HANGUL);
    }
  });
});
