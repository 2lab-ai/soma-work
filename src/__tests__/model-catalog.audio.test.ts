/**
 * `.prd/47` — the catalog says which model takes audio (`input_modalities`, llmux `.prd/29`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LlmuxModelEntry } from '../auth/llmux-client';
import { modelCatalog } from '../model-catalog';

const ASTRA: LlmuxModelEntry = {
  id: 'gpt-6.3-astra[1m]',
  aliases: ['astra', 'gpt-6.3'],
  name: 'GPT-6.3-Astra [1M]',
  efforts: ['low', 'high'],
  max_context: 1_000_000,
  group: 'codex',
  input_modalities: ['text', 'image', 'audio'],
};
const OPUS: LlmuxModelEntry = {
  id: 'claude-opus-5-5',
  aliases: ['opus'],
  name: 'Opus 5.5',
  efforts: [],
  max_context: 1_000_000,
  group: 'claude',
  input_modalities: ['text', 'image'],
};
const OLD_LLMUX: LlmuxModelEntry = {
  id: 'gpt-6.3-astra',
  aliases: [],
  name: 'GPT-6.3-Astra',
  efforts: [],
  max_context: 272_000,
  group: 'codex',
};

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-audio-'));
  modelCatalog.__testReset();
  modelCatalog.setSnapshotPathForTests(path.join(tmpDir, 'model-catalog.json'));
});

afterEach(() => {
  modelCatalog.setSnapshotPathForTests(null);
  modelCatalog.__testReset();
});

describe('modelCatalog.takesAudio', () => {
  it('is true only for a row whose input_modalities list audio — by id or alias', () => {
    modelCatalog.__testSeed([ASTRA, OPUS]);
    expect(modelCatalog.takesAudio('gpt-6.3-astra[1m]')).toBe(true);
    expect(modelCatalog.takesAudio('astra')).toBe(true);
    expect(modelCatalog.takesAudio('claude-opus-5-5')).toBe(false);
    expect(modelCatalog.takesAudio('opus')).toBe(false);
  });

  it('is false for an unknown model and for a row from an llmux without the field', () => {
    modelCatalog.__testSeed([OLD_LLMUX]);
    expect(modelCatalog.takesAudio('gpt-6.3-astra')).toBe(false);
    expect(modelCatalog.takesAudio('gpt-9')).toBe(false);
  });

  it('reads the capability from the row that wins deduplication', () => {
    modelCatalog.__testSeed([{ ...OPUS, id: 'gpt-6.3-astra[1m]', input_modalities: ['text'] }, ASTRA]);
    expect(modelCatalog.takesAudio('gpt-6.3-astra[1m]')).toBe(false);
    modelCatalog.__testSeed([ASTRA, { ...ASTRA, input_modalities: ['text'] }]);
    expect(modelCatalog.takesAudio('gpt-6.3-astra[1m]')).toBe(true);
  });

  it('keeps input_modalities across the snapshot', async () => {
    await modelCatalog.refresh(async () => [ASTRA, OPUS]);
    modelCatalog.__testReset();
    modelCatalog.setSnapshotPathForTests(path.join(tmpDir, 'model-catalog.json'));
    modelCatalog.loadSnapshotSync();
    expect(modelCatalog.takesAudio('astra')).toBe(true);
    expect(modelCatalog.takesAudio('opus')).toBe(false);
  });
});
