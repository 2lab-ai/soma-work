/**
 * `.prd/47` — FileHandler sends a turn's clips as audio to an audio model and says so in the prompt; every other
 * model keeps the transcript, with the reason.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transcribe = vi.fn();
const isReady = vi.fn(() => true);
const getStatusMessage = vi.fn(() => 'ready');
vi.mock('../a2t/a2t-service', () => ({
  getA2tService: () => ({ isReady, transcribe, getStatusMessage }),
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
  isReady.mockReset().mockReturnValue(true);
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
    expect(clips).toEqual([{ path: file.path, mediaType: 'audio/webm', bytes: 2000 }]);
    // Planning charges nothing: the handler charges when the CLI opens the turn.
    expect(session.nativeAudio).toBeUndefined();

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

  it('reads the budget of the current SDK session only', async () => {
    const handler = new FileHandler();
    const reset = { sessionId: 's2', nativeAudio: { sessionId: 's1', bytes: 30 * 1024 * 1024 } };
    expect(await handler.planAudioInput([voice(4 * 1024 * 1024)], reset, 'astra', probe)).toHaveLength(1);

    const full = { sessionId: 's2', nativeAudio: { sessionId: 's2', bytes: 30 * 1024 * 1024 } };
    const file = voice(4 * 1024 * 1024);
    expect(await handler.planAudioInput([file], full, 'astra', probe)).toEqual([]);
    expect(file.audioInput).toMatchObject({ native: false, reason: 'session-budget' });
  });

  it('a transcript whose worker reports no length shows no Duration line', async () => {
    transcribe.mockResolvedValueOnce({ text: 'pineapple', language: 'en', languageProbability: 1, duration: 0 });
    const handler = new FileHandler();
    const file = voice();
    await handler.planAudioInput([file], { sessionId: 's1' }, 'claude-opus-5-5', probe);
    const prompt = await handler.formatFilePrompt([file], '');
    expect(prompt).toContain('pineapple');
    expect(prompt).not.toContain('Duration:');
  });

  it('a worker that cannot start for this clip: the service is unavailable and why, not a failed clip', async () => {
    // Whisper starts for the clip: the service is ready until that start fails.
    isReady.mockReturnValueOnce(true).mockReturnValueOnce(false);
    getStatusMessage.mockReturnValueOnce('A2T service error: Insufficient free memory');
    transcribe.mockRejectedValueOnce(new Error('Insufficient free memory'));
    const prompt = await new FileHandler().formatFilePrompt([voice()], '');
    expect(prompt).toContain(
      'Note: A2T service not available — A2T service error: Insufficient free memory. Voice content could not be transcribed.',
    );
    expect(prompt).not.toContain('Transcription failed');
  });

  it('a clip the running worker could not transcribe says so', async () => {
    transcribe.mockRejectedValueOnce(new Error('bad audio'));
    const prompt = await new FileHandler().formatFilePrompt([voice()], '');
    expect(prompt).toContain('Note: Transcription failed: bad audio');
    expect(prompt).not.toContain('not available');
  });

  it('a node card keeps the transcript', async () => {
    const handler = new FileHandler();
    const file = voice();
    const clips = await handler.planAudioInput([file], { nodePlacement: { nodeId: 'n1' } }, 'astra', probe);
    expect(clips).toEqual([]);
    expect(file.audioInput).toMatchObject({ native: false, reason: 'node-card' });
  });
});
