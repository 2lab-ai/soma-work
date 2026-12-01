/**
 * #1533 (RN-4c) — what a spawn frame carries of the node profile: the turn's folder relative to the node's work root
 * (no node path on the wire, so a main side whose HOME is spelled like the node's sends nothing it would refuse), the
 * plugin bundles by content hash, the uploads the folder gets — and the node's `profile-read` call for their bytes.
 */
import { describe, expect, it } from 'vitest';
import { decodeFrame, FrameProtocolError, isNodeRelativePath, MAX_PROFILE_FILE_BYTES } from '../frames';

const HASH = 'a'.repeat(64);
const spawn = (extra: Record<string, unknown>) =>
  JSON.stringify({ type: 'spawn', cwd: 'session-1', args: [], env: {}, cliVersion: '2.0.0', turnId: 't1', ...extra });

describe('the node profile on the wire', () => {
  it('a spawn frame may carry its profile: plugin bundles by hash, uploads by id with a relative place and size', () => {
    const profile = { plugins: [HASH], uploads: [{ id: 'upload_0001', path: 'uploads/a.png', size: 3 }] };
    expect(decodeFrame(spawn({ profile }))).toMatchObject({ type: 'spawn', cwd: 'session-1', profile });
    expect(decodeFrame(spawn({ profile: { plugins: [], uploads: [] } }))).toMatchObject({
      profile: { plugins: [], uploads: [] },
    });
  });

  it('review R1 of #1553: the profile may name bundles of it whose MCP servers stay off (`noMcp`, a subset)', () => {
    const profile = { plugins: [HASH, 'b'.repeat(64)], uploads: [], noMcp: ['b'.repeat(64)] };
    expect(decodeFrame(spawn({ profile }))).toMatchObject({ profile });
  });

  it.each([
    ['a plugin that is not a hash', { plugins: ['abc'], uploads: [] }],
    ['the same plugin twice', { plugins: [HASH, HASH], uploads: [] }],
    ['an extra field', { plugins: [], uploads: [], dir: '/x' }],
    ['noMcp naming a bundle it does not carry', { plugins: [HASH], uploads: [], noMcp: ['b'.repeat(64)] }],
    ['noMcp naming a bundle twice', { plugins: [HASH], uploads: [], noMcp: [HASH, HASH] }],
    ['noMcp that is not a list', { plugins: [HASH], uploads: [], noMcp: HASH }],
    ['an upload out of the folder', { plugins: [], uploads: [{ id: 'upload_0001', path: '../x', size: 1 }] }],
    ['an absolute upload path', { plugins: [], uploads: [{ id: 'upload_0001', path: '/etc/x', size: 1 }] }],
    [
      'an upload over the cap',
      { plugins: [], uploads: [{ id: 'upload_0001', path: 'a', size: MAX_PROFILE_FILE_BYTES + 1 }] },
    ],
    ['a bad upload id', { plugins: [], uploads: [{ id: 'x', path: 'a', size: 1 }] }],
    [
      'two uploads to one place',
      {
        plugins: [],
        uploads: [
          { id: 'upload_0001', path: 'a', size: 1 },
          { id: 'upload_0002', path: 'a', size: 1 },
        ],
      },
    ],
  ])('a profile with %s is refused', (_label, profile) => {
    expect(() => decodeFrame(spawn({ profile }))).toThrow(FrameProtocolError);
  });

  it('a folder relative to the work root is one that stays in it', () => {
    for (const ok of ['session-1', 'a/b', 'C1-1700000000.0001']) expect(isNodeRelativePath(ok), ok).toBe(true);
    for (const bad of ['', '.', '..', '../x', 'a/../../x', '/abs', 'a//b', 'a/./b', 'a\nb', 'a\0b', 'a\\b']) {
      expect(isNodeRelativePath(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('the node asks the main side for a piece of a bundle or an upload with profile-read', () => {
    const call = {
      ch: 'rpc',
      type: 'call',
      id: 1,
      method: 'profile-read',
      token: 'swtt_x',
      params: { kind: 'plugin', id: HASH, offset: '0', length: '65536' },
    };
    expect(decodeFrame(JSON.stringify(call))).toEqual(call);
  });
});
