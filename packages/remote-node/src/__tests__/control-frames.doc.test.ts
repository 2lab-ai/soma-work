/**
 * `.prd/42` §3 shows the control frames as a table, and the wire-shape decision (consult of 2026-11-30, C1) requires
 * it to match `control-frames.ts` character for character: the table is generated from the decoder's own field list
 * and sender map, and this test holds the document to it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTROL_FRAME_FIELDS, CONTROL_FRAME_SENDER, controlFrameTable } from '../control-frames';

const DOC = path.join(__dirname, '..', '..', '..', '..', '.prd', '42-remote-node-architecture.md');

describe('the control frame table in .prd/42 §3', () => {
  it('is the table the code generates, character for character', () => {
    const text = fs.readFileSync(DOC, 'utf8');
    const match = text.match(/<!-- control-frames:begin -->\n([\s\S]*?)\n<!-- control-frames:end -->/);
    expect(match, 'the table markers in .prd/42 §3').not.toBeNull();
    expect(match?.[1]).toBe(controlFrameTable());
  });

  it('lists every frame the decoder knows, with its sender', () => {
    expect(Object.keys(CONTROL_FRAME_FIELDS).sort()).toEqual(Object.keys(CONTROL_FRAME_SENDER).sort());
    for (const type of Object.keys(CONTROL_FRAME_SENDER)) expect(controlFrameTable()).toContain(`| \`${type}\` |`);
  });
});
