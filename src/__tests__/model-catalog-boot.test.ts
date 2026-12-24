/** bootModelCatalog — the llmux model catalog is wired and fetched at boot, and an llmux that is down never blocks it. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { modelCatalog } from '../model-catalog';
import { bootModelCatalog } from '../model-catalog-boot';

const GROK = {
  id: 'grok-4.5',
  aliases: ['grok'],
  name: 'Grok 4.5',
  efforts: ['low', 'medium', 'high'],
  max_context: 500_000,
  group: 'grok',
};

let tmpDir: string;

beforeEach(() => {
  modelCatalog.__testReset();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-boot-'));
  modelCatalog.setSnapshotPathForTests(path.join(tmpDir, 'model-catalog.json'));
});

afterEach(() => {
  modelCatalog.setSnapshotPathForTests(null);
  modelCatalog.__testReset();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('bootModelCatalog', () => {
  it('fetches the catalog (grok-4.5 becomes resolvable)', async () => {
    const result = await bootModelCatalog(async () => [GROK]);
    expect(result).toMatchObject({ ok: true, count: 1 });
    expect(modelCatalog.resolveInput('grok')).toBe('grok-4.5');
  });

  it('a failed fetch keeps what is known and stays wired: a later refresh fills the catalog', async () => {
    modelCatalog.__testSeed([GROK]);
    let down = true;
    const result = await bootModelCatalog(async () => {
      if (down) throw new Error('llmux down');
      return [GROK, { ...GROK, id: 'grok-4.7', aliases: [] }];
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('llmux down') });
    expect(modelCatalog.resolveInput('grok-4.5')).toBe('grok-4.5');
    down = false;
    // `force`: not held by the minute between two ordinary attempts.
    expect(await modelCatalog.refresh(undefined, { force: true })).toMatchObject({ ok: true, count: 2 });
  });
});
