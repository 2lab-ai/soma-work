/**
 * `.prd/47` — which audio files of a turn go to the model as audio (`src/audio-input.ts`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalAudioType,
  MAX_CLIP_BYTES,
  MAX_CLIP_SECONDS,
  MAX_SESSION_BYTES,
  openingAudioBlocks,
  planAudioInput,
} from '../audio-input';

function clip(name: string, mimetype: string, size = 1000) {
  return { path: `/tmp/${name}`, name, mimetype, isAudio: true, size };
}

const audioModel = { takesAudio: true, model: 'gpt-6.3-astra[1m]', nodeCard: false, sessionBytes: 0 };
const seconds = (value: number | null) => async () => value;

describe('canonicalAudioType — Codex MIME table', () => {
  it('maps every spelling Codex accepts to the type it sends', () => {
    expect(canonicalAudioType('audio/x-wav')).toBe('audio/wav');
    expect(canonicalAudioType('audio/vnd.wave')).toBe('audio/wav');
    expect(canonicalAudioType('audio/mp3')).toBe('audio/mpeg');
    expect(canonicalAudioType('audio/x-m4a')).toBe('audio/mp4');
    expect(canonicalAudioType('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(canonicalAudioType('audio/ogg')).toBe('audio/ogg');
  });

  it('refuses formats Codex does not take', () => {
    expect(canonicalAudioType('audio/flac', 'a.flac')).toBeNull();
    expect(canonicalAudioType('audio/aac', 'a.aac')).toBeNull();
    expect(canonicalAudioType('audio/x-ms-wma', 'a.wma')).toBeNull();
  });

  it('reads a generic upload type by its extension', () => {
    expect(canonicalAudioType('application/octet-stream', 'voice.m4a')).toBe('audio/mp4');
    expect(canonicalAudioType('application/octet-stream', 'voice.flac')).toBeNull();
  });
});

describe('planAudioInput', () => {
  it('sends an accepted clip as audio for a model that takes it', async () => {
    const voice = clip('voice.webm', 'audio/webm');
    const plan = await planAudioInput([voice], { ...audioModel, probe: seconds(4.2) });
    expect(plan.get(voice)).toEqual({ native: true, mediaType: 'audio/webm', seconds: 4.2 });
  });

  it('transcribes for a model without audio, naming the model', async () => {
    const voice = clip('voice.webm', 'audio/webm');
    const plan = await planAudioInput([voice], { ...audioModel, takesAudio: false, model: 'claude-opus-5-5' });
    const decision = plan.get(voice);
    expect(decision).toMatchObject({ native: false, reason: 'model' });
    expect(decision && !decision.native && decision.note).toContain('claude-opus-5-5 does not take audio input');
  });

  it('transcribes on a node card', async () => {
    const voice = clip('voice.webm', 'audio/webm');
    const plan = await planAudioInput([voice], { ...audioModel, nodeCard: true, probe: seconds(1) });
    expect(plan.get(voice)).toMatchObject({ native: false, reason: 'node-card' });
  });

  it('transcribes a format, a size, a length or a budget outside the limits', async () => {
    const flac = clip('a.flac', 'audio/flac');
    const big = clip('big.wav', 'audio/wav', MAX_CLIP_BYTES + 1);
    const long = clip('long.mp3', 'audio/mpeg');
    const plan = await planAudioInput([flac, big, long], {
      ...audioModel,
      probe: seconds(MAX_CLIP_SECONDS + 1),
    });
    expect(plan.get(flac)).toMatchObject({ native: false, reason: 'format' });
    expect(plan.get(big)).toMatchObject({ native: false, reason: 'too-large' });
    expect(plan.get(long)).toMatchObject({ native: false, reason: 'too-long' });

    const unmeasured = clip('x.ogg', 'audio/ogg');
    expect((await planAudioInput([unmeasured], { ...audioModel, probe: seconds(null) })).get(unmeasured)).toMatchObject(
      { native: false, reason: 'unmeasured' },
    );
  });

  it('spends the session budget in file order', async () => {
    const first = clip('1.wav', 'audio/wav', 10 * 1024 * 1024);
    const second = clip('2.wav', 'audio/wav', 10 * 1024 * 1024);
    const plan = await planAudioInput([first, second], {
      ...audioModel,
      sessionBytes: MAX_SESSION_BYTES - 15 * 1024 * 1024,
      probe: seconds(30),
    });
    expect(plan.get(first)).toMatchObject({ native: true });
    expect(plan.get(second)).toMatchObject({ native: false, reason: 'session-budget' });
  });

  it('leaves non-audio and undownloaded files undecided', async () => {
    const image = { ...clip('a.png', 'image/png'), isAudio: false };
    const missing = { ...clip('gone.wav', 'audio/wav'), path: '', unavailable: 'too_large' };
    const plan = await planAudioInput([image, missing], { ...audioModel, probe: seconds(1) });
    expect(plan.size).toBe(0);
  });
});

describe('openingAudioBlocks', () => {
  it('reads each clip into a base64 audio block', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-input-'));
    const file = path.join(dir, 'voice.wav');
    fs.writeFileSync(file, Buffer.from('RIFF'));
    expect(openingAudioBlocks([{ path: file, name: 'voice.wav', mediaType: 'audio/wav' }])).toEqual([
      { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: 'UklGRg==' } },
    ]);
    expect(openingAudioBlocks(undefined)).toEqual([]);
  });

  it('fails the turn when a planned clip cannot be read', () => {
    expect(() =>
      openingAudioBlocks([{ path: '/nonexistent/voice.wav', name: 'voice.wav', mediaType: 'audio/wav' }]),
    ).toThrow();
  });
});
