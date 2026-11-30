/**
 * V4c.3 (#1533, RN-4c, R21): what a node card cannot do yet is said, not silently broken — one list of those features
 * and one sentence for them, which the dashboard routes and the Slack commands answer with.
 */
import { describe, expect, it } from 'vitest';
import { NODE_CARD_UNSUPPORTED, NODE_CARD_UNSUPPORTED_TEXT, nodeCardUnsupported } from '../node-placement';

const NODE_CARD = { nodePlacement: { nodeId: 'node_a', workDir: '/Users/o/soma-work/s1' } };

describe('features a node card does not have yet (R21)', () => {
  it('each names the step that brings it', () => {
    expect(Object.keys(NODE_CARD_UNSUPPORTED).sort()).toEqual(
      ['checkout', 'code-changes', 'processes', 'rollback', 'summary'].sort(),
    );
    for (const feature of Object.values(NODE_CARD_UNSUPPORTED)) expect(feature.by).toMatch(/^RN-\d+$/);
  });

  it('a node card is answered with the one sentence and the feature; any other card with nothing', () => {
    const text = nodeCardUnsupported(NODE_CARD, 'processes');
    expect(text).toContain(NODE_CARD_UNSUPPORTED_TEXT);
    expect(text).toContain('노드 카드에서는 아직 지원 안 함');
    expect(text).toContain(NODE_CARD_UNSUPPORTED.processes.label);
    expect(nodeCardUnsupported({}, 'processes')).toBeUndefined();
    expect(nodeCardUnsupported(undefined, 'rollback')).toBeUndefined();
  });
});
