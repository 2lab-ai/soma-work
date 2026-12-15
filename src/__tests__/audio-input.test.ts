/**
 * `.prd/47` — which audio files of a turn go to the model as audio (`src/audio-input.ts`).
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  audioBudgetOf,
  canonicalAudioType,
  chargeAudio,
  MAX_CLIP_BYTES,
  MAX_CLIP_SECONDS,
  MAX_SESSION_BYTES,
  openingAudioBlocks,
  planAudioInput,
  probeDuration,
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
    expect(openingAudioBlocks([{ path: file, mediaType: 'audio/wav', bytes: 4 }])).toEqual([
      { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: 'UklGRg==' } },
    ]);
    expect(openingAudioBlocks(undefined)).toEqual([]);
  });

  it('fails the turn when a planned clip cannot be read', () => {
    expect(() => openingAudioBlocks([{ path: '/nonexistent/voice.wav', mediaType: 'audio/wav', bytes: 4 }])).toThrow();
  });
});

const FFMPEG = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'].find((f) => fs.existsSync(f));
const FFPROBE = ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe'].find((f) =>
  fs.existsSync(f),
);

/** A 24 kHz mono 16-bit PCM WAV of `seconds` of silence. */
function wav(seconds: number): Buffer {
  const data = Buffer.alloc(24_000 * 2 * seconds);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe.skipIf(!FFPROBE)('probeDuration (ffprobe on this host)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-probe-'));

  it('reads the container duration', async () => {
    const file = path.join(dir, 'clip.wav');
    fs.writeFileSync(file, wav(2));
    expect(await probeDuration(file, 'audio/wav')).toBeCloseTo(2, 1);
  });

  // The web UI voice note: MediaRecorder writes WebM as a stream, with no duration in the container.
  it.skipIf(!FFMPEG)('measures a streamed WebM with no container duration from its packets', async () => {
    const file = path.join(dir, 'voice.webm');
    fs.writeFileSync(
      file,
      execFileSync(FFMPEG as string, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=d=2.5',
        '-c:a',
        'libopus',
        '-f',
        'webm',
        'pipe:1',
      ]),
    );
    const container = execFileSync(FFPROBE as string, [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      file,
    ]).toString();
    expect(container.trim()).toBe('N/A');
    expect(await probeDuration(file, 'audio/webm')).toBeCloseTo(2.5, 1);
  });

  it.skipIf(!FFMPEG)('a WebM with a video track is not sent as audio', async () => {
    const file = path.join(dir, 'camera.webm');
    fs.writeFileSync(
      file,
      execFileSync(FFMPEG as string, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=d=1',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=16x16:d=1',
        '-c:a',
        'libopus',
        '-c:v',
        'libvpx',
        '-f',
        'webm',
        'pipe:1',
      ]),
    );
    expect(await probeDuration(file, 'audio/webm')).toBe('not-audio');
  });

  it('a file that is not what its type says, or a playlist, is not measured', async () => {
    const text = path.join(dir, 'fake.webm');
    fs.writeFileSync(text, 'not audio at all');
    expect(await probeDuration(text, 'audio/webm')).toBeNull();
    const concat = path.join(dir, 'list.mp3');
    // A relative entry is one ffprobe's concat demuxer would follow (and measure clip.wav's 2 s): only the forced
    // mp3 demuxer keeps it from being read as a playlist.
    fs.writeFileSync(concat, 'ffconcat version 1.0\nfile clip.wav\n');
    expect(await probeDuration(concat, 'audio/mpeg')).toBeNull();
    expect(await probeDuration(path.join(dir, 'clip.wav'), 'audio/flac')).toBeNull();
  });
});

describe('audio budget', () => {
  it('counts only for the SDK session that holds the clips; none before the SDK named it', () => {
    expect(audioBudgetOf({ sessionId: 's1', nativeAudio: { sessionId: 's1', bytes: 10 } })).toBe(10);
    expect(audioBudgetOf({ sessionId: 's2', nativeAudio: { sessionId: 's1', bytes: 10 } })).toBe(0);
    expect(audioBudgetOf({ nativeAudio: { sessionId: 's1', bytes: 10 } })).toBe(0);
  });

  it('charges the session that opened the turn; a new SDK session starts again', () => {
    const session: { sessionId?: string; nativeAudio?: { sessionId?: string; bytes: number } } = {};
    chargeAudio(session, 's1', 5);
    chargeAudio(session, 's1', 7);
    expect(session.nativeAudio).toEqual({ sessionId: 's1', bytes: 12 });
    chargeAudio(session, 's2', 3);
    expect(session.nativeAudio).toEqual({ sessionId: 's2', bytes: 3 });
  });
});
