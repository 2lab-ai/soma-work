/**
 * V4c.3 (#1533, RN-4c, R21): what a node card cannot do yet is said, not silently broken — one list of those features
 * and one sentence for them, which the dashboard routes and the Slack commands answer with.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { registerDisplayCatalog, translateText } from '@soma/common/i18n';
import { describe, expect, it } from 'vitest';
import {
  NODE_CARD_UNSUPPORTED,
  NODE_CARD_UNSUPPORTED_TEXT,
  type NodeCardFeature,
  nodeCardUnsupported,
} from '../node-placement';

const NODE_CARD = { nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' } };

describe('features a node card does not have yet (R21)', () => {
  it('each names the step that brings it — and only what has a surface here that would break (review R1 of #1553)', () => {
    // Re-summarizing a turn reads the main host's own record, which a node card's turns are in too: it works. Picking
    // an existing checkout has no surface yet (RN-9 brings it). Neither is listed. The processes (view, pause, resume)
    // come from the card's node since RN-6 (#1537), and the code changes, PR links and file view since RN-7 (#1538), on
    // a host with both remote-node switches on; with one off (no node process source, no node reads) they are still
    // answered with this sentence, as before — so both entries stay. The context rollback reads the node's proven
    // conversation mirror since RN-8b (#1626) on such a host; with no mirror it is still this sentence — it stays too.
    expect(Object.keys(NODE_CARD_UNSUPPORTED).sort()).toEqual(['code-changes', 'processes', 'rollback'].sort());
    for (const feature of Object.values(NODE_CARD_UNSUPPORTED)) expect(feature.by).toMatch(/^RN-\d+$/);
  });

  it('a node card is answered with the one sentence and the feature; any other card with nothing', () => {
    const text = nodeCardUnsupported(NODE_CARD, 'code-changes');
    expect(text).toContain(NODE_CARD_UNSUPPORTED_TEXT);
    expect(text).toContain('노드 카드에서는 아직 지원 안 함');
    expect(text).toBe(NODE_CARD_UNSUPPORTED['code-changes'].text);
    expect(nodeCardUnsupported({}, 'code-changes')).toBeUndefined();
    expect(nodeCardUnsupported(undefined, 'rollback')).toBeUndefined();
  });

  it('every answer reads in English too — the dashboard’s 409, the Slack reply, the tabs’ own fallback (review R1 of #1553)', () => {
    const hangul = /[ㄱ-ㆎ가-힣]/;
    const catalog = (name: string) =>
      JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '..', '..', '..', 'packages', 'common', 'src', 'i18n-catalog', name),
          'utf8',
        ),
      ) as Record<string, string>;
    registerDisplayCatalog('en', catalog('en-text.json'));
    for (const feature of Object.keys(NODE_CARD_UNSUPPORTED) as NodeCardFeature[]) {
      const text = nodeCardUnsupported(NODE_CARD, feature) as string;
      const en = translateText(text, 'en');
      expect(en, text).not.toMatch(hangul);
      expect(en).toContain(NODE_CARD_UNSUPPORTED[feature].by);
    }
    const slack = translateText(`💡 ${nodeCardUnsupported(NODE_CARD, 'rollback')}`, 'en');
    expect(slack).not.toMatch(hangul);
    // The dashboard's tabs say it themselves when the server gave no sentence: the page catalog has that literal.
    const page = catalog('en-page.json');
    expect(page[NODE_CARD_UNSUPPORTED_TEXT]).toBeTruthy();
    expect(page[NODE_CARD_UNSUPPORTED_TEXT]).not.toMatch(hangul);
  });
});
