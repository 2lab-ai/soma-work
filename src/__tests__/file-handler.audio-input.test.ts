/**
 * `.prd/47` — FileHandler sends a turn's clips as audio to an audio model and says so in the prompt; every other
 * model keeps the transcript, with the reason.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transcribe = vi.fn();
vi.mock('../a2t/a2t-service', () => ({
  getA2tService: () => ({
    isReady: () => true,
    transcribe,
    getStatusMessage: () => 'ready',
  }),
}));

import { FileHandler, type ProcessedFile } from '../file-handler';
import { modelCatalog } from '../model-catalog';

function voice(size = 2000): ProcessedFile {
  return {
    path: '/tmp/slack-file-1-voice.webm',
    name: 'voice.webm',
    mimetype: 'audio/webm',
    isImage: false,
    isText: false,
    isVideo: false,
    isAudio: true,
    size,
    tempPath: '/tmp/slack-file-1-voice.webm',
  };
}

const probe = async () => 3.5;

beforeEach(() => {
  modelCatalog.__testReset();
  modelCatalog.__testSeed([
    {
      id: 'gpt-6.3-astra[1m]',
      aliases: ['astra'],
      name: 'Astra',
      efforts: [],
      max_context: 1_000_000,
      group: 'codex',
      input_modalities: ['text', 'image', 'audio'],
    },
    {
      id: 'claude-opus-5-5',
      aliases: [],
      name: 'Opus',
      efforts: [],
      max_context: 1_000_000,
      group: 'claude',
      input_modalities: ['text', 'image'],
    },
  ]);
  transcribe.mockReset();
  transcribe.mockResolvedValue({
    text: 'the secret word is pineapple',
    language: 'en',
    languageProbability: 0.99,
    duration: 3.5,
  });
});

afterEach(() => modelCatalog.__testReset());

describe('FileHandler.planAudioInput + formatFilePrompt', () => {
  it('attaches the clip for an audio model and does not transcribe it', async () => {
    const handler = new FileHandler();
    const file = voice();
    const session: { sessionId?: string; nativeAudio?: { sessionId?: string; bytes: number } } = { sessionId: 's1' };
    const clips = await handler.planAudioInput([file], session, 'gpt-6.3-astra[1m]', probe);
    expect(clips).toEqual([{ path: file.path, mediaType: 'audio/webm' }]);
    expect(session.nativeAudio).toEqual({ sessionId: 's1', bytes: 2000 });

    const prompt = await handler.formatFilePrompt([file], 'what does it say?');
    expect(prompt).toContain('## Audio: voice.webm');
    expect(prompt).toContain('attached to this message as audio input');
    expect(prompt).not.toContain('Transcription:');
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('transcribes for a model without audio and says why', async () => {
    const handler = new FileHandler();
    const file = voice();
    const session = { sessionId: 's1' };
    expect(await handler.planAudioInput([file], session, 'claude-opus-5-5', probe)).toEqual([]);
    const prompt = await handler.formatFilePrompt([file], '');
    expect(prompt).toContain('claude-opus-5-5 does not take audio input, so the clip is not sent as audio.');
    expect(prompt).toContain('the secret word is pineapple');
  });

  it('counts the budget per SDK session: a new SDK session starts again', async () => {
    const handler = new FileHandler();
    const session = { sessionId: 's2', nativeAudio: { sessionId: 's1', bytes: 30 * 1024 * 1024 } };
    const clips = await handler.planAudioInput([voice(4 * 1024 * 1024)], session, 'astra', probe);
    expect(clips).toHaveLength(1);
    expect(session.nativeAudio).toEqual({ sessionId: 's2', bytes: 4 * 1024 * 1024 });

    const full = { sessionId: 's2', nativeAudio: { sessionId: 's2', bytes: 30 * 1024 * 1024 } };
    const file = voice(4 * 1024 * 1024);
    expect(await handler.planAudioInput([file], full, 'astra', probe)).toEqual([]);
    expect(file.audioInput).toMatchObject({ native: false, reason: 'session-budget' });
  });

  // The turn that creates the SDK session has no id yet: its charge carries over to the id the SDK then assigns.
  it('carries a first-turn charge onto the SDK session that turn created', async () => {
    const handler = new FileHandler();
    const session: { sessionId?: string; nativeAudio?: { sessionId?: string; bytes: number } } = {};
    await handler.planAudioInput([voice(20 * 1024 * 1024)], session, 'astra', probe);
    expect(session.nativeAudio).toEqual({ sessionId: undefined, bytes: 20 * 1024 * 1024 });
    session.sessionId = 'sdk-1';
    const next = voice(16 * 1024 * 1024);
    expect(await handler.planAudioInput([next], session, 'astra', probe)).toEqual([]);
    expect(next.audioInput).toMatchObject({ native: false, reason: 'session-budget' });
  });

  it('a node card keeps the transcript', async () => {
    const handler = new FileHandler();
    const file = voice();
    const clips = await handler.planAudioInput([file], { nodePlacement: { nodeId: 'n1' } }, 'astra', probe);
    expect(clips).toEqual([]);
    expect(file.audioInput).toMatchObject({ native: false, reason: 'node-card' });
  });
});
