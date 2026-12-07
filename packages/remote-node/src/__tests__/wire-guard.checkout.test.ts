/**
 * RN-9 (#1540, D6-c) — a spawn frame's `checkout {root, path}` are node paths: the owner's checkout outside the node's
 * work root, which the node confirmed as real paths. They are inspected like every other place of the frame — a
 * main-side credential value or a `file:` URI in them refuses the frame — but never taken for a main path, however the
 * main side's HOME is spelled (the owner's Mac and the main host may share a user name). Every other place keeps the
 * main-path rule: the checkout's spelling there is still refused.
 */
import { describe, expect, it } from 'vitest';
import { inspectSpawnFrame } from '../wire-guard';

const MAIN_HOME = '/Users/me';
const checkout = { root: '/Users/me/src', path: '/Users/me/src/soma-work' };
const frame = { cwd: 'session-1', args: ['--output-format', 'stream-json'], env: {}, checkout };

describe('RN-9 — the wire guard and the chosen checkout', () => {
  it('the checkout fields are node paths: no main-path finding, the main HOME spelled the same', () => {
    expect(inspectSpawnFrame(frame, { mainPaths: [MAIN_HOME] })).toEqual([]);
  });

  it('…while the same spelling anywhere else in the frame is still a main path', () => {
    expect(inspectSpawnFrame({ ...frame, args: ['--add-dir', checkout.path] }, { mainPaths: [MAIN_HOME] })).toEqual([
      'args[1]: a main-side path',
    ]);
    expect(inspectSpawnFrame({ ...frame, cwd: checkout.path }, { mainPaths: [MAIN_HOME] })).toEqual([
      'cwd: a main-side path',
    ]);
  });

  it('a main-side credential value or a file URI in a checkout field refuses the frame', () => {
    const secret = 'sk-ant-secret-value-123456';
    expect(
      inspectSpawnFrame(
        { ...frame, checkout: { root: checkout.root, path: `${checkout.root}/${secret}` } },
        { secretValues: [secret] },
      ),
    ).toEqual(['checkout.path: a main-side credential value']);
    expect(inspectSpawnFrame({ ...frame, checkout: { root: 'file:///Users/me', path: 'file:///Users/me/x' } })).toEqual(
      ['checkout.root: a file URI', 'checkout.path: a file URI'],
    );
  });
});
