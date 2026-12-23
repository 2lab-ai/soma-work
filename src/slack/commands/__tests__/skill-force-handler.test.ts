import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setAdmittedPluginNames } from '../../../plugin/admitted-plugin-names';
import { hasTextBesidesSkillRefs, SkillForceHandler } from '../skill-force-handler';

// The PLUGINS_DIR plugins these tests mount are ones PluginManager admitted on a real host. A
// directory that is not admitted is not served (see src/plugin/__tests__/admitted-plugin-names.test.ts).
beforeEach(() => setAdmittedPluginNames(['stv', 'superpowers', 'custom', 'foo', 'bar']));

// Mock fs module
vi.mock('node:fs');

// Mock env-paths
vi.mock('../../../env-paths', () => ({
  PLUGINS_DIR: '/mock/plugins',
  DATA_DIR: '/mock/data',
}));

// Mock path-utils
vi.mock('../../../path-utils', () => ({
  isSafePathSegment: (s: string) => !!s && !s.includes('/') && !s.includes('..'),
}));

describe('SkillForceHandler', () => {
  const handler = new SkillForceHandler();
  const mockSay = vi.fn().mockResolvedValue({ ts: '1' });

  const makeCtx = (text: string) => ({
    user: 'U1',
    channel: 'C1',
    threadTs: '171.100',
    text,
    say: mockSay,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 2026-11-26 — the dashboard goal composer splits an objective only on a skill that exists (not the bare pattern).
  describe('skillExists()', () => {
    it('a qualified or bare token that resolves to a SKILL.md on disk', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local/skills/z/SKILL.md'));
      expect(handler.skillExists('$local:z')).toBe(true);
      expect(handler.skillExists('$z')).toBe(true);
    });

    it('a `$a:b` token in prose that names no skill is none (canHandle would claim it)', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(handler.canHandle('$REDIS_HOST:6379')).toBe(true);
      expect(handler.skillExists('$REDIS_HOST:6379')).toBe(false);
      expect(handler.skillExists('$local:nope')).toBe(false);
      expect(handler.skillExists('$nope')).toBe(false);
      expect(handler.skillExists('$20')).toBe(false);
    });
  });

  describe('canHandle()', () => {
    it('matches "$local:z"', () => {
      expect(handler.canHandle('$local:z')).toBe(true);
    });

    it('matches "$local:zcheck"', () => {
      expect(handler.canHandle('$local:zcheck')).toBe(true);
    });

    it('matches "$stv:new-task"', () => {
      expect(handler.canHandle('$stv:new-task')).toBe(true);
    });

    it('matches "$superpowers:brainstorming"', () => {
      expect(handler.canHandle('$superpowers:brainstorming')).toBe(true);
    });

    it('matches text containing $local:z', () => {
      expect(handler.canHandle('이거 $local:z 해줘')).toBe(true);
    });

    it('matches text starting with $stv:new-task', () => {
      expect(handler.canHandle('$stv:new-task 해줘')).toBe(true);
    });

    it('matches multiple skill references', () => {
      expect(handler.canHandle('$local:zcheck 하고 $local:ztrace 해줘')).toBe(true);
    });

    it('matches mixed plugin references', () => {
      expect(handler.canHandle('$local:z 하고 $stv:debug 해줘')).toBe(true);
    });

    it('does NOT match plain text', () => {
      expect(handler.canHandle('hello world')).toBe(false);
    });

    it('does NOT match $model', () => {
      expect(handler.canHandle('$model opus')).toBe(false);
    });

    it('does NOT match $verbosity', () => {
      expect(handler.canHandle('$verbosity compact')).toBe(false);
    });

    it('does NOT match $effort', () => {
      expect(handler.canHandle('$effort high')).toBe(false);
    });

    it('does NOT match partial $local without colon', () => {
      expect(handler.canHandle('$local something')).toBe(false);
    });

    // Bare $skill shorthand tests — fallback chain
    // Resolution priority: user → local → stv → superpowers → other plugins (PLUGINS_DIR scan)

    it('matches bare "$z" when local skill exists on disk', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local/skills/z/SKILL.md'));
      expect(handler.canHandle('$z')).toBe(true);
    });

    it('matches bare "$z 해줘" when local skill exists', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local/skills/z/SKILL.md'));
      expect(handler.canHandle('$z 해줘')).toBe(true);
    });

    it('matches bare "$z" when only stv plugin owns it (fallback chain)', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === '/mock/plugins/stv/skills/z/SKILL.md');
      expect(handler.canHandle('$z')).toBe(true);
    });

    it('matches bare "$z" when only superpowers plugin owns it (fallback chain)', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === '/mock/plugins/superpowers/skills/z/SKILL.md');
      expect(handler.canHandle('$z')).toBe(true);
    });

    it('matches bare "$z" via PLUGINS_DIR scan when found in unlisted plugin', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        return s === '/mock/plugins' || s === '/mock/plugins/custom/skills/z/SKILL.md';
      });
      vi.mocked(fs.readdirSync).mockReturnValue([{ name: 'custom', isDirectory: () => true } as any] as any);
      expect(handler.canHandle('$z')).toBe(true);
    });

    it('matches bare "$z" via user namespace when userId provided', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === '/mock/data/U1/skills/z/SKILL.md');
      expect(handler.canHandle('$z', 'U1')).toBe(true);
    });

    it('does NOT match bare "$z" via user namespace when userId absent', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === '/mock/data/U1/skills/z/SKILL.md');
      // No userId → user slot is skipped per spec; nothing else owns "z" → false.
      expect(handler.canHandle('$z')).toBe(false);
    });

    it('does NOT match bare "$model" when no namespace owns it', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(handler.canHandle('$model opus')).toBe(false);
    });

    // A retired skill name typed by habit resolves to its successor, like a stored autoskill does.
    it('matches bare "$using-govuk" through its successor using-zwriting', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local/skills/using-zwriting/SKILL.md'));
      expect(handler.canHandle('$using-govuk')).toBe(true);
      expect(handler.canHandle('$structurize 해줘')).toBe(true);
    });

    it('does NOT alias a retired name when the successor is missing too', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(handler.canHandle('$using-eli5')).toBe(false);
    });

    it('does NOT match bare "$nonexistent" when no namespace owns it', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(handler.canHandle('$nonexistent')).toBe(false);
    });

    it('matches bare "$z" when ambiguous across multiple plugins (so execute can surface error)', () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        return (
          s === '/mock/plugins' ||
          s === '/mock/plugins/foo/skills/z/SKILL.md' ||
          s === '/mock/plugins/bar/skills/z/SKILL.md'
        );
      });
      vi.mocked(fs.readdirSync).mockReturnValue([
        { name: 'foo', isDirectory: () => true } as any,
        { name: 'bar', isDirectory: () => true } as any,
      ] as any);
      expect(handler.canHandle('$z')).toBe(true);
    });

    it('matches "$user:my-skill" (qualified user namespace)', () => {
      expect(handler.canHandle('$user:my-skill')).toBe(true);
    });

    // Known-directive blacklist — bare $word that names a sibling command
    // handler (`$model`, `$effort`, etc.) must NOT trigger fs probing.
    it('does NOT probe filesystem for bare directive names like "$model"', () => {
      const existsSpy = vi.mocked(fs.existsSync);
      existsSpy.mockReturnValue(true); // would match anything if probed
      expect(handler.canHandle('$model opus')).toBe(false);
      expect(existsSpy).not.toHaveBeenCalled();
    });

    it('does NOT probe filesystem for bare "$verbosity"', () => {
      const existsSpy = vi.mocked(fs.existsSync);
      existsSpy.mockReturnValue(true);
      expect(handler.canHandle('$verbosity compact')).toBe(false);
      expect(existsSpy).not.toHaveBeenCalled();
    });

    it('does NOT probe filesystem for bare "$effort"', () => {
      const existsSpy = vi.mocked(fs.existsSync);
      existsSpy.mockReturnValue(true);
      expect(handler.canHandle('$effort high')).toBe(false);
      expect(existsSpy).not.toHaveBeenCalled();
    });

    it('still allows qualified "$user:effort" even though "effort" is blacklisted', () => {
      // Blacklist only applies to bare resolution; qualified explicitly names
      // the namespace, so a user with a literal `effort` skill stays reachable.
      expect(handler.canHandle('$user:effort')).toBe(true);
    });
  });

  describe('execute()', () => {
    // #857 — the `local` namespace also holds the soma-work harness plugin (src/local-harness, plugin `local`):
    // a name zworkflow does not have resolves there.
    it('$local:auto-es reads the harness plugin when zworkflow has no such skill', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local-harness/skills/auto-es/SKILL.md'));
      vi.mocked(fs.readFileSync).mockImplementation((p) => {
        if (String(p).includes('local-harness/skills/auto-es/SKILL.md')) return '# auto-es';
        throw new Error(`unexpected read ${String(p)}`);
      });

      const result = await handler.execute(makeCtx('$local:auto-es'));

      expect(result.handled).toBe(true);
      expect(result.continueWithPrompt).toContain('<local:auto-es>');
      expect(result.continueWithPrompt).toContain('# auto-es');
      expect(result.continueWithPrompt).toMatch(/local-harness[\\/]skills[\\/]auto-es/);
    });

    it('embeds single local skill content via continueWithPrompt', async () => {
      const skillContent = '# Z Skill\nDo the thing.';
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(skillContent);

      const result = await handler.execute(makeCtx('$local:z'));

      expect(result.handled).toBe(true);
      expect(result.continueWithPrompt).toBeDefined();
      expect(result.continueWithPrompt).toContain('$local:z');
      expect(result.continueWithPrompt).toContain('<invoked_skills>');
      expect(result.continueWithPrompt).toContain('<local:z>');
      expect(result.continueWithPrompt).toContain(skillContent);
      expect(result.continueWithPrompt).toContain('</local:z>');
      expect(result.continueWithPrompt).toContain('</invoked_skills>');
    });

    // Claude Code's Skill tool prefixes a loaded skill with its base directory;
    // bundled skills rely on it to locate their scripts because
    // CLAUDE_PLUGIN_ROOT is not set in bot-session shells. Forced injection
    // must carry the same line right after the opening tag.
    it('prefixes a forced skill block with its base directory', async () => {
      const skillContent = '# Z Skill\nDo the thing.';
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(skillContent);

      const result = await handler.execute(makeCtx('$local:z'));

      const expectedDir = path.resolve(__dirname, '..', '..', '..', 'local', 'skills', 'z');
      expect(result.continueWithPrompt).toContain(
        `<local:z>\nBase directory for this skill: ${expectedDir}\n\n${skillContent}\n</local:z>`,
      );
    });

    it('prefixes a nested skill block with its own base directory', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
        const p = String(filePath);
        if (p.includes('/z/')) return '# Z\nDelegate to $stv:debug.';
        if (p.includes('/debug/')) return '# Debug';
        return '';
      });

      const result = await handler.execute(makeCtx('$local:z'));

      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain(
        '<stv:debug>\nBase directory for this skill: /mock/plugins/stv/skills/debug\n\n# Debug\n</stv:debug>',
      );
      const expectedDir = path.resolve(__dirname, '..', '..', '..', 'local', 'skills', 'z');
      expect(prompt).toContain(
        `<local:z>\nBase directory for this skill: ${expectedDir}\n\n# Z\nDelegate to $stv:debug.\n</local:z>`,
      );
      // Nested extraction still ran on the raw content (dependency first).
      expect(prompt.indexOf('<stv:debug>')).toBeLessThan(prompt.indexOf('<local:z>'));
    });

    it('emits RPG skill-force-invocation banner (one Block Kit section) on success', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Z Skill');

      await handler.execute(makeCtx('$local:z'));

      // Find the RPG banner call by its "강제 발동" text.
      const rpgCall = mockSay.mock.calls.find((call) => String(call[0]?.text ?? '').includes('강제 발동'));
      expect(rpgCall).toBeDefined();
      expect(rpgCall![0].thread_ts).toBe('171.100');
      // #1031 ② — one section, no attachment: an attachment-only post had its
      // text copied into the body by the rendered-empty guard (shown twice).
      expect(rpgCall![0].attachments).toBeUndefined();
      expect(rpgCall![0].blocks).toEqual([{ type: 'section', text: { type: 'mrkdwn', text: rpgCall![0].text } }]);
      expect(rpgCall![0].text).toContain('`local:z`');
      expect(rpgCall![0].text).toContain('<@U1>');
    });

    it('emits RPG banner listing ALL resolved skills (multi-skill invocation)', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
        const p = String(filePath);
        if (p.includes('/z/')) return '# Z';
        if (p.includes('/debug/')) return '# Debug';
        return '';
      });

      await handler.execute(makeCtx('$local:z 하고 $stv:debug'));

      const rpgCall = mockSay.mock.calls.find((call) => String(call[0]?.text ?? '').includes('강제 발동'));
      expect(rpgCall).toBeDefined();
      const bannerText = rpgCall![0].blocks[0].text.text as string;
      expect(bannerText).toContain('`local:z`');
      expect(bannerText).toContain('`stv:debug`');
    });

    it('does NOT emit RPG banner when no skills are resolved', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      await handler.execute(makeCtx('$local:nonexistent'));

      // Only the error message should be posted; no banner.
      const rpgCall = mockSay.mock.calls.find((call) => String(call[0]?.text ?? '').includes('강제 발동'));
      expect(rpgCall).toBeUndefined();
    });

    it('uses "누군가" as caster name when user is absent', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Skill');

      await handler.execute({
        user: undefined as any,
        channel: 'C1',
        threadTs: '171.100',
        text: '$local:z',
        say: mockSay,
      });

      const rpgCall = mockSay.mock.calls.find((call) => String(call[0]?.text ?? '').includes('강제 발동'));
      expect(rpgCall).toBeDefined();
      expect(rpgCall![0].text).toContain('누군가');
    });

    it('embeds stv plugin skill', async () => {
      const skillContent = '# New Task\nCreate issues.';
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(skillContent);

      const result = await handler.execute(makeCtx('$stv:new-task'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<stv:new-task>');
      expect(prompt).toContain(skillContent);
      expect(prompt).toContain('</stv:new-task>');
    });

    it('resolves stv skills from PLUGINS_DIR', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Skill');

      await handler.execute(makeCtx('$stv:debug'));

      // Verify the path used for stv plugin (should use PLUGINS_DIR)
      expect(vi.mocked(fs.existsSync)).toHaveBeenCalledWith(
        expect.stringContaining('/mock/plugins/stv/skills/debug/SKILL.md'),
      );
    });

    it('resolves local skills from LOCAL_SKILLS_DIR', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Skill');

      await handler.execute(makeCtx('$local:z'));

      // Verify the path used for local plugin (should use __dirname-based path)
      expect(vi.mocked(fs.existsSync)).toHaveBeenCalledWith(expect.stringContaining('local/skills/z/SKILL.md'));
    });

    // The Skill tool and the skill texts name the portable plugin's skills `zworkflow:<skill>`; `$local:<skill>` keeps working.
    describe('$zworkflow:<skill> — the plugin name of src/local', () => {
      const onDisk = (...paths: string[]) =>
        vi.mocked(fs.existsSync).mockImplementation((p) => paths.some((rel) => String(p).endsWith(rel)));

      it('resolves the skill that $local:<skill> resolves', async () => {
        onDisk('/local/skills/z/SKILL.md');
        vi.mocked(fs.readFileSync).mockReturnValue('# Z Skill');

        const result = await handler.execute(makeCtx('$zworkflow:z do it'));

        expect(result.handled).toBe(true);
        expect(result.continueWithPrompt).toContain('# Z Skill');
        expect(handler.skillExists('$zworkflow:z')).toBe(true);
        expect(handler.skillExists('$zworkflow:nope')).toBe(false);
      });

      it('injects a skill once when a message uses both names', async () => {
        onDisk('/local/skills/z/SKILL.md');
        vi.mocked(fs.readFileSync).mockReturnValue('# Z Skill');

        const result = await handler.execute(makeCtx('$local:z and $zworkflow:z'));

        expect((result.continueWithPrompt as string).match(/# Z Skill/g)).toHaveLength(1);
      });

      it('resolves inside a skill text', async () => {
        onDisk('/local/skills/deploy-qa/SKILL.md', '/local/skills/qa-issue/SKILL.md');
        vi.mocked(fs.readFileSync).mockImplementation((p) =>
          String(p).includes('/deploy-qa/') ? 'For each key run $zworkflow:qa-issue <KEY>.' : '# One issue',
        );

        const result = await handler.execute(makeCtx('$deploy-qa'));

        expect(result.continueWithPrompt).toContain('# One issue');
      });

      it('never reads the harness plugin: a harness skill is $local: only', async () => {
        onDisk('/local-harness/skills/auto-es/SKILL.md');
        vi.mocked(fs.readFileSync).mockReturnValue('# auto-es');

        await handler.execute(makeCtx('$zworkflow:auto-es'));
        expect(mockSay).toHaveBeenCalledWith(
          expect.objectContaining({ text: expect.stringContaining('zworkflow:auto-es') }),
        );

        const local = await handler.execute(makeCtx('$local:auto-es'));
        expect(local.continueWithPrompt).toContain('# auto-es');
      });

      it('never reads the harness plugin, even when the portable file goes away between two looks', async () => {
        let looks = 0;
        vi.mocked(fs.existsSync).mockImplementation((p) => {
          if (String(p).endsWith('/local/skills/z/SKILL.md')) return ++looks === 1;
          return String(p).endsWith('/local-harness/skills/z/SKILL.md');
        });
        vi.mocked(fs.readFileSync).mockReturnValue('# harness z');

        const result = await handler.execute(makeCtx('$zworkflow:z'));

        expect(looks).toBeGreaterThan(1);
        expect(result.continueWithPrompt ?? '').not.toContain('# harness z');
      });

      it('never reads PLUGINS_DIR: an installed plugin called zworkflow does not answer for it', async () => {
        setAdmittedPluginNames(['zworkflow']);
        onDisk('/mock/plugins/zworkflow/skills/nope/SKILL.md');
        vi.mocked(fs.readFileSync).mockReturnValue('# someone else');

        const result = await handler.execute(makeCtx('$zworkflow:nope'));

        expect(handler.skillExists('$zworkflow:nope')).toBe(false);
        expect(result.continueWithPrompt ?? '').not.toContain('# someone else');
      });

      it('is a reserved name: a Slack user called zworkflow does not take it', async () => {
        const resolveUser = vi.fn().mockReturnValue('U0ZWORKFLOW');
        onDisk('/local/skills/z/SKILL.md', '/U0ZWORKFLOW/skills/z/SKILL.md');
        vi.mocked(fs.readFileSync).mockReturnValue('# Z Skill');

        const result = await new SkillForceHandler(resolveUser).execute(makeCtx('$zworkflow:z'));

        expect(resolveUser).not.toHaveBeenCalled();
        expect(result.continueWithPrompt).toContain('# Z Skill');
      });
    });

    it('embeds multiple skills in order', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
        const p = String(filePath);
        if (p.includes('/zcheck/')) return '# ZCheck Skill';
        if (p.includes('/ztrace/')) return '# ZTrace Skill';
        return '';
      });

      const result = await handler.execute(makeCtx('$local:zcheck 하고 $local:ztrace 해줘'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<local:zcheck>');
      expect(prompt).toContain('<local:ztrace>');
      const zcheckPos = prompt.indexOf('<local:zcheck>');
      const ztracePos = prompt.indexOf('<local:ztrace>');
      expect(zcheckPos).toBeLessThan(ztracePos);
    });

    it('handles mixed plugin skills', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
        const p = String(filePath);
        if (p.includes('/z/')) return '# Z Skill';
        if (p.includes('/debug/')) return '# Debug Skill';
        return '';
      });

      const result = await handler.execute(makeCtx('$local:z 하고 $stv:debug 해줘'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<local:z>');
      expect(prompt).toContain('<stv:debug>');
    });

    it('recursively resolves nested skill references across plugins', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
        const p = String(filePath);
        if (p.includes('/z/')) return '# Z\nDispatch to $local:zcheck for verification.';
        if (p.includes('/zcheck/')) return '# ZCheck\nVerify the PR.';
        return '';
      });

      const result = await handler.execute(makeCtx('$local:z'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<local:z>');
      expect(prompt).toContain('<local:zcheck>');
      // zcheck (dependency) should appear before z (depth-first order)
      const zcheckPos = prompt.indexOf('<local:zcheck>');
      const zPos = prompt.indexOf('<local:z>');
      expect(zcheckPos).toBeLessThan(zPos);
    });

    it('deduplicates skill references', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Skill content');

      const result = await handler.execute(makeCtx('$local:z and again $local:z'));

      expect(result.handled).toBe(true);
      const matches = (result.continueWithPrompt as string).match(/<local:z>/g);
      expect(matches).toHaveLength(1);
    });

    it('shows error when skill file not found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await handler.execute(makeCtx('$local:nonexistent'));

      expect(result.handled).toBe(true);
      expect(result.continueWithPrompt).toBeUndefined();
      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('nonexistent'),
        }),
      );
    });

    // 2026-11-13: a reply that quoted `$plugin:skill` (a skill this host does not have) was answered with
    // "not found" and never reached the model, so the user's message was lost.
    it('still delivers a message that only quotes a skill it cannot resolve', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const userText = '니가 하란대로 했어 > $local:nonexistent --preflight 실행하면 카드가 뜬다고 했잖아';

      const result = await handler.execute(makeCtx(userText));

      expect(result.handled).toBe(true);
      expect(result.continueWithPrompt).toBe(userText);
      expect(mockSay).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('nonexistent') }));
    });

    it('tells a message of skill references and flags apart from one that says more', () => {
      expect(hasTextBesidesSkillRefs('$local:nonexistent')).toBe(false);
      expect(hasTextBesidesSkillRefs('$iq-env:post-deploy --preflight')).toBe(false);
      expect(hasTextBesidesSkillRefs('$a:b $c:d --plan-only keys=x')).toBe(true);
      expect(hasTextBesidesSkillRefs('했다고 $iq-env:post-deploy')).toBe(true);
      expect(hasTextBesidesSkillRefs('  $local:z  ')).toBe(false);
    });

    it('preserves original user text before invoked_skills block', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Skill');

      const userText = '이 기능 구현해줘 $local:z';
      const result = await handler.execute(makeCtx(userText));

      expect(result.continueWithPrompt).toMatch(/^이 기능 구현해줘 \$local:z\n\n<invoked_skills>/);
    });

    it('handles partial failure gracefully', async () => {
      vi.mocked(fs.existsSync).mockImplementation((filePath) => {
        return String(filePath).includes('/z/');
      });
      vi.mocked(fs.readFileSync).mockReturnValue('# Z Skill');

      const result = await handler.execute(makeCtx('$local:z and $local:nonexistent'));

      expect(result.handled).toBe(true);
      expect(result.continueWithPrompt).toContain('<local:z>');
      expect(result.continueWithPrompt).not.toContain('<local:nonexistent>');
    });

    it('works when $skill is at sentence start', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Skill');

      const result = await handler.execute(makeCtx('$stv:new-task 이거 해줘'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toMatch(/^\$stv:new-task 이거 해줘\n\n<invoked_skills>/);
      expect(prompt).toContain('<stv:new-task>');
    });

    // Bare $skill execute tests — fallback chain
    // Resolution priority: user → local → stv → superpowers → other plugins (PLUGINS_DIR scan)

    it('resolves bare "$z" to user:z when user namespace owns it (highest priority)', async () => {
      // ctx.user='U1' is provided by makeCtx; everything-true mock means user slot wins.
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# Z User');

      const result = await handler.execute(makeCtx('$z'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      // Owner-aware tag: user-namespace skills carry the resolved owner uid so
      // borrowed skills from different owners can't collide (cross-user feature).
      expect(prompt).toContain('<user:U1:z>');
      expect(prompt).toContain('# Z User');
    });

    it('resolves bare "$z" to local:z when user namespace empty', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local/skills/z/SKILL.md'));
      vi.mocked(fs.readFileSync).mockReturnValue('# Z Local');

      const result = await handler.execute(makeCtx('$z'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<local:z>');
      expect(prompt).toContain('# Z Local');
    });

    it('resolves bare "$z" to stv:z when only stv plugin owns it', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === '/mock/plugins/stv/skills/z/SKILL.md');
      vi.mocked(fs.readFileSync).mockReturnValue('# Z STV');

      const result = await handler.execute(makeCtx('$z'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<stv:z>');
    });

    it('resolves bare "$z" to superpowers:z when only superpowers owns it', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === '/mock/plugins/superpowers/skills/z/SKILL.md');
      vi.mocked(fs.readFileSync).mockReturnValue('# Z SP');

      const result = await handler.execute(makeCtx('$z'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<superpowers:z>');
    });

    it('resolves bare "$z" via PLUGINS_DIR scan when found in unlisted plugin', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        return s === '/mock/plugins' || s === '/mock/plugins/custom/skills/z/SKILL.md';
      });
      vi.mocked(fs.readdirSync).mockReturnValue([{ name: 'custom', isDirectory: () => true } as any] as any);
      vi.mocked(fs.readFileSync).mockReturnValue('# Z Custom');

      const result = await handler.execute(makeCtx('$z'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<custom:z>');
    });

    it('reports ambiguous error and skips invocation when bare "$z" matches multiple plugins', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        return (
          s === '/mock/plugins' ||
          s === '/mock/plugins/foo/skills/z/SKILL.md' ||
          s === '/mock/plugins/bar/skills/z/SKILL.md'
        );
      });
      vi.mocked(fs.readdirSync).mockReturnValue([
        { name: 'foo', isDirectory: () => true } as any,
        { name: 'bar', isDirectory: () => true } as any,
      ] as any);

      const result = await handler.execute(makeCtx('$z'));

      expect(result.handled).toBe(true);
      expect(result.continueWithPrompt).toBeUndefined();
      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('모호한'),
        }),
      );
      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('foo:z'),
        }),
      );
    });

    it('skips user namespace when userId absent and falls through to local', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local/skills/z/SKILL.md'));
      vi.mocked(fs.readFileSync).mockReturnValue('# Z Local');

      const result = await handler.execute({
        user: undefined as any,
        channel: 'C1',
        threadTs: '171.100',
        text: '$z',
        say: mockSay,
      });

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      expect(prompt).toContain('<local:z>');
      // Crucially, no user-path probing happened
      const userPathProbed = vi.mocked(fs.existsSync).mock.calls.some((c) => String(c[0]).startsWith('/mock/data/'));
      expect(userPathProbed).toBe(false);
    });

    it('returns handled:false when bare "$z" cannot be resolved anywhere', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await handler.execute(makeCtx('$z'));

      // handled:false lets the message fall through to subsequent handlers/Claude.
      expect(result.handled).toBe(false);
      expect(result.continueWithPrompt).toBeUndefined();
    });

    it('deduplicates bare "$z" and qualified "$local:z" when both resolve to local', async () => {
      // Only local owns "z" → bare $z resolves to local:z, same key as $local:z → dedup.
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes('local/skills/z/SKILL.md'));
      vi.mocked(fs.readFileSync).mockReturnValue('# Z');

      const result = await handler.execute(makeCtx('$z and $local:z'));

      expect(result.handled).toBe(true);
      const matches = (result.continueWithPrompt as string).match(/<local:z>/g);
      expect(matches).toHaveLength(1);
    });

    // User skill tests
    it('resolves $user:my-skill from user data directory', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('# My Skill');

      const result = await handler.execute(makeCtx('$user:my-skill'));

      expect(result.handled).toBe(true);
      const prompt = result.continueWithPrompt as string;
      // Owner-aware tag carries the resolved owner uid (cross-user feature).
      expect(prompt).toContain('<user:U1:my-skill>');
      expect(vi.mocked(fs.existsSync)).toHaveBeenCalledWith(
        expect.stringContaining('/mock/data/U1/skills/my-skill/SKILL.md'),
      );
    });

    it('shows error when user skill not found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      const result = await handler.execute(makeCtx('$user:nonexistent'));

      expect(result.handled).toBe(true);
      expect(result.continueWithPrompt).toBeUndefined();
      expect(mockSay).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('nonexistent'),
        }),
      );
    });
  });
});
