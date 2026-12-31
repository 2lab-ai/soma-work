/**
 * Dashboard "New task" — the launcher (SSOT 2026-10-23 T2/T6/T7/T9).
 *
 * A submitted task becomes a Slack thread in the chosen channel (so the work
 * is visible there) and a session that runs as the requesting user:
 *   1. a root message echoing the instruction is posted into the channel,
 *   2. attachments are uploaded into that thread,
 *   3. the instruction (with `$autoz` when the toggle is on) enters the normal
 *      message pipeline as that user's message on that thread, carrying the
 *      per-task model / effort / autogoal choices,
 *   4. the HTTP caller is answered once the session exists — not after the
 *      whole turn — and every failure is said out loud in the thread.
 *
 * The channel root is the thread header panel — the same one a task started
 * in Slack gets — and the session is born bot-initiated on it, so the panel is
 * that root (updated in place), not a reply re-posted at the thread's tail.
 * The instruction itself is the thread's first reply.
 */

import { describe, expect, it, vi } from 'vitest';
import type { NewTaskSubmission } from '../new-task';
import { launchNewTask, NewTaskError, type NewTaskLaunchDeps } from '../new-task-launcher';

const ROOT_TS = '1792735000.000100';
const REPLY_TS = '1792735000.000200';

function submission(overrides: Partial<NewTaskSubmission> = {}): NewTaskSubmission {
  return {
    requestId: 'req-0123456789',
    prompt: 'soma-work 개선해줘',
    nickname: 'opus[1m]',
    model: 'claude-opus-5-5[1m]',
    effort: 'xhigh',
    channelId: 'C_ALPHA',
    autogoal: true,
    autoz: true,
    attachments: [],
    ...overrides,
  };
}

function deps(overrides: Partial<NewTaskLaunchDeps> = {}) {
  const sessions = new Set<string>();
  const calls: string[] = [];
  const d: NewTaskLaunchDeps & { sessions: Set<string>; calls: string[] } = {
    sessions,
    calls,
    postMessage: vi.fn(async (_channel: string, _text: string, _blocks: unknown[], threadTs?: string) => {
      calls.push(threadTs ? 'postReply' : 'postMessage');
      return { ts: threadTs ? REPLY_TS : ROOT_TS };
    }),
    getUserName: vi.fn(async () => 'Zhuge'),
    uploadFiles: vi.fn(async (_channel: string, _threadTs: string, files: any[]) => {
      calls.push('uploadFiles');
      return files.map((f: any, i: number) => ({
        id: `F${i}`,
        name: f.name,
        mimetype: f.mimetype,
        filetype: 'jpg',
        url_private: `https://files/F${i}`,
        url_private_download: `https://files/F${i}/download`,
        size: f.data.length,
      }));
    }),
    postThreadNotice: vi.fn(async () => {
      calls.push('postThreadNotice');
    }),
    getPermalink: vi.fn(async () => 'https://slack.example/archives/C_ALPHA/p1792735000000100'),
    getSessionKey: (channel, threadTs) => `${channel}:${threadTs}`,
    hasSession: (key) => sessions.has(key),
    onStartRefused: vi.fn(() => () => {}),
    keepThread: () => () => {},
    handleMessage: vi.fn(async (event: any) => {
      calls.push('handleMessage');
      // The pipeline creates the session synchronously-ish, then runs the turn.
      sessions.add(`${event.channel}:${event.thread_ts}`);
      await new Promise(() => {}); // the turn never ends within the test
    }),
    makeSay: vi.fn(() => async () => ({ ts: 'say' })),
    sleep: async () => {},
    acceptTimeoutMs: 50,
    ...overrides,
  };
  return d;
}

