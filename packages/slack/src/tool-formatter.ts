/**
 * Tool formatting utilities for Slack bot
 */
import { t, tr } from '@soma/common/i18n';
import { redactMemoryText } from '@soma/common/logger';
import { escapeSlackMrkdwn } from './mrkdwn-escape';
import type { RenderMode } from './output-flags';

export interface McpCallStats {
  callCount: number;
  avgDuration: number;
}

export interface McpCallStatsReader {
  getToolStats(serverName: string, toolName: string): McpCallStats | null | undefined;
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  if (ms < 60000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const minutes = Math.floor(ms / 60000);
  const seconds = ((ms % 60000) / 1000).toFixed(0);
  return `${minutes}m ${seconds}s`;
}

// Bot display name for tool notifications (set once at startup via setBotDisplayName)
let _botDisplayName = 'Soma';

/** Set the bot's display name for tool notifications (call once at startup). */
export function setBotDisplayName(name: string): void {
  _botDisplayName = name;
}

export interface ToolResult {
  toolName?: string;
  toolUseId: string;
  result: any;
  isError?: boolean;
  /** The call was a memory's ({@link memoryCallOf}), which its answer does not always say. */
  ofMemory?: true;
  /** That call by name and by what it does: all that is shown of it. */
  memoryCall?: string;
}

export interface TaskToolSummary {
  subagentType?: string;
  subagentLabel?: string;
  model?: string;
  /**
   * Whether the Task tool_use carried `run_in_background: true`. Issue #794 —
   * required field (default `false`) so every consumer can branch on it
   * without an undefined check; `getTaskToolSummary` must populate it on
   * every return path, including invalid/empty input.
   */
  runInBackground: boolean;
  promptLength?: number;
  promptPreview?: string;
}

export interface ToolUseLogSummary {
  toolUseId: string;
  toolName: string;
  inputKeys: string[];
  inputKeyCount: number;
  task?: TaskToolSummary;
}

const MODEL_COMMAND = 'mcp__model-command__run';

/**
 * What the thread is told of a save to personal memory once it was made. Without a word of it: others may read the
 * thread, and what is kept of a person is theirs.
 */
const memoryLine = (): string => tr`🧠 *'${_botDisplayName}'은(는) 이것을 기억할 것입니다.*`;

/**
 * What the thread is told of a save to a project's memory once it was made ({@link projectSaveOutcome}): its title. The
 * memory leaves secrets out of what it keeps, but this is the call itself: they go before the cut, which leaves half a
 * token no pattern knows. The words are a model's: after the cut they are escaped, so that none of them calls a channel.
 */
export function projectSaveLine(input: any): string {
  const given = input?.params?.title;
  const title = redactMemoryText(typeof given === 'string' ? given : '').replace(/[`\s]+/g, ' ');
  // Its label in the reader's language; the title stays as the owner will find it.
  return tr`🧠 *프로젝트 메모리에 저장:* "${escapeSlackMrkdwn(ToolFormatter.truncateString(title, 80))}"`;
}

/** It was not made. Without its title: others may read the thread, and the owner has not taken the words. */
export const PROJECT_SAVE_REFUSED = '⚠️ *프로젝트 메모리에 저장하지 못했습니다*';
export const PROJECT_SAVE_PROPOSED = '📝 *프로젝트 주인에게 제안으로 남겼습니다*';

/**
 * What the thread is told when a save is answered; `line` is what it is told of one that was made. An answer that does
 * not say so is not one: nobody would look for what was lost.
 */
export function projectSaveOutcome(line: string, answer: Pick<ToolResult, 'result' | 'isError'>): string {
  if (isDoneByMemory(answer)) return line;
  const proposed = answer.isError !== true && textsOf(answer.result).some((text) => /"proposed":\s*true/.test(text));
  return proposed ? PROJECT_SAVE_PROPOSED : PROJECT_SAVE_REFUSED;
}

/** A save to personal memory that was not made: a project's task has none to write to, and a memory can be full. */
export const MEMORY_SAVE_REFUSED = '⚠️ *기억하지 못했습니다*';
export const MEMORY_REMOVE_REFUSED = '⚠️ *기억에서 지우지 못했습니다*';

/**
 * What the thread is told of a call that saves to a memory, by its answer and not before it: until then nothing is
 * saved. In the reader's language: a stream takes it as the turn's own words, which nothing translates. Undefined for
 * any other call, and for an answer there is nothing to tell of.
 */
export function saveOutcomeOf(
  toolName: string,
  input: any,
): ((answer: Pick<ToolResult, 'result' | 'isError'>) => string | undefined) | undefined {
  if (isProjectSave(toolName, input)) return (answer) => t(projectSaveOutcome('', answer)) || projectSaveLine(input);
  if (!isPersonalSave(toolName, input)) return undefined;
  // One that forgets something remembers nothing.
  if (input.params?.action === 'remove') {
    return (answer) => (isDoneByMemory(answer) ? undefined : t(MEMORY_REMOVE_REFUSED));
  }
  return (answer) => (isDoneByMemory(answer) ? memoryLine() : t(MEMORY_SAVE_REFUSED));
}

/** Whether a project's memory did not take a call: neither done nor kept as a proposal. The command answers without an error. */
export function isRefusedByMemory(answer: Pick<ToolResult, 'result' | 'isError'>): boolean {
  return projectSaveOutcome('', answer) === PROJECT_SAVE_REFUSED;
}

/** Whether a call writes to personal memory. */
const isPersonalSave = (toolName: string, input: any): boolean =>
  toolName === MODEL_COMMAND && input?.commandId === 'SAVE_MEMORY';

/** Whether a call saves to a project's memory: one whose answer the thread is told of ({@link projectSaveOutcome}). */
function isProjectSave(toolName: string, input: any): boolean {
  return toolName === MODEL_COMMAND && input?.commandId === 'PROJECT_MEMORY' && input.params?.op === 'add';
}

/** `GET_MEMORY` only reads, and has no `ok` of its own in what it brings. */
const MEMORY_DONE = /"payload":\s*\{\s*"ok":\s*true|"commandId":\s*"GET_MEMORY",\s*"ok":\s*true/;

/** Whether an answer of a memory says that it did what it was asked. The command answers `ok` to a refusal too. */
function isDoneByMemory({ result, isError }: Pick<ToolResult, 'result' | 'isError'>): boolean {
  return isError !== true && textsOf(result).some((text) => MEMORY_DONE.test(text));
}

/** The operations of a memory: what else is written in their place is a model's words. */
const MEMORY_OP =
  /^(?:list|get|add|update|replace|remove|propose|search|index|page_(?:upsert|get|remove)|episodic_(?:append|get))$/;

/** The model commands that write to or read a memory, whose words are one person's, and the field that says what they do. */
const MEMORY_COMMANDS = new Map<unknown, 'op' | 'action' | undefined>([
  ['PROJECT_MEMORY', 'op'],
  ['SAVE_MEMORY', 'action'],
  ['GET_MEMORY', undefined],
  ['MEMORY', 'op'],
]);
export const isMemoryCommand = (commandId: unknown): boolean => MEMORY_COMMANDS.has(commandId);

/**
 * A call of a memory by its command and what it does (`PROJECT_MEMORY add`), without a word of what is kept. Undefined
 * for any other call.
 */
export function memoryCallOf(toolName: string, input: any): string | undefined {
  if (toolName !== MODEL_COMMAND) return undefined;
  // One that is not written right is refused, but its words are the same.
  if (!isMemoryCommand(input?.commandId)) {
    const { commandId } = input ?? {};
    return typeof commandId !== 'string' || /memory/i.test(commandId) ? 'MEMORY' : undefined;
  }
  const field = MEMORY_COMMANDS.get(input.commandId);
  const does = field && input.params?.[field];
  return typeof does === 'string' && MEMORY_OP.test(does) ? `${input.commandId} ${does}` : input.commandId;
}

/**
 * A call of a memory without its words. That memory is its owner's alone and others may read the thread, so
 * the thread gets the title of what was saved ({@link projectSaveLine}) and no more, like the work log. It is shown before
 * the command looks at it: words where an id belongs are left out here.
 */
export function withoutMemoryWords(toolName: string, input: any): any {
  const call = memoryCallOf(toolName, input);
  if (!call) return input;
  if (input?.commandId !== 'PROJECT_MEMORY') return { commandId: call.split(' ')[0] };
  const { op, id, target } = input.params ?? {};
  const known = (value: unknown, shape: RegExp) => (typeof value === 'string' && shape.test(value) ? value : undefined);
  return {
    commandId: input.commandId,
    params: {
      op: known(op, MEMORY_OP),
      id: known(id, /^[mr]-[0-9a-f]{1,8}$/),
      target: known(target, /^(?:goal|instructions)$/),
    },
  };
}

/** Whether a tool's answer is a memory's: the call was, or it says so, `{"type":"model_command_result","commandId":"PROJECT_MEMORY",…`. */
export function isMemoryAnswer({
  toolName,
  result,
  ofMemory,
}: Omit<ToolResult, 'toolUseId' | 'ofMemory'> & { ofMemory?: boolean }): boolean {
  if (ofMemory) return true;
  if (toolName !== MODEL_COMMAND) return false;
  return textsOf(result).some((text) => /^\s*\{[^{]*"commandId":\s*"(?:(?:PROJECT|SAVE|GET)_)?MEMORY"/.test(text));
}

/** The texts of a tool's answer: one string, or a list of parts. */
function textsOf(result: unknown): string[] {
  const texts = Array.isArray(result) ? result.map((part) => part?.text) : [result];
  return texts.filter((text): text is string => typeof text === 'string');
}

/**
 * #1584 — a cron job's read of one of its output channels. The channel may be private and who reads the thread or the work
 * log not in it, so both say that it was read, not what was there.
 */
export const CHANNEL_READ = 'mcp__slack-mcp__get_channel_messages';

/** Slack's cap on a `section` block's text (docs/misc/reference/slack-block-kit.md). */
const SECTION_TEXT_MAX = 3000;

export class ToolFormatter {
  private static readonly TASK_PROMPT_PREVIEW_LENGTH = 180;
  private static readonly SUBAGENT_DISPLAY_MAP: Record<string, { label: string; model?: string }> = {
    'oh-my-claude:explore': { label: 'Explorer', model: 'opus' },
    'oh-my-claude:librarian': { label: 'Librarian', model: 'opus' },
    'oh-my-claude:oracle': { label: 'Oracle', model: 'opus' },
    'oh-my-claude:reviewer': { label: 'Reviewer', model: 'opus' },
  };

  private static sanitizeInlineValue(value: string): string {
    return value.replace(/`/g, "'");
  }

  private static titleCaseSubagent(raw: string): string {
    return raw
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

  /**
   * Truncate a string to max length, adding ellipsis if truncated
   */
  static truncateString(str: string, maxLength: number): string {
    if (!str) return '';
    if (str.length <= maxLength) return str;
    return str.substring(0, maxLength) + '...';
  }

  /**
   * Format Edit or MultiEdit tool usage
   */
  static formatEditTool(toolName: string, input: any): string {
    const filePath = input.file_path;
    const edits =
      toolName === 'MultiEdit' ? input.edits : [{ old_string: input.old_string, new_string: input.new_string }];

    let result = `📝 *Editing \`${filePath}\`*\n`;

    for (const edit of edits) {
      result += '\n```diff\n';
      result += `- ${ToolFormatter.truncateString(edit.old_string, 200)}\n`;
      result += `+ ${ToolFormatter.truncateString(edit.new_string, 200)}\n`;
      result += '```';
    }

    return result;
  }

  /**
   * Format Write tool usage
   */
  static formatWriteTool(input: any): string {
    const filePath = input.file_path;
    const preview = ToolFormatter.truncateString(input.content, 300);

    return `📄 *Creating \`${filePath}\`*\n\`\`\`\n${preview}\n\`\`\``;
  }

  /**
   * Format Read tool usage
   */
  static formatReadTool(input: any): string {
    return `👁️ *Reading \`${input.file_path}\`*`;
  }

  /**
   * Issue #688 — detect Bash tool with run_in_background=true. Shared
   * across detail/compact/verbose render paths so bg labels stay
   * consistent. `shell_id` (when present on input) is rendered as
   * supporting metadata; at the time of writing the harness only emits
   * `command`/`run_in_background`, so this is a no-op there.
   */
  static isBackgroundBash(input: unknown): boolean {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    const obj = input as { run_in_background?: unknown; command?: unknown };
    return obj.run_in_background === true && typeof obj.command === 'string';
  }

  /**
   * Format Bash tool usage
   */
  static formatBashTool(input: any): string {
    if (ToolFormatter.isBackgroundBash(input)) {
      const shellId =
        typeof input?.shell_id === 'string' && input.shell_id ? `\n_shell_id: \`${input.shell_id}\`_` : '';
      return `🖥️ *Running in background:*\n\`\`\`bash\n${input.command}\n\`\`\`${shellId}`;
    }
    return `🖥️ *Running command:*\n\`\`\`bash\n${input.command}\n\`\`\``;
  }

  /**
   * Format MCP input parameters
   */
  static formatMcpInput(input: any): string {
    if (!input || typeof input !== 'object') {
      return '';
    }

    const lines: string[] = [];

    for (const [key, value] of Object.entries(input)) {
      if (value === undefined || value === null) continue;

      if (typeof value === 'string') {
        const displayValue = value.length > 500 ? value.substring(0, 500) + '...' : value;

        if (displayValue.includes('\n')) {
          lines.push(`*${key}:*\n\`\`\`\n${displayValue}\n\`\`\``);
        } else {
          lines.push(`*${key}:* \`${displayValue}\``);
        }
      } else if (typeof value === 'object') {
        try {
          const jsonStr = JSON.stringify(value, null, 2);
          const truncated = jsonStr.length > 300 ? jsonStr.substring(0, 300) + '...' : jsonStr;
          lines.push(`*${key}:*\n\`\`\`json\n${truncated}\n\`\`\``);
        } catch {
          lines.push(`*${key}:* [complex object]`);
        }
      } else {
        lines.push(`*${key}:* \`${String(value)}\``);
      }
    }

    return lines.join('\n');
  }

  /**
   * Format MCP tool usage
   */
  static formatMcpTool(toolName: string, input: any): string {
    // Parse MCP tool name: mcp__serverName__toolName
    const parts = toolName.split('__');
    const serverName = parts[1] || 'unknown';
    const actualToolName = parts.slice(2).join('__') || toolName;

    let result = `🔌 *MCP: ${serverName} → ${actualToolName}*\n`;

    if (input && typeof input === 'object') {
      const inputStr = ToolFormatter.formatMcpInput(withoutMemoryWords(toolName, input));
      if (inputStr) {
        result += inputStr;
      }
    }

    return result;
  }

  /**
   * Build Task tool summary from tool input
   */
  static getTaskToolSummary(input: unknown): TaskToolSummary {
    // Issue #794 — `runInBackground` is now a required field so every caller
    // can treat it as a boolean without an `=== true` guard. Default false on
    // all return paths, including invalid/empty input.
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { runInBackground: false };
    }

    const taskInput = input as {
      subagent_type?: unknown;
      model?: unknown;
      run_in_background?: unknown;
      prompt?: unknown;
    };

    const summary: TaskToolSummary = {
      runInBackground: typeof taskInput.run_in_background === 'boolean' ? taskInput.run_in_background === true : false,
    };

    if (typeof taskInput.subagent_type === 'string' && taskInput.subagent_type.trim()) {
      summary.subagentType = taskInput.subagent_type.trim();
      const mapped = ToolFormatter.SUBAGENT_DISPLAY_MAP[summary.subagentType];
      if (mapped) {
        summary.subagentLabel = mapped.label;
        if (!summary.model && mapped.model) {
          summary.model = mapped.model;
        }
      } else {
        const rawLabel = summary.subagentType.includes(':')
          ? summary.subagentType.split(':').pop() || summary.subagentType
          : summary.subagentType;
        summary.subagentLabel = ToolFormatter.titleCaseSubagent(rawLabel);
      }
    }

    if (typeof taskInput.model === 'string' && taskInput.model.trim()) {
      summary.model = taskInput.model.trim();
    }

    if (typeof taskInput.prompt === 'string') {
      const normalizedPrompt = taskInput.prompt.replace(/\s+/g, ' ').trim();
      summary.promptLength = taskInput.prompt.length;
      if (normalizedPrompt) {
        summary.promptPreview = ToolFormatter.truncateString(
          normalizedPrompt,
          ToolFormatter.TASK_PROMPT_PREVIEW_LENGTH,
        );
      }
    }

    return summary;
  }

  /**
   * Format Task tool usage with key inputs for visibility
   */
  static formatTaskTool(input: unknown): string {
    const summary = ToolFormatter.getTaskToolSummary(input);
    const subagentName = summary.subagentLabel || 'Task';
    const lines = [`🤖 Using Subagent: *${ToolFormatter.sanitizeInlineValue(subagentName)}*`];

    if (summary.model) {
      lines.push(`model: *${ToolFormatter.sanitizeInlineValue(summary.model)}*`);
    }

    if (summary.promptPreview) {
      lines.push(`prompt: ${ToolFormatter.sanitizeInlineValue(summary.promptPreview)}`);
    }

    if (summary.promptLength !== undefined) {
      lines.push(`prompt_length: ${summary.promptLength}`);
    }

    return lines.join('\n');
  }

  /**
   * Build concise tool_use input summary for debug logging
   */
  static buildToolUseLogSummary(toolUseId: string, toolName: string, input: unknown): ToolUseLogSummary {
    const inputKeys =
      input && typeof input === 'object' && !Array.isArray(input)
        ? Object.keys(input as Record<string, unknown>).sort()
        : [];

    const summary: ToolUseLogSummary = {
      toolUseId,
      toolName,
      inputKeys,
      inputKeyCount: inputKeys.length,
    };

    if (toolName === 'Task') {
      summary.task = ToolFormatter.getTaskToolSummary(input);
    }

    return summary;
  }

  /**
   * Format generic tool usage
   */
  static formatGenericTool(toolName: string, input: any): string {
    if (toolName.startsWith('mcp__')) {
      return ToolFormatter.formatMcpTool(toolName, input);
    }
    if (toolName === 'Task') {
      return ToolFormatter.formatTaskTool(input);
    }
    return `🔧 *Using ${toolName}*`;
  }

  /**
   * Format tool_use content from assistant message (default = detail mode)
   */
  static formatToolUse(content: any[], mode: RenderMode = 'detail'): string {
    if (mode === 'hidden') return '';
    if (mode === 'compact') return ToolFormatter.formatToolUseCompact(content);
    if (mode === 'verbose') return ToolFormatter.formatToolUseVerbose(content);

    // detail mode — current behavior
    const parts: string[] = [];

    for (const part of content) {
      if (part.type === 'text') {
        parts.push(part.text);
      } else if (part.type === 'tool_use') {
        const toolName = part.name;
        const input = part.input;

        switch (toolName) {
          case 'Edit':
          case 'MultiEdit':
            parts.push(ToolFormatter.formatEditTool(toolName, input));
            break;
          case 'Write':
            parts.push(ToolFormatter.formatWriteTool(input));
            break;
          case 'Read':
            parts.push(ToolFormatter.formatReadTool(input));
            break;
          case 'Bash':
            parts.push(ToolFormatter.formatBashTool(input));
            break;
          case 'TodoWrite':
            return '';
          case 'mcp__permission-prompt__permission_prompt':
            return '';
          default:
            parts.push(ToolFormatter.formatGenericTool(toolName, input));
        }
      }
    }

    return parts.join('\n\n');
  }

  // ── Compact mode: single-line per tool ─────────────────────────────

  static formatToolUseCompact(content: any[]): string {
    const parts: string[] = [];

    for (const part of content) {
      if (part.type !== 'tool_use') continue;
      const { name, input } = part;

      if (name === 'TodoWrite' || name === 'mcp__permission-prompt__permission_prompt') continue;

      // Async tools (MCP, Task/Subagent) get ⏳; sync tools get ⚪
      const isAsync = name.startsWith('mcp__') || name === 'Task';
      const icon = isAsync ? '⏳' : '⚪';
      parts.push(`${icon} ${ToolFormatter.formatOneLineToolUse(name, input)}`);
    }

    return parts.join('\n');
  }

  /** Format a single tool use as one line: `emoji ToolName — context` */
  static formatOneLineToolUse(toolName: string, input: any): string {
    const emoji = ToolFormatter.getToolEmoji(toolName);

    switch (toolName) {
      case 'Edit':
      case 'MultiEdit':
        return `${emoji} Edit \`${ToolFormatter.compactPath(input.file_path)}\``;
      case 'Write':
        return `${emoji} Write \`${ToolFormatter.compactPath(input.file_path)}\``;
      case 'Read':
        return `${emoji} Read \`${ToolFormatter.compactPath(input.file_path)}\``;
      case 'Bash': {
        const cmd = ToolFormatter.truncateString(String(input?.command || ''), 40);
        if (ToolFormatter.isBackgroundBash(input)) {
          return `${emoji} Running in background: \`${cmd}\``;
        }
        return `${emoji} Bash \`${cmd}\``;
      }
      case 'Glob':
        return `${emoji} Glob \`${ToolFormatter.truncateString(String(input.pattern || ''), 30)}\``;
      case 'Grep':
        return `${emoji} Grep \`${ToolFormatter.truncateString(String(input.pattern || ''), 30)}\``;
      case 'Task': {
        const summary = ToolFormatter.getTaskToolSummary(input);
        return `${emoji} Task: *${summary.subagentLabel || 'Agent'}*${summary.promptPreview ? ' — ' + ToolFormatter.truncateString(summary.promptPreview, 30) : ''}`;
      }
      case 'Skill': {
        const skillName = input?.skill || input?.name || '';
        return skillName ? `${emoji} Skill: *${skillName}*` : `${emoji} Skill`;
      }
      case 'TaskOutput': {
        const meta = input?._taskMeta;
        if (meta?.subagentLabel || meta?.name) {
          const label = meta.subagentLabel || meta.name;
          return meta.promptPreview
            ? `${emoji} TaskOutput: *${label}* — ${ToolFormatter.truncateString(meta.promptPreview, 30)}`
            : `${emoji} TaskOutput: *${label}*`;
        }
        const taskId = input?.task_id || '';
        return taskId ? `${emoji} TaskOutput: \`${ToolFormatter.truncateString(taskId, 20)}\`` : `${emoji} TaskOutput`;
      }
      default:
        if (toolName.startsWith('mcp__')) {
          const parts = toolName.split('__');
          const base = `${emoji} MCP: ${parts[1]} → ${parts.slice(2).join('__')}`;
          const params = ToolFormatter.formatCompactParams(withoutMemoryWords(toolName, input));
          return params ? `${base} ${params}` : base;
        }
        {
          const params = ToolFormatter.formatCompactParams(input);
          return params ? `${emoji} ${toolName} ${params}` : `${emoji} ${toolName}`;
        }
    }
  }

  private static getToolEmoji(toolName: string): string {
    if (toolName === 'Edit' || toolName === 'MultiEdit') return '📝';
    if (toolName === 'Write') return '📄';
    if (toolName === 'Read') return '👁️';
    if (toolName === 'Bash') return '🖥️';
    if (toolName === 'Glob' || toolName === 'Grep') return '🔍';
    if (toolName === 'Task') return '🤖';
    if (toolName.startsWith('mcp__')) return '🔌';
    return '🔧';
  }

  private static compactPath(filePath: string): string {
    if (!filePath) return '?';
    const parts = filePath.split('/');
    return parts.length > 2 ? `.../${parts.slice(-2).join('/')}` : filePath;
  }

  /**
   * Format up to 2 compact parameters from tool input for one-line display.
   * Returns `(key: val, key2: val2)` or empty string if no suitable params.
   * Budget controls the total max length of the parenthesized string.
   */
  static formatCompactParams(input: unknown, budget = 60): string {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return '';

    const entries = Object.entries(input as Record<string, unknown>);
    if (entries.length === 0) return '';

    // Filter to short, displayable values (string/number/boolean, skip internal keys)
    const candidates = entries
      .filter(([key, val]) => {
        if (key.startsWith('_')) return false;
        if (val === null || val === undefined) return false;
        if (typeof val === 'object') return false;
        return true;
      })
      .map(([key, val]) => {
        const strVal = String(val);
        return { key, val: strVal, len: key.length + strVal.length + 2 }; // +2 for ": "
      })
      // Prioritize shorter values first for better fit
      .sort((a, b) => a.len - b.len);

    if (candidates.length === 0) return '';

    // Budget includes parentheses `()` = 2 chars
    const innerBudget = budget - 2;
    const parts: string[] = [];
    let used = 0;

    for (const c of candidates) {
      if (parts.length >= 2) break;

      // Separator ", " = 2 chars between params
      const separator = parts.length > 0 ? 2 : 0;
      const available = innerBudget - used - separator;
      if (available < 8) break; // minimum "k: v..." = ~8 chars

      let display: string;
      const maxValLen = available - c.key.length - 2; // -2 for ": "
      if (maxValLen <= 0) break;

      const truncVal = c.val.length > maxValLen ? c.val.substring(0, maxValLen - 1) + '…' : c.val;
      display = `${c.key}: ${truncVal}`;

      parts.push(display);
      used += display.length + separator;
    }

    return parts.length > 0 ? `(${parts.join(', ')})` : '';
  }

  // ── Verbose mode: extended output ──────────────────────────────────

  private static readonly VERBOSE_TEXT_LIMIT = 2000;

  static formatToolUseVerbose(content: any[]): string {
    const parts: string[] = [];

    for (const part of content) {
      if (part.type === 'text') {
        parts.push(part.text);
      } else if (part.type === 'tool_use') {
        const { name, input } = part;
        if (name === 'TodoWrite' || name === 'mcp__permission-prompt__permission_prompt') continue;

        switch (name) {
          case 'Edit':
          case 'MultiEdit': {
            const edits =
              name === 'MultiEdit' ? input.edits : [{ old_string: input.old_string, new_string: input.new_string }];
            let result = `📝 *Editing \`${input.file_path}\`*\n`;
            for (const edit of edits) {
              result += '\n```diff\n';
              result += `- ${ToolFormatter.truncateString(edit.old_string, ToolFormatter.VERBOSE_TEXT_LIMIT)}\n`;
              result += `+ ${ToolFormatter.truncateString(edit.new_string, ToolFormatter.VERBOSE_TEXT_LIMIT)}\n`;
              result += '```';
            }
            parts.push(result);
            break;
          }
          case 'Write':
            parts.push(
              `📄 *Creating \`${input.file_path}\`*\n\`\`\`\n${ToolFormatter.truncateString(input.content, ToolFormatter.VERBOSE_TEXT_LIMIT)}\n\`\`\``,
            );
            break;
          case 'Bash': {
            const body = ToolFormatter.truncateString(input.command, ToolFormatter.VERBOSE_TEXT_LIMIT);
            if (ToolFormatter.isBackgroundBash(input)) {
              const shellId =
                typeof input?.shell_id === 'string' && input.shell_id ? `\n_shell_id: \`${input.shell_id}\`_` : '';
              parts.push(`🖥️ *Running in background:* _run_in_background: true_\n\`\`\`bash\n${body}\n\`\`\`${shellId}`);
            } else {
              parts.push(`🖥️ *Running command:*\n\`\`\`bash\n${body}\n\`\`\``);
            }
            break;
          }
          default:
            if (name.startsWith('mcp__')) {
              parts.push(ToolFormatter.formatMcpTool(name, input));
            } else if (name === 'Task') {
              parts.push(ToolFormatter.formatTaskTool(input));
            } else {
              parts.push(
                `🔧 *Using ${name}*\n\`\`\`json\n${ToolFormatter.truncateString(JSON.stringify(input, null, 2), ToolFormatter.VERBOSE_TEXT_LIMIT)}\n\`\`\``,
              );
            }
        }
      }
    }

    return parts.join('\n\n');
  }

  /**
   * Format Skill invocation as RPG-style announcement.
   * ~20% critical hit chance with bold damage number.
   */
  static formatSkillInvocationRPG(skillName: string, casterName: string): string {
    const isCritical = Math.random() < 0.2;
    const damage = isCritical ? Math.floor(Math.random() * 150) + 100 : Math.floor(Math.random() * 100) + 30;
    const dmgText = isCritical ? `*${damage}*` : `${damage}`;
    const suffix = isCritical ? ' 크리티컬!' : '!';
    return `> '${casterName}'가(이) \`${skillName}\`을 발동했습니다. 데미지 ${dmgText}${suffix}`;
  }

  /**
   * Format forced skill invocation ($plugin:skill) as RPG-style.
   * Higher base damage range to reflect forced invocation power.
   * Post it with {@link skillBannerBlocks} — never as an attachment (#1031 ②).
   */
  static formatSkillForceInvocationRPG(skillNames: string[], casterName: string): { text: string } {
    const isCritical = Math.random() < 0.3;
    const damage = isCritical ? Math.floor(Math.random() * 200) + 150 : Math.floor(Math.random() * 120) + 50;
    const dmgText = isCritical ? `*${damage}*` : `${damage}`;
    const suffix = isCritical ? ' 💥 크리티컬!' : '!';
    const skills = skillNames.map((s) => `\`${s}\``).join(', ');
    return {
      text: `⚡ '${casterName}'가(이) ${skills}을 *강제 발동*했습니다. 데미지 ${dmgText}${suffix}`,
    };
  }

  /**
   * #1031 ② — the skill banner as ONE Block Kit section. Posted as a blank-text
   * red attachment, the rendered-empty guard copied the attachment's text into
   * the message body, so the same sentence showed twice (body + red box). With
   * blocks, the message `text` is only the notification fallback.
   *
   * A section's text is capped at 3000 chars (`invalid_blocks` past it), and a
   * forced `$skill` awaits its banner post before it runs — so a banner naming
   * very many skills is cut, never allowed to fail the invocation.
   */
  static skillBannerBlocks(text: string): Array<{ type: 'section'; text: { type: 'mrkdwn'; text: string } }> {
    const shown = text.length > SECTION_TEXT_MAX ? `${text.slice(0, SECTION_TEXT_MAX - 1)}…` : text;
    return [{ type: 'section', text: { type: 'mrkdwn', text: shown } }];
  }

  /**
   * Extract tool results from user message content
   */
  static extractToolResults(content: any[]): ToolResult[] {
    const results: ToolResult[] = [];

    if (!Array.isArray(content)) {
      return results;
    }

    for (const part of content) {
      if (part.type === 'tool_result') {
        results.push({
          toolUseId: part.tool_use_id,
          result: part.content,
          isError: part.is_error,
          toolName: (part as any).tool_name,
        });
      }
    }

    return results;
  }

  /**
   * Format built-in tool results (Read, Bash, Edit, etc.)
   */
  static formatBuiltInToolResult(toolResult: ToolResult): string | null {
    const { toolName, result, isError } = toolResult;

    if (!toolName) {
      return null;
    }

    // Skip certain tools that don't need result output
    const skipTools = ['TodoWrite', 'Glob', 'Grep'];
    if (skipTools.includes(toolName)) {
      return null;
    }

    const statusIcon = isError ? '🔴' : '🟢';
    let formatted = `${statusIcon} *${toolName} 결과*\n`;

    if (result) {
      if (typeof result === 'string') {
        const maxLen = toolName === 'Read' ? 500 : 1000;
        const truncated =
          result.length > maxLen
            ? result.substring(0, maxLen) + `\n... (${result.length - maxLen} more chars)`
            : result;

        if (truncated.includes('\n')) {
          formatted += `\`\`\`\n${truncated}\n\`\`\``;
        } else {
          formatted += `\`${truncated}\``;
        }
      } else if (Array.isArray(result)) {
        for (const item of result) {
          if (item.type === 'text' && item.text) {
            const maxLen = toolName === 'Read' ? 500 : 1000;
            const truncated =
              item.text.length > maxLen
                ? item.text.substring(0, maxLen) + `\n... (${item.text.length - maxLen} more chars)`
                : item.text;
            formatted += `\`\`\`\n${truncated}\n\`\`\``;
          }
        }
      } else if (typeof result === 'object') {
        try {
          const jsonStr = JSON.stringify(result, null, 2);
          const truncated = jsonStr.length > 500 ? jsonStr.substring(0, 500) + '...' : jsonStr;
          formatted += `\`\`\`json\n${truncated}\n\`\`\``;
        } catch {
          formatted += `_[Complex result]_`;
        }
      }
    } else {
      return null;
    }

    return formatted;
  }

  /**
   * Format MCP tool results
   */
  static formatMcpToolResult(
    toolResult: ToolResult,
    duration?: number | null,
    mcpCallTracker?: McpCallStatsReader,
  ): string | null {
    const { toolName, result } = toolResult;
    const ofMemory = isMemoryAnswer(toolResult);

    let serverName = 'unknown';
    let actualToolName = 'unknown';

    if (toolName?.startsWith('mcp__')) {
      const parts = toolName.split('__');
      serverName = parts[1] || 'unknown';
      actualToolName = parts.slice(2).join('__') || toolName;
    }

    const statusIcon = toolResult.isError || (ofMemory && isRefusedByMemory(toolResult)) ? '🔴' : '🟢';
    let formatted = `${statusIcon} *MCP Result: ${serverName} → ${actualToolName}*`;

    if (duration !== null && duration !== undefined) {
      formatted += ` (${formatDuration(duration)})`;

      if (mcpCallTracker) {
        const stats = mcpCallTracker.getToolStats(serverName, actualToolName);
        if (stats && stats.callCount > 1) {
          formatted += ` | 평균: ${formatDuration(stats.avgDuration)}`;
        }
      }
    }
    formatted += '\n';

    if (result && !ofMemory && toolName !== CHANNEL_READ) {
      if (typeof result === 'string') {
        const truncated = result.length > 1000 ? result.substring(0, 1000) + '...' : result;

        if (truncated.includes('\n')) {
          formatted += `\`\`\`\n${truncated}\n\`\`\``;
        } else {
          formatted += `\`${truncated}\``;
        }
      } else if (Array.isArray(result)) {
        for (const item of result) {
          if (item.type === 'text' && item.text) {
            const truncated = item.text.length > 1000 ? item.text.substring(0, 1000) + '...' : item.text;
            formatted += `\`\`\`\n${truncated}\n\`\`\``;
          } else if (item.type === 'image') {
            formatted += `_[Image data]_`;
          } else if (typeof item === 'object') {
            try {
              const jsonStr = JSON.stringify(item, null, 2);
              const truncated = jsonStr.length > 500 ? jsonStr.substring(0, 500) + '...' : jsonStr;
              formatted += `\`\`\`json\n${truncated}\n\`\`\``;
            } catch {
              formatted += `_[Complex result]_`;
            }
          }
        }
      } else if (typeof result === 'object') {
        try {
          const jsonStr = JSON.stringify(result, null, 2);
          const truncated = jsonStr.length > 500 ? jsonStr.substring(0, 500) + '...' : jsonStr;
          formatted += `\`\`\`json\n${truncated}\n\`\`\``;
        } catch {
          formatted += `_[Complex result]_`;
        }
      }
    } else {
      formatted += toolResult.memoryCall ? `\`${toolResult.memoryCall}\`` : `_[No result content]_`;
    }

    return formatted;
  }

  /**
   * Format any tool result (MCP or built-in)
   */
  static formatToolResult(
    toolResult: ToolResult,
    duration?: number | null,
    mcpCallTracker?: McpCallStatsReader,
  ): string | null {
    const { toolName } = toolResult;

    // Skip permission prompt results
    if (toolName === 'mcp__permission-prompt__permission_prompt') {
      return null;
    }

    // MCP tools get detailed formatting
    if (toolName?.startsWith('mcp__')) {
      return ToolFormatter.formatMcpToolResult(toolResult, duration, mcpCallTracker);
    }

    // Built-in tools get simpler formatting
    return ToolFormatter.formatBuiltInToolResult(toolResult);
  }
}
