import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { saidInVoiceNote } from '../voice-note';

const services = vi.hoisted(() => {
  const saying = (text: string) => ({ isReady: () => true, transcribe: async () => ({ text }) });
  return { notes: saying('from a note'), dictation: saying('from the live dictation') };
});
vi.mock('../a2t-service', () => ({
  getA2tService: () => services.notes,
  getDictationA2tService: () => services.dictation,
}));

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

  it('does not make anybody wait who dictates meanwhile: that is another Whisper', async () => {
    expect(await saidInVoiceNote(note)).toBe('from a note');
  });

  it('has none when nothing can write it out, or that fails', async () => {
    expect(await saidInVoiceNote(note, null)).toBeUndefined();
    expect(await saidInVoiceNote(note, { isReady: () => false, transcribe: vi.fn() })).toBeUndefined();
    const transcribe = async () => {
      throw new Error('broken');
    };
    expect(await saidInVoiceNote(note, { isReady: () => true, transcribe })).toBeUndefined();
    // No room for it: the recording goes on as the file it is.
    const full = vi.spyOn(fs.promises, 'mkdtemp').mockRejectedValue(new Error('no space'));
    expect(await saidInVoiceNote(note)).toBeUndefined();
    full.mockRestore();
  });
});
