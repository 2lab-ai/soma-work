/** The line a thread shows when a task saves to its project's memory. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerDisplayCatalog, translateText } from '@soma/common/i18n';
import { ToolFormatter } from '@soma/slack/tool-formatter';
import { describe, expect, it } from 'vitest';

// The English catalog src/index.ts loads (`@soma/common/i18n-en`).
const CATALOG = join(__dirname, '../../../packages/common/src/i18n-catalog');
registerDisplayCatalog('en', JSON.parse(readFileSync(join(CATALOG, 'en-text.json'), 'utf8')));

const RUN = 'mcp__model-command__run';
const save = (title: unknown) => ({
  commandId: 'PROJECT_MEMORY',
  params: { op: 'add', kind: 'decision', title, body: 'Why it was decided.' },
});
const toolUse = (input: unknown, name = RUN) => [{ type: 'tool_use', id: 'tu_1', name, input }];
const LINE = '🧠 *프로젝트 메모리에 저장:* "Release from main only"';

describe('ToolFormatter — a save to a project’s memory', () => {
  it('shows the title in every mode, hidden too, and not the text', () => {
    const input = save('Release from main only');
    expect(ToolFormatter.formatMcpTool(RUN, input)).toBe(LINE);
    for (const mode of ['detail', 'compact', 'hidden'] as const) {
      const shown = ToolFormatter.formatToolUse(toolUse(input), mode);
      expect(shown, mode).toContain(LINE);
      expect(shown, mode).not.toContain('Why it was decided');
    }
  });

  it('keeps to one short line, whatever the title holds', () => {
    const shown = ToolFormatter.formatToolUse(toolUse(save(`one\n\`two\`  ${'x'.repeat(300)}`)), 'hidden');
    expect(shown).not.toMatch(/[\n`]/);
    expect(shown).toContain('one two xxx');
    expect(shown.length).toBeLessThan(120);
  });

  it('is English for a person who reads English, a Korean title too', () => {
    const line = ToolFormatter.formatMcpTool(RUN, save('main에서만 배포한다'));
    expect(translateText(line, 'en')).toBe('🧠 *Saved to project memory:* "main에서만 배포한다"');
  });

  it('a title that is no text breaks nothing', () => {
    for (const title of [undefined, null, 7, { a: 1 }]) {
      expect(ToolFormatter.formatToolUse(toolUse(save(title)), 'hidden')).toContain('프로젝트 메모리에 저장');
    }
    expect(ToolFormatter.formatToolUse(toolUse({ commandId: 'PROJECT_MEMORY' }), 'hidden')).toBe('');
  });

  it('says nothing of what is no save: reading, a proposal, another server’s tool', () => {
    for (const op of ['list', 'get', 'update', 'remove', 'propose']) {
      const input = { commandId: 'PROJECT_MEMORY', params: { op, title: 'Release' } };
      expect(ToolFormatter.formatToolUse(toolUse(input), 'hidden'), op).toBe('');
      expect(ToolFormatter.formatToolUse(toolUse(input), 'detail'), op).not.toContain('프로젝트 메모리에 저장');
    }
    expect(ToolFormatter.formatToolUse(toolUse(save('x'), 'mcp__other__run'), 'hidden')).toBe('');
  });

  it('a save to personal memory reads as before', () => {
    const personal = { commandId: 'SAVE_MEMORY', params: { action: 'add', content: 'likes short answers a lot' } };
    expect(ToolFormatter.formatToolUse(toolUse(personal), 'hidden')).toMatch(/`likes short answers`.*기억할 것입니다/);
  });
});
