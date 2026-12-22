import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../user-skill-store', () => ({ listUserSkills: vi.fn(() => []) }));

import { listUserSkills } from '../../../user-skill-store';
import { SkillsHandler } from '../skills-handler';

/**
 * `skills list` takes the leading `/` like every other bare command — the dashboard's `/` menu inserts `/skills
 * list` (composer-menus.ts) — and the slash form must reach the same list, not fall through as unhandled.
 */
describe('SkillsHandler — /skills list', () => {
  it.each([
    'skills',
    '/skills',
    'skill',
    '/SKILL',
    'skills list',
    '/skills list',
    'skill list',
    '/SKILLS LIST',
  ])('“%s” is claimed and answered', async (text) => {
    const h = new SkillsHandler();
    expect(h.canHandle(text)).toBe(true);
    const say = vi.fn().mockResolvedValue(undefined);
    const result = await h.execute({ text, user: 'U1', say, threadTs: '1.1', channel: 'C1' } as never);
    expect(result.handled).toBe(true);
    expect(say).toHaveBeenCalledTimes(1);
  });

  it('with no personal skill: one plain-text empty state, no blocks', async () => {
    const h = new SkillsHandler();
    const say = vi.fn().mockResolvedValue(undefined);
    const result = await h.execute({ text: 'skill', user: 'U1', say, threadTs: '1.1', channel: 'C1' } as never);
    expect(result.handled).toBe(true);
    expect(say.mock.calls[0][0].blocks).toBeUndefined();
  });

  it('with personal skills: the shared skill-list blocks and fallback, one section per skill', async () => {
    vi.mocked(listUserSkills).mockReturnValueOnce([
      { name: 'deploy', description: 'dev 배포', isSingleFile: true },
      { name: 'qa', description: 'dev QA', isSingleFile: true },
    ]);
    const h = new SkillsHandler();
    const say = vi.fn().mockResolvedValue(undefined);
    const result = await h.execute({ text: 'skill', user: 'U1', say, threadTs: '1.1', channel: 'C1' } as never);
    expect(result.handled).toBe(true);
    const msg = say.mock.calls[0][0];
    expect(msg.text).toContain('Personal Skills (2)');
    expect(msg.blocks).toHaveLength(2);
    expect(JSON.stringify(msg.blocks)).toContain('deploy');
    expect(JSON.stringify(msg.blocks)).toContain('qa');
    expect(JSON.stringify(msg)).not.toContain('Phase');
  });

  it('other text is not claimed', () => {
    expect(new SkillsHandler().canHandle('skills are great')).toBe(false);
  });
});