describe('launchNewTask', () => {
  it('the channel root is the thread header panel, as for a task started in Slack', async () => {
    const d = deps();
    await launchNewTask('U123', submission(), d);
    const [channel, text, blocks, threadTs] = (d.postMessage as any).mock.calls[0];
    expect(channel).toBe('C_ALPHA');
    expect(threadTs).toBeUndefined();
    // The header (ThreadHeaderBuilder, default theme): title header block + owner mention, not the instruction echo.
    expect(blocks[0]).toMatchObject({ type: 'header', text: { text: 'soma-work 개선해줘' } });
    expect(JSON.stringify(blocks)).toContain('<@U123>');
    expect(text).toBe('soma-work 개선해줘\nZhuge');
    expect(JSON.stringify(blocks)).not.toContain('via Dashboard');
    expect(d.getUserName).toHaveBeenCalledWith('U123');
  });

  it('the instruction is the first reply in the task thread, before attachments and the run', async () => {
    const d = deps();
    await launchNewTask('U123', submission(), d);
    expect(d.calls.slice(0, 3)).toEqual(['postMessage', 'postReply', 'handleMessage']);
    const [channel, text, blocks, threadTs] = (d.postMessage as any).mock.calls[1];
    expect([channel, threadTs]).toEqual(['C_ALPHA', ROOT_TS]);
    expect(text).toContain('<@U123>');
    expect(JSON.stringify(blocks)).toContain('soma-work 개선해줘');
    expect(JSON.stringify(blocks)).toContain('via Dashboard');
  });

  it('the run is told its root is the bot’s header, so the session is born bot-initiated on it', async () => {
    const d = deps();
    await launchNewTask('U123', submission(), d);
    expect((d.handleMessage as any).mock.calls[0][0].botThreadRoot).toBe(true);
  });

  it('the instruction reply failing does not stop the task (the run still gets the instruction)', async () => {
    const d = deps({
      postMessage: vi.fn(async (_c: string, _t: string, _b: unknown[], threadTs?: string) => {
        if (threadTs) throw new Error('rate_limited');
        return { ts: ROOT_TS };
      }),
    });
    const result = await launchNewTask('U123', submission(), d);
    expect(result.status).toBe('running');
    expect((d.handleMessage as any).mock.calls[0][0].text).toBe('soma-work 개선해줘\n\n$autoz');
  });

  it('a stalled instruction reply is waited for at most replyTimeoutMs, then the task runs (#955 review, astra P2)', async () => {
    const d = deps({
      replyTimeoutMs: 10,
      postMessage: vi.fn((_c: string, _t: string, _b: unknown[], threadTs?: string) =>
        threadTs ? new Promise<{ ts?: string }>(() => {}) : Promise.resolve({ ts: ROOT_TS }),
      ),
    });
    const result = await launchNewTask('U123', submission(), d);
    expect(result.status).toBe('running');
    expect(d.handleMessage).toHaveBeenCalledTimes(1);
  }, 2000);

  it('the owner name failing to load still posts the header (the session re-renders it)', async () => {
    const d = deps({
      getUserName: vi.fn(async () => {
        throw new Error('users.info failed');
      }),
    });
    const result = await launchNewTask('U123', submission(), d);
    expect(result.status).toBe('running');
    expect((d.handleMessage as any).mock.calls[0][0].botThreadRoot).toBe(true);
  });

  it('answers with the thread of the header root', async () => {
    const d = deps();
    const result = await launchNewTask('U123', submission(), d);
    expect(result).toEqual({
      channel: 'C_ALPHA',
      threadTs: '1792735000.000100',
      sessionKey: 'C_ALPHA:1792735000.000100',
      permalink: 'https://slack.example/archives/C_ALPHA/p1792735000000100',
      status: 'running',
    });
  });

  it('runs the instruction as the requesting user on that thread, with the per-task choices and `$autoz` appended', async () => {
    const d = deps();
    await launchNewTask('U123', submission(), d);
    const event = (d.handleMessage as any).mock.calls[0][0];
    expect(event).toMatchObject({
      type: 'message',
      user: 'U123',
      channel: 'C_ALPHA',
      thread_ts: '1792735000.000100',
      ts: '1792735000.000100',
      text: 'soma-work 개선해줘\n\n$autoz',
      modelOverride: 'claude-opus-5-5[1m]',
      effortOverride: 'xhigh',
      autoGoalOverride: true,
      routeContext: { skipAutoBotThread: true },
    });
    // A real user instruction: autogoal, autoskills and deferred `$skill` must run. The signed-in person's own (#1584).
    expect(event.saidBy).toBe('U123');
    expect(event.synthetic).toBeUndefined();
    expect(event.skipDispatch).toBeUndefined();
    expect(d.makeSay).toHaveBeenCalledWith('C_ALPHA', '1792735000.000100');
  });

  it('autoz off → the instruction is passed through untouched; autogoal off is carried explicitly', async () => {
    const d = deps();
    await launchNewTask('U123', submission({ autoz: false, autogoal: false }), d);
    const event = (d.handleMessage as any).mock.calls[0][0];
    expect(event.text).toBe('soma-work 개선해줘');
    expect(event.autoGoalOverride).toBe(false);
  });

  it('uploads attachments into the thread first and hands them to the pipeline as Slack files', async () => {
    const d = deps();
    const photo = { name: 'photo.jpg', mimetype: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0x00]) };
    const voice = { name: 'voice.m4a', mimetype: 'audio/mp4', data: Buffer.from('aaaa') };
    await launchNewTask('U123', submission({ attachments: [photo, voice] }), d);
    expect(d.calls.slice(0, 4)).toEqual(['postMessage', 'postReply', 'uploadFiles', 'handleMessage']);
    expect(d.uploadFiles).toHaveBeenCalledWith('C_ALPHA', '1792735000.000100', [photo, voice]);
    const event = (d.handleMessage as any).mock.calls[0][0];
    expect(event.files.map((f: any) => f.name)).toEqual(['photo.jpg', 'voice.m4a']);
    expect(event.files[0]).toHaveProperty('url_private_download');
  });

  it('no attachments → no upload call and no `files` on the event', async () => {
    const d = deps();
    await launchNewTask('U123', submission(), d);
    expect(d.uploadFiles).not.toHaveBeenCalled();
    expect((d.handleMessage as any).mock.calls[0][0].files).toBeUndefined();
  });

  it('answers once the session exists, without waiting for the turn to finish', async () => {
    const d = deps();
    const result = await launchNewTask('U123', submission(), d);
    expect(result.status).toBe('running');
  });

  it('answer-only (/help): runs the message, answers once it was handled — no session awaited — with the thread link', async () => {
    const d = deps({
      handleMessage: vi.fn(async () => {
        d.calls.push('handleMessage');
      }),
    });
    const result = await launchNewTask('U123', submission({ prompt: '/help', autoz: false, answerOnly: true }), d);
    expect(result).toMatchObject({
      status: 'answered',
      channel: 'C_ALPHA',
      permalink: 'https://slack.example/archives/C_ALPHA/p1792735000000100',
    });
    expect(d.handleMessage).toHaveBeenCalledTimes(1);
    expect((d.handleMessage as any).mock.calls[0][0].text).toBe('/help');
    expect(d.postThreadNotice).not.toHaveBeenCalled();
  });

  it('answer-only keeps the instruction as the root: no session comes to keep a header panel current', async () => {
    const d = deps({ handleMessage: vi.fn(async () => {}) });
    await launchNewTask('U123', submission({ prompt: '/help', autoz: false, answerOnly: true }), d);
    expect(d.postMessage).toHaveBeenCalledTimes(1);
    const [, text, blocks, threadTs] = (d.postMessage as any).mock.calls[0];
    expect(threadTs).toBeUndefined();
    expect(text).toContain('via Dashboard');
    expect(JSON.stringify(blocks)).toContain('/help');
    expect((d.handleMessage as any).mock.calls[0][0].botThreadRoot).toBeUndefined();
  });

  it('answer-only still being handled when the wait ends: answered, but not claimed handled (trinity R3, grok-elon)', async () => {
    let fail: (e: Error) => void = () => {};
    const d = deps({
      handleMessage: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            fail = reject;
          }),
      ),
    });
    const result = await launchNewTask(
      'U123',
      submission({ prompt: '/model opus', autoz: false, answerOnly: true }),
      d,
    );
    expect(result).toMatchObject({ status: 'answered', handled: false });
    // It fails later: the thread hears that the command failed — not that a task's run did.
    fail(new Error('catalog refresh timed out'));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const notices = (d.postThreadNotice as any).mock.calls.map((c: unknown[]) => c[2]);
    expect(notices).toEqual(['⚠️ 명령을 처리하지 못했습니다. 대시보드에서 다시 시도해 주세요.']);
  });

  it('answer-only handled in time says so', async () => {
    const d = deps({ handleMessage: vi.fn(async () => {}) });
    const result = await launchNewTask('U123', submission({ prompt: '/help', autoz: false, answerOnly: true }), d);
    expect(result).toMatchObject({ status: 'answered', handled: true });
  });

  it('answer-only whose handling fails → 500 and a notice in the thread', async () => {
    const d = deps({ handleMessage: vi.fn(async () => Promise.reject(new Error('boom'))) });
    await expect(
      launchNewTask('U123', submission({ prompt: '/help', autoz: false, answerOnly: true }), d),
    ).rejects.toMatchObject({ statusCode: 500 });
    expect(d.postThreadNotice).toHaveBeenCalled();
  });

  it('a session that does not appear in time is reported as starting, not as running', async () => {
    const d = deps({ handleMessage: vi.fn(() => new Promise(() => {})) });
    const result = await launchNewTask('U123', submission(), d);
    expect(result.status).toBe('starting');
  });

  it('the root message could not be posted → 502 and nothing else happens', async () => {
    const d = deps({ postMessage: vi.fn(async () => ({})) });
    await expect(launchNewTask('U123', submission(), d)).rejects.toMatchObject({ statusCode: 502 });
    expect(d.handleMessage).not.toHaveBeenCalled();
  });

  it('an attachment upload failure stops the launch and says so in the thread', async () => {
    const d = deps({
      uploadFiles: vi.fn(async () => {
        throw new Error('files.uploadV2 failed');
      }),
    });
    const photo = { name: 'photo.jpg', mimetype: 'image/jpeg', data: Buffer.from([1]) };
    const err = await launchNewTask('U123', submission({ attachments: [photo] }), d).catch((e) => e);
    expect(err).toBeInstanceOf(NewTaskError);
    expect(err.statusCode).toBe(502);
    expect(d.handleMessage).not.toHaveBeenCalled();
    const [channel, threadTs, text] = (d.postThreadNotice as any).mock.calls[0];
    expect([channel, threadTs]).toEqual(['C_ALPHA', '1792735000.000100']);
    expect(text).toMatch(/첨부/);
  });

  it('the pipeline rejecting before the session exists → 500 and a notice in the thread', async () => {
    const d = deps({
      handleMessage: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const err = await launchNewTask('U123', submission(), d).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 500 });
    expect(err.message).not.toContain('boom');
    expect((d.postThreadNotice as any).mock.calls[0][2]).toMatch(/작업을 시작하지 못했습니다/);
    // A raw error (it may carry tokens or URLs) never reaches the channel.
    expect((d.postThreadNotice as any).mock.calls[0][2]).not.toContain('boom');
  });

  describe('a start the pipeline refuses', () => {
    const REFUSED = '⛔ 보관한 프로젝트의 작업이라 실행하지 않았습니다.';

    /** The pipeline refuses the card, and the post of its sentence hangs: Slack's client tries it again for long. */
    function refusing() {
      const waiting = new Map<string, (notice: string) => void>();
      const d = deps({
        onStartRefused: vi.fn((sessionKey: string, refused: (notice: string) => void) => {
          waiting.set(sessionKey, refused);
          return () => waiting.delete(sessionKey);
        }),
        handleMessage: vi.fn(async (event: any) => {
          waiting.get(`${event.channel}:${event.thread_ts}`)?.(REFUSED);
          await new Promise(() => {});
        }),
      });
      return { d, waiting };
    }

    it('is told to whoever asked, with its reason, whatever becomes of the post in the thread', async () => {
      const { d } = refusing();
      const asked = launchNewTask('U123', submission(), d);
      await expect(asked).rejects.toBeInstanceOf(NewTaskError);
      await expect(asked).rejects.toMatchObject({ statusCode: 409, message: REFUSED });
      // The refusal has its own post in the thread: the launcher adds none.
      expect(d.postThreadNotice).not.toHaveBeenCalled();
    });

    it('nobody is left waiting for it: a refused start, a started one, a failed one and a command all stop listening', async () => {
      const refused = refusing();
      await launchNewTask('U123', submission(), refused.d).catch(() => undefined);
      expect(refused.waiting.size).toBe(0);

      const fails = { handleMessage: vi.fn(async () => Promise.reject(new Error('boom'))) };
      const answers = { handleMessage: vi.fn(async () => {}) };
      for (const [how, given] of [
        [{}, {}],
        [fails, {}],
        [answers, { answerOnly: true }],
      ] as const) {
        const stop = vi.fn();
        await launchNewTask('U123', submission(given), deps({ onStartRefused: vi.fn(() => stop), ...how })).catch(
          () => undefined,
        );
        expect(stop).toHaveBeenCalledTimes(1);
      }
    });
  });

  it('the turn failing after the session started is reported in the thread (not swallowed)', async () => {
    let fail!: (e: Error) => void;
    const d = deps({
      handleMessage: vi.fn((event: any) => {
        d.sessions.add(`${event.channel}:${event.thread_ts}`);
        return new Promise((_r, reject) => {
          fail = reject;
        });
      }),
    });
    const result = await launchNewTask('U123', submission(), d);
    expect(result.status).toBe('running');
    fail(new Error('late failure'));
    await new Promise((r) => setTimeout(r, 0));
    const notice = (d.postThreadNotice as any).mock.calls.at(-1)[2];
    expect(notice).toMatch(/작업 실행 중 오류/);
    expect(notice).not.toContain('late failure');
  });

  it('a permalink failure does not fail the launch', async () => {
    const d = deps({
      getPermalink: vi.fn(async () => {
        throw new Error('no permalink');
      }),
    });
    const result = await launchNewTask('U123', submission(), d);
    expect(result.permalink).toBeUndefined();
    expect(result.status).toBe('running');
  });
});

