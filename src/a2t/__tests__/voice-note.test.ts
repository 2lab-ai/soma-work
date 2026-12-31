import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { saidInVoiceNote } from '../voice-note';

const note = { name: 'voice.webm', data: Buffer.from('sound') };

describe('saidInVoiceNote', () => {
  it('gives the words, and leaves no file behind', async () => {
    let at = '';
    const transcribe = vi.fn(async (file: string) => {
      at = file;
      expect(fs.readFileSync(file, 'utf8')).toBe('sound');
      return { text: ' 배포해 ', language: 'ko', languageProbability: 1, duration: 1 };
    });
    expect(await saidInVoiceNote(note, { isReady: () => true, transcribe })).toBe('배포해');
    expect(path.extname(at)).toBe('.webm');
    expect(fs.existsSync(path.dirname(at))).toBe(false);
  });

  it('has none when nothing can write it out, or that fails', async () => {
    expect(await saidInVoiceNote(note, null)).toBeUndefined();
    expect(await saidInVoiceNote(note, { isReady: () => false, transcribe: vi.fn() })).toBeUndefined();
    const transcribe = async () => {
      throw new Error('broken');
    };
    expect(await saidInVoiceNote(note, { isReady: () => true, transcribe })).toBeUndefined();
  });
});
