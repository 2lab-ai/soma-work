import {
  addUserNote,
  formatEpisodicForDisplay,
  formatMemoryHelp,
  formatPageForDisplay,
  formatPagesForDisplay,
  formatSearchForDisplay,
  removeUserPage,
} from '../../hierarchical-memory';
import { projectOfCard } from '../../projects/task';
import { addMemory, clearAllMemory, formatMemoryForDisplay, removeMemoryByIndex } from '../../user-memory-store';
import { CommandParser } from '../command-parser';
import { renderMemoryCard } from '../z/topics/memory-topic';
import type { CommandContext, CommandDependencies, CommandHandler, CommandResult } from './types';

/**
 * Handles memory commands (show/save/clear).
 *
 * bare `memory` / `memory show` renders Block Kit via
 * renderMemoryCard. Explicit save/clear subcommands keep their text acks for
 * CLI-style back-compat.
 */
export class MemoryHandler implements CommandHandler {
  constructor(private readonly deps: Pick<CommandDependencies, 'claudeHandler'>) {}

  canHandle(text: string): boolean {
    return CommandParser.isMemoryCommand(text);
  }

  async execute(ctx: CommandContext): Promise<CommandResult> {
    const { user, channel, text, threadTs, say } = ctx;
    const { claudeHandler } = this.deps;
    // A project's task keeps its owner's personal memory out: what is shown here is in its thread, where it reads it. So
    // does a closed one, whose thread the next task of the project goes on in.
    if (projectOfCard(claudeHandler.getSession(channel, threadTs), claudeHandler.getSessionKey(channel, threadTs))) {
      await say({
        text: '⛔ 프로젝트 작업의 스레드에서는 개인 메모리를 열지 않습니다. 프로젝트 메모리는 대시보드의 프로젝트 화면에서, 개인 메모리는 다른 스레드에서 보고 고쳐 주세요.',
        thread_ts: threadTs,
      });
      return { handled: true };
    }
    const action = CommandParser.parseMemoryCommand(text);

    if (action.action === 'show') {
      try {
        const { text: fallback, blocks } = await renderMemoryCard({
          userId: user,
          issuedAt: Date.now(),
        });
        await say({ text: fallback ?? '🧠 Memory', blocks, thread_ts: threadTs });
      } catch {
        // Fallback to plain-text display if card render fails.
        const display = formatMemoryForDisplay(user);
        await say({ text: display, thread_ts: threadTs });
      }
    } else if (action.action === 'save') {
      const result = addMemory(user, action.target, action.content);
      if (result.ok) {
        await say({ text: `✅ Saved to ${action.target}: "${action.content}"`, thread_ts: threadTs });
      } else {
        await say({ text: `❌ ${result.message}`, thread_ts: threadTs });
      }
    } else if (action.action === 'clear') {
      if (action.index !== undefined) {
        // Clear specific entry by number
        // Try memory first, then user
        const memResult = removeMemoryByIndex(user, 'memory', action.index);
        if (memResult.ok) {
          await say({ text: `✅ Memory entry #${action.index} removed.`, thread_ts: threadTs });
        } else {
          // Try user profile
          const usrResult = removeMemoryByIndex(user, 'user', action.index);
          if (usrResult.ok) {
            await say({ text: `✅ User profile entry #${action.index} removed.`, thread_ts: threadTs });
          } else {
            await say({ text: `❌ ${memResult.message}`, thread_ts: threadTs });
          }
        }
      } else {
        // Clear all
        clearAllMemory(user);
        await say({ text: '🗑️ All memory and user profile entries cleared.', thread_ts: threadTs });
      }
    } else if (action.action === 'pages') {
      await say({ text: formatPagesForDisplay(user), thread_ts: threadTs });
    } else if (action.action === 'page') {
      await say({ text: formatPageForDisplay(user, action.id), thread_ts: threadTs });
    } else if (action.action === 'search') {
      await say({ text: formatSearchForDisplay(user, action.query), thread_ts: threadTs });
    } else if (action.action === 'episodic') {
      await say({ text: formatEpisodicForDisplay(user, action.date), thread_ts: threadTs });
    } else if (action.action === 'note') {
      const res = addUserNote(user, action.content);
      await say({ text: res.ok ? `✅ episodic 관찰 추가됨.` : `❌ ${res.message}`, thread_ts: threadTs });
    } else if (action.action === 'rmpage') {
      const res = removeUserPage(user, action.id);
      await say({ text: res.ok ? `✅ 페이지 삭제됨: \`${action.id}\`` : `❌ ${res.message}`, thread_ts: threadTs });
    } else if (action.action === 'help') {
      await say({ text: formatMemoryHelp(), thread_ts: threadTs });
    }

    return { handled: true };
  }
}
