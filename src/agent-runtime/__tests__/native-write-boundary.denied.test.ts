/**
 * RN-9 (#1540, review K8) — the write boundary may name places inside its roots that are still not written: a node
 * card working in its owner's real checkout writes the checkout, but never its git hooks or its git config — git runs
 * those outside any sandbox when the owner later uses the checkout himself. Commits, refs, objects and the index stay
 * writable.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createNativeWriteCheck } from '../policy/native-write-boundary';

const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-write-denied-')));
afterAll(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));
const REPO = path.join(SCRATCH, 'repo');
fs.mkdirSync(path.join(REPO, '.git', 'hooks'), { recursive: true });
fs.mkdirSync(path.join(REPO, '.git', 'refs', 'heads'), { recursive: true });
fs.writeFileSync(path.join(REPO, '.git', 'config'), '[core]\n');

const DENIED = [path.join(REPO, '.git', 'hooks'), path.join(REPO, '.git', 'config')];

describe('RN-9 — places inside the write roots that are not written (review K8)', () => {
  const check = createNativeWriteCheck([REPO], REPO, undefined, { denied: DENIED });

  it.each([
    ['a hook', path.join(REPO, '.git', 'hooks', 'pre-commit')],
    ['the hooks folder itself', path.join(REPO, '.git', 'hooks')],
    ['the git config', path.join(REPO, '.git', 'config')],
    ['a hook by a relative path', '.git/hooks/post-checkout'],
  ])('%s is refused', (_what, file) => {
    expect(check('Write', { file_path: file, content: 'x' })).toMatch(/git/);
  });

  it.each([
    ['a source file', path.join(REPO, 'src.ts')],
    ['a ref', path.join(REPO, '.git', 'refs', 'heads', 'feature')],
    ['the index', path.join(REPO, '.git', 'index')],
    ['a file named like the config elsewhere', path.join(REPO, 'docs', 'config')],
  ])('%s is still written', (_what, file) => {
    expect(check('Write', { file_path: file, content: 'x' })).toBeNull();
  });

  it('without `denied` nothing changes (golden)', () => {
    expect(createNativeWriteCheck([REPO], REPO)('Write', { file_path: DENIED[1], content: 'x' })).toBeNull();
  });
});
