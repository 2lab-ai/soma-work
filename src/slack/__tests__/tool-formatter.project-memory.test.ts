/** The line a thread shows when a task saves to its project's memory. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerDisplayCatalog, translateText } from '@soma/common/i18n';
import {
  MEMORY_REMOVE_REFUSED,
  MEMORY_SAVE_REFUSED,
  PROJECT_SAVE_PROPOSED,
  PROJECT_SAVE_REFUSED,
  projectSaveLine,
  saveOutcomeOf,
  ToolFormatter,
} from '@soma/slack/tool-formatter';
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
/** The answer of a model command, as the thread's formatter gets it. */
const answered = (commandId: string, payload: object | undefined, ok = true) => ({
  toolName: RUN,
  toolUseId: 'tu_1',
  result: [{ type: 'text', text: JSON.stringify({ type: 'model_command_result', commandId, ok, payload }) }],
});
const LINE = '🧠 *프로젝트 메모리에 저장:* "Release from main only"';

describe('ToolFormatter — a save to a project’s memory', () => {
  it('is one line with the title and not the text, and the call says neither: nothing is saved yet', () => {
    const input = save('Release from main only');
    expect(projectSaveLine(input)).toBe(LINE);
    for (const mode of ['detail', 'verbose', 'compact', 'hidden'] as const) {
      const shown = ToolFormatter.formatToolUse(toolUse(input), mode);
      expect(shown, mode).not.toMatch(/프로젝트 메모리에 저장|Release from main|Why it was decided/);
    }
    expect(ToolFormatter.formatToolUse(toolUse(input), 'hidden')).toBe('');
  });

  it('keeps to one short line, whatever the title holds', () => {
    const shown = projectSaveLine(save(`one\n\`two\`  ${'x'.repeat(300)}`));
    expect(shown).not.toMatch(/[\n`]/);
    expect(shown).toContain('one two xxx');
    expect(shown.length).toBeLessThan(120);
  });

  it('calls nobody and links nowhere: a title is shown as it is written', () => {
    const words = '<!channel> <@U0OTHER> <https://example.com|a & b>';
    const plain = '&lt;!channel&gt; &lt;@U0OTHER&gt; &lt;https://example.com|a &amp; b&gt;';
    expect(projectSaveLine(save(words))).toContain(`"${plain}"`);
    expect(projectSaveLine(save(words))).not.toMatch(/<[!@h]/);
    // The cut is made before: it leaves no half of an escape.
    expect(projectSaveLine(save(`${'x'.repeat(79)}<!here>`))).toContain(`${'x'.repeat(79)}&lt;..."`);
  });

  it('is English for a person who reads English, a Korean title too', () => {
    const line = projectSaveLine(save('main에서만 배포한다'));
    expect(translateText(line, 'en')).toBe('🧠 *Saved to project memory:* "main에서만 배포한다"');
    expect(translateText(PROJECT_SAVE_REFUSED, 'en')).toBe('⚠️ *Could not save to project memory*');
    expect(translateText(PROJECT_SAVE_PROPOSED, 'en')).toBe('📝 *Kept as a proposal for the project’s owner*');
  });

  it('a title that is no text breaks nothing', () => {
    for (const title of [undefined, null, 7, { a: 1 }, { toString: 1 }]) {
      expect(projectSaveLine(save(title))).toContain('프로젝트 메모리에 저장');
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

  it('shows no secret of a title, whole or cut short: the memory takes it out only when it saves', () => {
    // Shaped like a token, and put together here so that no file holds one.
    const token = `ghp_${'a1B2'.repeat(6)}`;
    expect(projectSaveLine(save(`Deploy with ${token}`))).toBe('🧠 *프로젝트 메모리에 저장:* "Deploy with [REDACTED]"');
    const personal = { commandId: 'SAVE_MEMORY', params: { action: 'add', content: `${token} is the key` } };
    expect(projectSaveLine(save(`${'x'.repeat(65)} ${token}`))).not.toContain('ghp_');
    expect(saveOutcomeOf(RUN, personal)?.(answered('SAVE_MEMORY', { ok: true }))).not.toContain('ghp_');
    for (const input of [save(`${'x'.repeat(65)} ${token}`), personal]) {
      for (const mode of ['detail', 'verbose', 'compact', 'hidden'] as const) {
        expect(ToolFormatter.formatToolUse(toolUse(input), mode), `${input.commandId} ${mode}`).not.toContain('ghp_');
      }
    }
  });

  it('shows of any other call which it is, and none of its words nor of its answer: others may read the thread', () => {
    const words = { title: 'WORDS', body: 'WORDS', text: 'WORDS', reason: 'WORDS' };
    for (const mode of ['detail', 'verbose'] as const) {
      const update = { commandId: 'PROJECT_MEMORY', params: { op: 'update', id: 'm-1', rev: 1, ...words } };
      const propose = { commandId: 'PROJECT_MEMORY', params: { op: 'propose', target: 'goal', ...words } };
      const shown = [update, propose].map((input) => ToolFormatter.formatToolUse(toolUse(input), mode));
      expect(shown[0]).toMatch(/PROJECT_MEMORY.*"op": "update".*"id": "m-1"/s);
      expect(shown[1]).toMatch(/PROJECT_MEMORY.*"op": "propose".*"target": "goal"/s);
      expect(shown.join('\n')).not.toContain('WORDS');
      // Words where an id, an operation or a target belongs: the command refuses them, after the thread has shown them.
      const misplaced = { commandId: 'PROJECT_MEMORY', params: { op: 'WORDS', id: 'WORDS', target: 'WORDS' } };
      expect(ToolFormatter.formatToolUse(toolUse(misplaced), mode)).not.toContain('WORDS');
    }
    // One line each: the parameters are left out. A call whose parameters came as text (the command refuses it) too.
    for (const params of [{ op: 'propose', ...words }, '{"text":"WORDS"}']) {
      const shown = ToolFormatter.formatToolUse(toolUse({ commandId: 'PROJECT_MEMORY', params }), 'compact');
      expect(shown).toContain('PROJECT_MEMORY');
      expect(shown).not.toContain('WORDS');
    }
    const answer = (commandId: string) => ({
      toolName: RUN,
      toolUseId: 'tu_1',
      result: [
        {
          type: 'text',
          text: JSON.stringify({
            type: 'model_command_result',
            commandId,
            ok: true,
            payload: { ok: true, message: 'WORDS' },
          }),
        },
      ],
    });
    const mine = ToolFormatter.formatToolResult(answer('PROJECT_MEMORY'), 1200);
    expect(mine).toContain('🟢 *MCP Result: model-command → run* (1.2s)');
    expect(mine).not.toContain('WORDS');
    expect(ToolFormatter.formatToolResult(answer('GET_SESSION'), 1200)).toContain('WORDS');
  });

  it('a change the memory refused is not shown as done, nor why it was refused', () => {
    const answer = (commandId: string, payload: object) => ({
      toolName: RUN,
      toolUseId: 'tu_1',
      result: [{ type: 'text', text: JSON.stringify({ type: 'model_command_result', commandId, ok: true, payload }) }],
    });
    const refused = ToolFormatter.formatToolResult(answer('PROJECT_MEMORY', { ok: false, message: 'WORDS' }), 1200);
    expect(refused).toContain('🔴 *MCP Result: model-command → run* (1.2s)');
    expect(refused).not.toContain('WORDS');
    const done = ToolFormatter.formatToolResult(answer('PROJECT_MEMORY', { ok: true, message: 'WORDS' }), 1200);
    expect(done).toContain('🟢 *MCP Result: model-command → run* (1.2s)');
    // Nor is one that does not say that it was done.
    expect(ToolFormatter.formatToolResult(answer('PROJECT_MEMORY', { message: 'WORDS' }), 1200)).toContain('🔴');
    // Only the project memory's answers are read this way.
    expect(ToolFormatter.formatToolResult(answer('GET_SESSION', { ok: false }), 1200)).toContain('🟢');
  });

  it('another call shows its parameters as they are', () => {
    const sha = 'a1b2c3d4'.repeat(5);
    const input = { commandId: 'GET_SESSION', params: { sha } };
    expect(ToolFormatter.formatToolUse(toolUse(input), 'verbose')).toContain(sha);
  });

  it('a change kept as a proposal is no failure', () => {
    const kept = answered('PROJECT_MEMORY', { ok: false, proposed: true, message: 'WORDS' });
    expect(ToolFormatter.formatToolResult(kept, 1200)).toContain('🟢 *MCP Result: model-command → run* (1.2s)');
  });

  it('personal memory: the call says nothing of it; the thread is told once it was saved, or that it was not', () => {
    const personal = { commandId: 'SAVE_MEMORY', params: { action: 'add', content: 'likes short answers a lot' } };
    for (const mode of ['detail', 'verbose', 'compact', 'hidden'] as const) {
      expect(ToolFormatter.formatToolUse(toolUse(personal), mode), mode).not.toMatch(/기억할 것입니다|likes short/);
    }
    const outcome = saveOutcomeOf(RUN, personal);
    // Others may read the thread: not a word of what is kept of the person.
    const saved = outcome?.(answered('SAVE_MEMORY', { ok: true })) ?? '';
    expect(saved).toMatch(/이것을 기억할 것입니다/);
    expect(saved).not.toMatch(/likes|short/);
    // A project's task has no personal memory; a full one takes no more.
    expect(outcome?.(answered('SAVE_MEMORY', undefined, false))).toBe(MEMORY_SAVE_REFUSED);
    expect(outcome?.(answered('SAVE_MEMORY', { ok: false }))).toBe(MEMORY_SAVE_REFUSED);
    expect(translateText(MEMORY_SAVE_REFUSED, 'en')).toBe('⚠️ *Could not remember this*');
    // One that could not forget is a failure, without the words it looked for.
    const missing = ToolFormatter.formatToolResult(
      answered('SAVE_MEMORY', { ok: false, message: 'No entry matches likes tea' }),
      1200,
    );
    expect(missing).toContain('🔴');
    expect(missing).not.toContain('likes tea');
    const forgets = { commandId: 'SAVE_MEMORY', params: { action: 'remove', old_text: 'likes' } };
    const forgot = saveOutcomeOf(RUN, forgets);
    expect(forgot?.(answered('SAVE_MEMORY', { ok: true }))).toBeUndefined();
    expect(forgot?.(answered('SAVE_MEMORY', { ok: false }))).toBe(MEMORY_REMOVE_REFUSED);
    expect(translateText(MEMORY_REMOVE_REFUSED, 'en')).toBe('⚠️ *Could not remove this from memory*');
  });
});
