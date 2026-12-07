/**
 * RN-9 (#1540, D6-c) — a spawn in a chosen checkout names node paths: its `cwd` (the owner's checkout, outside the
 * node's work root) and `checkout.root`, which the node confirmed as real paths. They are inspected like every other
 * place of the frame — a main-side credential value or a `file:` URI in them refuses the frame — but never taken for a
 * main path, however the main side's HOME is spelled (the owner's Mac and the main host may share a user name). Review
 * K6: that exemption is for the checkout the placement approved, handed to the guard on its own (`checkout`) — the
 * frame's `cwd` and `checkout.root` must be exactly it; a frame naming any other folder (a sibling repository) is a
 * main path again and is named. Every other place keeps the main-path rule: the checkout's spelling there is still
 * refused, and so is a `cwd` of a frame without a checkout.
 */
import { describe, expect, it } from 'vitest';
import { inspectSpawnFrame } from '../wire-guard';

const MAIN_HOME = '/Users/me';
const ROOT = '/Users/me/src';
const REPO = '/Users/me/src/soma-work';
const APPROVED = { root: ROOT, path: REPO };
const frame = {
  cwd: REPO,
  args: ['--output-format', 'stream-json'],
  env: {},
  checkout: { root: ROOT, cardFolder: 'session-1' },
};

describe('RN-9 — the wire guard and the chosen checkout', () => {
  it('the approved checkout (cwd) and its root are node paths: no main-path finding, the main HOME spelled the same', () => {
    expect(inspectSpawnFrame(frame, { mainPaths: [MAIN_HOME], checkout: APPROVED })).toEqual([]);
  });

  it('review K6: without the approved checkout handed in, nothing is exempt', () => {
    expect(inspectSpawnFrame(frame, { mainPaths: [MAIN_HOME] })).toEqual([
      'cwd: a main-side path',
      'checkout.root: a main-side path',
    ]);
  });

  it('review K6: a frame naming a sibling repository (in the same root) is not the approved checkout', () => {
    const sibling = { ...frame, cwd: '/Users/me/src/other' };
    expect(inspectSpawnFrame(sibling, { mainPaths: [MAIN_HOME], checkout: APPROVED })).toEqual([
      'cwd: a main-side path',
      'checkout.root: a main-side path',
      'checkout: cwd is not the approved checkout',
    ]);
    const otherRoot = { ...frame, checkout: { root: '/Users/me', cardFolder: 'session-1' } };
    expect(inspectSpawnFrame(otherRoot, { mainPaths: [MAIN_HOME], checkout: APPROVED })).toContain(
      'checkout: cwd is not the approved checkout',
    );
  });

  it('…while the same spelling anywhere else, or as the cwd of a frame without a checkout, is still a main path', () => {
    expect(
      inspectSpawnFrame({ ...frame, args: ['--add-dir', REPO] }, { mainPaths: [MAIN_HOME], checkout: APPROVED }),
    ).toEqual(['args[1]: a main-side path']);
    const { checkout: _none, ...plain } = frame;
    expect(inspectSpawnFrame(plain, { mainPaths: [MAIN_HOME], checkout: APPROVED })).toEqual(['cwd: a main-side path']);
  });

  it('review P3-4: a cwd that is not inside checkout.root gets no exemption (and is named)', () => {
    const outside = { ...frame, cwd: '/Users/me/.ssh' };
    expect(inspectSpawnFrame(outside, { mainPaths: [MAIN_HOME] })).toEqual([
      'cwd: a main-side path',
      'checkout.root: a main-side path',
      'checkout: cwd is not a checkout inside checkout.root',
    ]);
  });

  it('a main-side credential value or a file URI in a checkout field refuses the frame', () => {
    const secret = 'sk-ant-secret-value-123456';
    expect(
      inspectSpawnFrame(
        { ...frame, cwd: `${ROOT}/${secret}` },
        { secretValues: [secret], checkout: { root: ROOT, path: `${ROOT}/${secret}` } },
      ),
    ).toEqual(['cwd: a main-side credential value']);
    expect(
      inspectSpawnFrame({
        ...frame,
        cwd: 'file:///Users/me/x',
        checkout: { root: 'file:///Users/me', cardFolder: 's' },
      }),
    ).toEqual(['cwd: a file URI', 'checkout.root: a file URI', 'checkout: cwd is not a checkout inside checkout.root']);
  });
});