/**
 * User media (SSOT 2026-10-25, review gate P2): a composer upload is read back
 * from Slack (`files.info`) into the shape the pipeline downloads. The bot never
 * downloads video (or audio it cannot transcribe), so the Slack permalink is the
 * only way the dashboard can open one — it must survive the mapping.
 */
describe('#853 — launchNewTask with the plan switch', () => {
  it('the message carries planModeOverride, so the session plans before it works', async () => {
    const d = deps();
    await launchNewTask('U123', submission({ plan: true, autogoal: false, autoz: false }), d);
    const event = (d.handleMessage as any).mock.calls[0][0];
    expect(event.planModeOverride).toBe(true);
    expect(event.autoGoalOverride).toBe(false);
  });

  it('without it the message carries no plan flag', async () => {
    const d = deps();
    await launchNewTask('U123', submission(), d);
    expect((d.handleMessage as any).mock.calls[0][0].planModeOverride).toBeUndefined();
  });
});

describe('#854 — launchNewTask with the epic switch', () => {
  it('the message carries epicOverride, so the new session is an epic', async () => {
    const d = deps();
    await launchNewTask('U123', submission({ epic: true, autogoal: false, autoz: false }), d);
    expect((d.handleMessage as any).mock.calls[0][0].epicOverride).toBe(true);
  });

  it('without it the message carries no epic flag', async () => {
    const d = deps();
    await launchNewTask('U123', submission(), d);
    expect((d.handleMessage as any).mock.calls[0][0].epicOverride).toBeUndefined();
  });
});

describe('slackEventFileFrom — the composer upload as the pipeline sees it', () => {
  it('keeps the Slack permalink (https only) with the download fields', async () => {
    const { slackEventFileFrom } = await import('../new-task-launcher');
    expect(
      slackEventFileFrom('F9', {
        name: 'clip.mov',
        mimetype: 'video/quicktime',
        filetype: 'mov',
        url_private: 'https://files.slack.com/files-pri/T-F9/clip.mov',
        url_private_download: 'https://files.slack.com/files-pri/T-F9/download/clip.mov',
        size: 9000,
        permalink: 'https://x.slack.com/files/U1/F9/clip.mov',
      }),
    ).toEqual({
      id: 'F9',
      name: 'clip.mov',
      mimetype: 'video/quicktime',
      filetype: 'mov',
      url_private: 'https://files.slack.com/files-pri/T-F9/clip.mov',
      url_private_download: 'https://files.slack.com/files-pri/T-F9/download/clip.mov',
      size: 9000,
      permalink: 'https://x.slack.com/files/U1/F9/clip.mov',
    });
    expect(
      slackEventFileFrom('F8', { url_private_download: 'https://files.slack.com/d', permalink: 'javascript:x' })
        .permalink,
    ).toBeUndefined();
  });
});
