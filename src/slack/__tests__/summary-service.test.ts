import { describe, expect, it, vi } from 'vitest';
import { type ForkExecutor, SUMMARY_PROMPT, SummaryService, type SummarySessionInfo } from '../summary-service.js';

// Trace: docs/archive/features/turn-summary-lifecycle/trace.md

describe('SummaryService', () => {
  function makeSession(overrides: Partial<SummarySessionInfo> = {}): SummarySessionInfo {
    return {
      isActive: true,
      model: 'claude-opus-4-6',
      actionPanel: {},
      ...overrides,
    };
  }

  // S3: Timer Fire → Fork Session → Summary Display
  describe('S3 — Fork Session + Summary Display', () => {
    // Trace: S3, Section 3b
    it('execute() calls forkExecutor with built prompt and returns its response', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('LLM summary response');
      const service = new SummaryService(mockFork);

      const session = makeSession({
        links: {
          issue: { url: 'https://jira.example.com/ISSUE-1', type: 'issue', provider: 'jira', title: 'Test Issue' },
          pr: { url: 'https://github.com/org/repo/pull/1', type: 'pr', provider: 'github', title: 'Test PR' },
        },
      });

      const result = await service.execute(session);

      expect(result).toBe('LLM summary response');
      expect(mockFork).toHaveBeenCalledOnce();
      const calledPrompt = (mockFork as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(calledPrompt).toContain('ISSUE-1');
      expect(calledPrompt).toContain('Test Issue');
      expect(calledPrompt).toContain('Test PR');
      expect(calledPrompt).toContain(SUMMARY_PROMPT);
    });

    // Trace: S3, Section 5 row 1
    it('execute() returns null if session is not active', async () => {
      const mockFork: ForkExecutor = vi.fn();
      const service = new SummaryService(mockFork);

      const session = makeSession({ isActive: false });
      const result = await service.execute(session);

      expect(result).toBeNull();
      expect(mockFork).not.toHaveBeenCalled();
    });

    it('execute() returns null if forkExecutor throws', async () => {
      const mockFork: ForkExecutor = vi.fn().mockRejectedValue(new Error('LLM timeout'));
      const service = new SummaryService(mockFork);

      const session = makeSession();
      const result = await service.execute(session);

      expect(result).toBeNull();
    });

    it('execute() passes model to forkExecutor', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('ok');
      const service = new SummaryService(mockFork);

      const session = makeSession({ model: 'claude-sonnet-4-20250514' });
      await service.execute(session);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        'claude-sonnet-4-20250514',
        undefined,
        undefined,
        undefined,
        undefined, // tenantUserId — the session carries no user
      );
    });

    it('execute() passes sessionId and workingDirectory to forkExecutor for context-aware summary', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('context-aware summary');
      const service = new SummaryService(mockFork);

      const session = makeSession({
        model: 'claude-opus-4-6',
        sessionId: 'sdk-session-abc123',
        workingDirectory: '/tmp/workdir',
      });
      const result = await service.execute(session);

      expect(result).toBe('context-aware summary');
      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        'claude-opus-4-6',
        'sdk-session-abc123',
        '/tmp/workdir',
        undefined,
        undefined,
      );
    });

    // Regression: #231 fixed sessionId wiring. This test pins the OTHER half of
    // the SDK resume contract: `cwd` must match the cwd under which the SDK
    // conversation was created (= `sessionWorkingDir`), otherwise resume looks
    // in the wrong `~/.claude/projects/<encoded-cwd>` directory and falls back
    // to a context-less summary that does not reflect actual work content.
    // Docs: docs/stale-plans/review-needed/claude-agent-sdk/sessions.md L234-L235.
    it('execute() prefers sessionWorkingDir over workingDirectory as fork cwd', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const service = new SummaryService(mockFork);

      const session = makeSession({
        model: 'claude-opus-4-6',
        sessionId: 'sdk-session-xyz',
        // workingDirectory is the user's base dir (~/tmp/{userId}) — NOT where
        // the SDK conversation file lives. sessionWorkingDir is.
        workingDirectory: '/tmp/userId',
        sessionWorkingDir: '/tmp/userId/session_1711111111111_repo',
      });
      await service.execute(session);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        'claude-opus-4-6',
        'sdk-session-xyz',
        '/tmp/userId/session_1711111111111_repo', // sessionWorkingDir wins
        undefined,
        undefined,
      );
    });

    it('execute() falls back to workingDirectory when sessionWorkingDir is missing', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const service = new SummaryService(mockFork);

      const session = makeSession({
        sessionId: 'sdk-session-xyz',
        workingDirectory: '/tmp/fallback',
        // sessionWorkingDir intentionally undefined
      });
      await service.execute(session);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        'sdk-session-xyz',
        '/tmp/fallback',
        undefined,
        undefined,
      );
    });

    it('execute() passes abortSignal to forkExecutor', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const service = new SummaryService(mockFork);
      const ac = new AbortController();

      const session = makeSession();
      await service.execute(session, ac.signal);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        undefined,
        undefined,
        ac.signal,
        undefined,
      );
    });

    // llmux tenant keys: the summary query is made for the session's user, so
    // it carries their key (the current initiator first, then the owner).
    it('execute() passes the session initiator as the llmux tenant', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const service = new SummaryService(mockFork);

      await service.execute(makeSession({ currentInitiatorId: 'U_INIT', ownerId: 'U_OWNER' }));

      expect(vi.mocked(mockFork).mock.calls[0][5]).toBe('U_INIT');
    });

    // RN-8b (#1626, A50) — a node card's conversation is on its node: the fork reads a copy of its node's proven
    // mirror, staged as a CLI config folder for this one query (works with the node offline), and dropped after.
    it('execute() forks a node card from its staged proven copy (its own cwd and config folder), then drops it', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const release = vi.fn();
      const forkSource = vi.fn(async () => ({
        kind: 'staged' as const,
        configDir: '/stage/config',
        cwd: '/stage/cwd',
        release,
      }));
      const service = new SummaryService(mockFork, undefined, { forkSource });
      // Review R1 of #1680 (K2) — an admin spoke the turn on the owner's node card: the fork is the owner's, metered to
      // the owner only (no shared-key fallback — the executor is told it is a node card's).
      const session = makeSession({
        sessionId: 'sdk-node-session',
        workingDirectory: '/tmp/userId',
        ownerId: 'U1',
        currentInitiatorId: 'U_ADMIN',
      });
      expect(await service.execute(session)).toBe('summary');
      expect(forkSource).toHaveBeenCalledWith(session);
      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        'claude-opus-4-6',
        'sdk-node-session',
        '/stage/cwd',
        undefined,
        'U1',
        { configDir: '/stage/config' },
      );
      expect(release).toHaveBeenCalledTimes(1);
      // Dropped even when the fork fails.
      vi.mocked(mockFork).mockRejectedValueOnce(new Error('boom'));
      expect(await service.execute(session)).toBeNull();
      expect(release).toHaveBeenCalledTimes(2);
    });

    it('execute() never forks a node card with no owner to meter it to (K2) — the staged copy is dropped', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const release = vi.fn();
      const service = new SummaryService(mockFork, undefined, {
        forkSource: async () => ({ kind: 'staged' as const, configDir: '/stage/config', cwd: '/stage/cwd', release }),
      });
      expect(await service.execute(makeSession({ sessionId: 's', currentInitiatorId: 'U_ADMIN' }))).toBeNull();
      expect(mockFork).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('execute() never forks a node card whose copy is not proven — no summary, nothing run', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const forkSource = vi.fn(async () => ({ kind: 'unproven' as const, reason: 'a turn of this card is running' }));
      const service = new SummaryService(mockFork, undefined, { forkSource });
      expect(await service.execute(makeSession({ sessionId: 'sdk-node-session' }))).toBeNull();
      expect(mockFork).not.toHaveBeenCalled();
    });

    it('execute() with a main source forks as before', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const service = new SummaryService(mockFork, undefined, { forkSource: async () => ({ kind: 'main' as const }) });
      await service.execute(makeSession({ sessionId: 's', sessionWorkingDir: '/tmp/u/s1' }));
      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        'claude-opus-4-6',
        's',
        '/tmp/u/s1',
        undefined,
        undefined,
      );
    });

    it('execute() falls back to the session owner as the llmux tenant', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('summary');
      const service = new SummaryService(mockFork);

      await service.execute(makeSession({ ownerId: 'U_OWNER', userId: 'U_LEGACY' }));

      expect(vi.mocked(mockFork).mock.calls[0][5]).toBe('U_OWNER');
    });

    it('execute() returns null immediately if abortSignal already aborted', async () => {
      const mockFork: ForkExecutor = vi.fn().mockResolvedValue('should not reach');
      const service = new SummaryService(mockFork);
      const ac = new AbortController();
      ac.abort();

      const session = makeSession();
      const result = await service.execute(session, ac.signal);

      expect(result).toBeNull();
      expect(mockFork).not.toHaveBeenCalled();
    });

    it('execute() discards result if aborted during fork execution', async () => {
      const ac = new AbortController();
      const mockFork: ForkExecutor = vi.fn().mockImplementation(async () => {
        // Simulate abort happening mid-flight
        ac.abort();
        return 'stale summary';
      });
      const service = new SummaryService(mockFork);

      const session = makeSession();
      const result = await service.execute(session, ac.signal);

      expect(result).toBeNull(); // discarded because signal is aborted after await
    });

    it('execute() handles AbortError from forkExecutor gracefully', async () => {
      const abortError = new DOMException('The operation was aborted', 'AbortError');
      const mockFork: ForkExecutor = vi.fn().mockRejectedValue(abortError);
      const service = new SummaryService(mockFork);

      const session = makeSession();
      const result = await service.execute(session);

      expect(result).toBeNull();
    });

    // Trace: S3, Section 3c
    it('displayOnThread() keeps whose turn left work unfinished: without a name nothing goes on with it', () => {
      const service = new SummaryService();
      for (const by of ['U_OWNER', 'U_GUEST', undefined]) {
        const session = makeSession();
        service.displayOnThread(session, '<tldr>\ndone\n⚠️ **PR #1 open**\nnext\n</tldr>\nbody', by);
        expect(session.followUp).toMatchObject({ reason: 'PR #1 open' });
        expect(session.followUp?.by).toBe(by);
      }
    });

    it('displayOnThread() sets summaryBlocks on actionPanel', () => {
      const service = new SummaryService();
      const session = makeSession();
      service.displayOnThread(session, 'Test summary text');

      expect(session.actionPanel!.summaryBlocks).toBeDefined();
      expect(Array.isArray(session.actionPanel!.summaryBlocks)).toBe(true);
      expect(session.actionPanel!.summaryBlocks!.length).toBeGreaterThan(0);
    });

    it('displayOnThread() produces valid Block Kit structure with divider + section', () => {
      const service = new SummaryService();
      const session = makeSession();
      service.displayOnThread(session, '<tldr>\nTest summary\n</tldr>\nFull body');

      const blocks = session.actionPanel!.summaryBlocks!;
      expect(blocks[0]).toEqual({ type: 'divider' });
      expect(blocks[1]).toMatchObject({
        type: 'section',
        text: { type: 'mrkdwn', text: expect.stringContaining('Executive Summary') },
      });
      expect(blocks[1].text.text).toContain('Test summary');
    });

    // The thread surface is the channel-visible root message, so it carries
    // only the TL;DR. Chunking of the full text now applies to the in-thread
    // post (see summary-in-thread-post.test.ts / summary-surface-tldr.test.ts).
    it('displayOnThread() keeps the surface to divider + one section for long text', () => {
      const service = new SummaryService();
      const session = makeSession();
      const longText = `<tldr>\nshort line\n</tldr>\n${'A'.repeat(4000)}`;
      service.displayOnThread(session, longText);

      const blocks = session.actionPanel!.summaryBlocks!;
      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toEqual({ type: 'divider' });
      expect(blocks[1].text.text).toContain('short line');
      expect(blocks[1].text.text).not.toContain('AAAA');
    });

    // Regression: the LLM emits github-flavored markdown (`**bold**`, `## H2`).
    // Slack mrkdwn uses `*bold*`, `_italic_`, and has no native
    // heading syntax. Without conversion, the thread surface renders the raw
    // `##` and `**` characters verbatim. Pinning the conversion here is the
    // smallest signal that prevents that regression from returning.
    describe('buildSummaryBlocks() — markdown → Slack mrkdwn conversion (full in-thread ES)', () => {
      it('converts **bold** to *bold*; double underscores stay (identifiers, #881 B3)', () => {
        const service = new SummaryService();
        const text = (service.buildSummaryBlocks('a **bold** word and the __init__ module')[1] as any).text
          .text as string;
        expect(text).toContain('*bold*');
        expect(text).not.toContain('**bold**');
        // `__x__` used to become `_x_`, which broke `__init__` / `obj.__dict__` (summary-mrkdwn-identifiers.test.ts).
        expect(text).toContain('__init__');
      });

      it('converts ## / ### headers to *bold* lines (Slack has no native headings)', () => {
        const service = new SummaryService();
        const input = '## Executive Summary\n### 1. What was done\n- did stuff';
        const text = (service.buildSummaryBlocks(input)[1] as any).text.text as string;
        // Raw `##` / `###` must not leak into the rendered text body.
        expect(text).not.toMatch(/^##\s|\n##\s/);
        expect(text).not.toMatch(/^###\s|\n###\s/);
        expect(text).toContain('*Executive Summary*');
        expect(text).toContain('*1. What was done*');
      });

      it('preserves code fences (does not touch ** inside ```code``` blocks)', () => {
        const service = new SummaryService();
        const input = 'before\n```ts\nconst x = "**not bold**";\n```\nafter';
        const text = (service.buildSummaryBlocks(input)[1] as any).text.text as string;
        // The triple-fence must still wrap the code, and ** inside the fence
        // must NOT be rewritten to *.
        expect(text).toContain('```');
        expect(text).toContain('**not bold**');
      });

      it('strips the language tag from fenced code blocks (```ts → ```)', () => {
        const service = new SummaryService();
        const input = '```bash\necho hi\n```';
        const text = (service.buildSummaryBlocks(input)[1] as any).text.text as string;
        // Slack mrkdwn fenced blocks have no language; the `bash` tag must be
        // stripped so it doesn't appear as plain text on the first fence line.
        expect(text).not.toContain('```bash');
        expect(text).toContain('```');
        expect(text).toContain('echo hi');
      });
    });

    // Trace: S3, Section 3a→3b — Contract
    it('buildPrompt() includes session link context', () => {
      const service = new SummaryService();
      const session = makeSession({
        links: {
          issue: { url: 'https://jira.example.com/BUG-42', type: 'issue', provider: 'jira', title: 'Critical Bug' },
        },
      });

      const prompt = service.buildPrompt(session);

      expect(prompt).toContain('BUG-42');
      expect(prompt).toContain('Critical Bug');
      expect(prompt).toContain(SUMMARY_PROMPT);
    });

    it('buildPrompt() includes context header and base prompt when no links', () => {
      const service = new SummaryService();
      const session = makeSession();

      const prompt = service.buildPrompt(session);

      expect(prompt).toContain('## Session Context');
      expect(prompt).toContain('No active issues or PRs linked');
      expect(prompt).toContain(SUMMARY_PROMPT);
    });

    it('default forkExecutor returns prompt text as stub', async () => {
      const service = new SummaryService(); // no forkExecutor → stub
      const session = makeSession();

      const result = await service.execute(session);

      expect(result).toContain(SUMMARY_PROMPT);
    });

    // Pins the user-facing fix: the prompt must demand *concrete* work
    // artifacts (file paths, commands, commit/PR/issue numbers) instead of a
    // 1–2-sentence abstract recap. Without this, even a correctly-forked
    // session produces generic output that does not reflect actual work.
    describe('SUMMARY_PROMPT content shape', () => {
      it('demands concrete work artifacts, not abstract recap', () => {
        // The prompt must explicitly call out artifacts beyond "issue/PR". The
        // pre-fix prompt only mentioned issue/PR, leaving the model to recap
        // abstractly when neither was linked. The post-fix prompt must also
        // demand file paths and either commands or commits — i.e. *what the
        // assistant actually did*, not just *what was linked*.
        const lower = SUMMARY_PROMPT.toLowerCase();
        expect(lower).toMatch(/file/); // file paths
        expect(lower).toMatch(/command|commit/); // commands run or commits made
        // And it must explicitly tell the model to be specific/concrete.
        expect(lower).toMatch(/specific|concrete/);
      });

      it('does NOT cap the work-summary section at 1-2 sentences', () => {
        // The previous prompt said "Status: ... (1-2 sentences)" which forced
        // a generic abstract status. The new prompt must not cap the work
        // recap that tightly.
        expect(SUMMARY_PROMPT).not.toMatch(/1-?2 sentences?/i);
      });

      it('keeps the no-tools / no-external-calls guard', () => {
        // dispatchOneShot runs with tools: [] — the prompt must not invite the
        // model to try fetching git/PR state at runtime.
        expect(SUMMARY_PROMPT.toLowerCase()).toContain('not');
        expect(SUMMARY_PROMPT.toLowerCase()).toMatch(/tool|api|external/);
      });

      it('keeps the conversation-language directive', () => {
        // We never want a Korean session summarized in English or vice versa.
        expect(SUMMARY_PROMPT.toLowerCase()).toMatch(/same language|conversation.+language|language.+conversation/);
      });
    });
  });

  // S5: Summary Clear on New User Input
  describe('S5 — Summary Clear', () => {
    // Trace: S5, Section 3b
    it('clearDisplay() removes summaryBlocks from actionPanel', () => {
      const service = new SummaryService();
      const session = makeSession();
      // First display something
      service.displayOnThread(session, 'Some summary');
      expect(session.actionPanel!.summaryBlocks).toBeDefined();

      // Then clear
      service.clearDisplay(session);
      expect(session.actionPanel!.summaryBlocks).toBeUndefined();
    });

    // Trace: S5, Section 5
    it('clearDisplay() is a no-op if no summary displayed', () => {
      const service = new SummaryService();
      const session = makeSession();
      // No summary was ever displayed
      expect(() => service.clearDisplay(session)).not.toThrow();
      expect(session.actionPanel!.summaryBlocks).toBeUndefined();
    });
  });
});

// #904 review round 8 (astra-zhuge P1): a summary query the safeguards blocked
// halts the session through the host (the fork rethrows it).
describe('SummaryService — safeguards block on the summary query', () => {
  it('reports the flag for the session and returns null', async () => {
    const onSafeguardFlag = vi.fn();
    const fork: ForkExecutor = vi.fn(async () => {
      throw new Error(
        "API Error: Opus 5.5 (1M context)'s safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nDetails: `[reasoning_extraction]`\n\nRequest ID: req_sum",
      );
    });
    const service = new SummaryService(fork, undefined, { onSafeguardFlag });
    const session = { isActive: true, sessionId: 's1', channelId: 'C1', threadTs: '1.1' } as SummarySessionInfo;

    await expect(service.execute(session)).resolves.toBeNull();

    expect(onSafeguardFlag).toHaveBeenCalledWith(session, expect.objectContaining({ detail: 'reasoning_extraction' }));
  });
});
