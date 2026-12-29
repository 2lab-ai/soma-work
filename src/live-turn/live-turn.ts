/**
 * The turn that runs in a session, as the dashboard's chat shows it while it runs (.prd/49 D19 · D20): the model and
 * the effort it started with, the time, the tokens the model wrote, what it does now, and its calls in a few rows.
 *
 * It is read off the SDK's frames by the turn's own loop (`claude-handler.ts`), which hands each one here. Runtime
 * only: nothing of it is stored, and it is gone when the turn ends. A listener hears that something moved; who sees
 * what, and how often, is the dashboard's (`src/conversation/live-turn-push.ts`).
 *
 * The session's `model` and `effort` are what the NEXT turn runs: a person changes them while this one works. So a turn
 * keeps its own.
 */

import { liveAgentIds, liveNonAgentTaskIds } from '../agent-runtime/background-keepalive';
import { Logger } from '../logger';
import { type GroupView, type LineChanges, ToolGroup, toolName } from './tool-group';

const logger = new Logger('LiveTurn');

/** What a turn was started with: the model asked for and the level it runs. */
export interface LiveTurnRuns {
  model?: string;
  effort?: string;
}

/**
 * `Working`: the model has the turn and has shown nothing yet. After its answer: `Waiting` while background work it
 * started still runs and keeps the turn open, else `Finishing`.
 */
export type LivePhase = 'Working' | 'Thinking' | 'Generating' | 'Running' | 'Compacting' | 'Waiting' | 'Finishing';

export interface LiveTurnView extends LiveTurnRuns {
  startedAt: number;
  /** Tokens the model wrote in this turn: reported for the calls that ended, estimated for the one that streams. */
  out: number;
  phase: LivePhase;
  /** Since when it is in that phase. */
  since: number;
  /** The model call under way, or the last one: the tokens it was newly sent, and those it wrote. */
  up: number;
  down: number;
  activity?: GroupView;
  /** The name of the last tool it used, for whoever may not see the calls. */
  tool?: string;
}

/** What an agent's result says when it only began. */
const LAUNCHED: ReadonlySet<unknown> = new Set(['async_launched', 'remote_launched']);
/** The words such a result begins with, a command's or an agent's. */
const LAUNCH_WORDS = /^(?:Command running in background with ID|Async agent launched)/;

type Frame = Record<string, unknown>;
type Moved = 'started' | 'moved' | 'ended';

/** The turn's loop holds this. None of it ever throws. */
export interface LiveTurnHandle {
  frame(raw: Frame, now?: number): void;
  end(): void;
}

const turns = new Map<string, LiveTurn>();
/** When the last turn of a session began, once it ended. */
const ended = new WeakMap<object, number>();
let listener: ((sessionKey: string, what: Moved) => void) | undefined;

/** Who hears that a session's live turn began, moved or ended. One: the dashboard. */
export function setLiveTurnListener(next: ((sessionKey: string, what: Moved) => void) | undefined): void {
  listener = next;
}

/** The turn that runs under a key. Whose it is says its `session`: another one can have taken the key meanwhile. */
export function liveTurnOf(sessionKey: string): LiveTurn | undefined {
  return turns.get(sessionKey);
}

/** The start of the session's last turn when it is over: the card can say a moment longer that it works. */
export function endedLegOf(session: object): number | undefined {
  return ended.get(session);
}

function tell(sessionKey: string, what: Moved): void {
  try {
    listener?.(sessionKey, what);
  } catch (error) {
    logger.debug('The live turn listener failed', { sessionKey, what, error: (error as Error)?.message });
  }
}

/**
 * A query of the session's turn starts. Turns of one session can overlap: the latest is the one shown.
 * `opening`: the id of the prompt it was started with. A resumed CLI can first answer what its last run left behind; none
 * of that is this turn's.
 */
export function beginLiveTurn(
  sessionKey: string,
  session: { activeLegStartedAtMs?: number },
  runs: LiveTurnRuns,
  now = Date.now(),
  opening?: string,
): LiveTurnHandle {
  const turn = new LiveTurn(session, { ...runs }, session.activeLegStartedAtMs ?? now, now, opening);
  turns.set(sessionKey, turn);
  ended.delete(session);
  tell(sessionKey, 'started');
  const current = () => turns.get(sessionKey) === turn;
  return {
    frame(raw, at = Date.now()) {
      if (!current()) return;
      try {
        if (turn.take(raw, at)) tell(sessionKey, 'moved');
      } catch (error) {
        logger.debug('A frame could not be read for the live turn', { sessionKey, error: (error as Error)?.message });
      }
    },
    end() {
      if (!current()) return;
      turns.delete(sessionKey);
      ended.set(session, turn.startedAt);
      tell(sessionKey, 'ended');
    },
  };
}

const record = (value: unknown): Frame | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Frame) : undefined;
const blocks = (message: unknown): Frame[] => {
  const content = record(message)?.content;
  return Array.isArray(content) ? content.filter((part): part is Frame => record(part) !== undefined) : [];
};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** Whether the CLI hands that prompt to the model: its receipt, or the stamp on the first frame of the answer. */
const takesUp = (raw: Frame, prompt: string): boolean =>
  raw.user_message_uuid === prompt ||
  (raw.type === 'command_lifecycle' && raw.state === 'started' && raw.command_uuid === prompt);

/** Tokens a text comes to: four Latin characters, or one of any other script (the dashboard's own rule). */
function tokensIn(written: string): number {
  let sum = 0;
  for (let i = 0; i < written.length; i++) sum += written.charCodeAt(i) < 0x250 ? 0.25 : 1;
  return sum;
}

/** One model call: what it was sent and what it wrote. */
class Step {
  /** What it was newly sent, by the provider's two numbers. */
  private input = 0;
  private cached = 0;
  /** The call's own count, once it said one. */
  reported: number | undefined;
  written = 0;
  /** Thinking is counted by the CLI's estimate, or by its text when there is none. */
  thought = 0;
  thoughtText = 0;
  /** It is in the turn's sum. */
  settled = false;

  constructor(readonly id?: string) {}

  /** Takes the numbers a frame reports. They add up over a call's frames, and a zero or none says nothing new. */
  report(usage: Frame): void {
    this.input = count(usage.input_tokens) || this.input;
    this.cached = count(usage.cache_creation_input_tokens) || this.cached;
  }

  /** The tokens it was newly sent: what the provider read from its cache is not among them. */
  get up(): number {
    return this.input + this.cached;
  }

  get down(): number {
    return Math.round(this.reported ?? this.written + Math.max(this.thought, this.thoughtText));
  }
}

export class LiveTurn {
  private out = 0;
  private step = new Step();
  private phase: LivePhase = 'Working';
  private since: number;
  private group: ToolGroup | undefined;
  /** The group before it: a call of it may still run when the model has gone on. */
  private before: ToolGroup | undefined;
  /** The kind of block the model writes now. */
  private block = '';
  /** The calls being written, by their place in the message. */
  private writing = new Map<unknown, string>();
  private streams = false;
  private compacting = false;
  private answered = false;
  private tool = '';
  /** Background work the CLI has running. It is the process's, whichever turn started it. */
  private background = 0;

  constructor(
    readonly session: object,
    readonly runs: LiveTurnRuns,
    readonly startedAt: number,
    now: number,
    /** The prompt the CLI has not taken up yet. */
    private opening?: string,
  ) {
    this.since = now;
  }

  /** `cols`: how wide its calls may be; without it they are left out. */
  view(cols?: number, maxRows?: number): LiveTurnView {
    const activity = cols === undefined ? undefined : this.group?.view(cols, maxRows);
    const tool = cols === undefined && this.tool !== '';
    return {
      ...this.runs,
      startedAt: this.startedAt,
      out: Math.round(this.out + (this.step.settled ? 0 : this.step.down)),
      phase: this.phase,
      since: this.since,
      up: this.step.up,
      down: this.step.down,
      ...(activity ? { activity } : {}),
      ...(tool ? { tool: this.tool } : {}),
    };
  }

  /** Reads one frame of the turn; whether it was the main agent's and told something. */
  take(raw: Frame, now: number): boolean {
    // A subagent's own work: its row here is the call that started it.
    if (raw.parent_tool_use_id !== undefined && raw.parent_tool_use_id !== null) return false;
    if (this.opening !== undefined && takesUp(raw, this.opening)) this.opening = undefined;
    const read = this.opening === undefined ? this.read(raw) : this.tasks(raw);
    const phase = this.phaseNow();
    if (phase !== this.phase) {
      this.phase = phase;
      this.since = now;
    }
    return read;
  }

  private phaseNow(): LivePhase {
    if (this.compacting) return 'Compacting';
    if (this.answered) return this.background > 0 ? 'Waiting' : 'Finishing';
    if (this.group?.running || this.before?.running) return 'Running';
    if (this.block === 'thinking' || this.block === 'redacted_thinking') return 'Thinking';
    return this.block === 'text' ? 'Generating' : 'Working';
  }

  private read(raw: Frame): boolean {
    switch (raw.type) {
      case 'stream_event':
        return this.streamed(record(raw.event));
      case 'assistant':
        return this.said(record(raw.message));
      case 'user':
        return this.returned(raw);
      case 'system':
        return this.system(raw);
      case 'result':
        this.settle();
        this.block = '';
        this.answered = true;
        this.group?.close();
        return true;
      default:
        return false;
    }
  }

  private system(raw: Frame): boolean {
    if (raw.subtype === 'thinking_tokens') {
      // Only the main agent's own: the frame does not say whose it is.
      if (this.block !== 'thinking' && this.block !== 'redacted_thinking') return false;
      this.step.thought += count(raw.estimated_tokens_delta);
      return true;
    }
    if (raw.subtype === 'status') {
      const compacting = raw.status === 'compacting';
      const changed = compacting !== this.compacting;
      this.compacting = compacting;
      return changed;
    }
    if (raw.subtype === 'compact_boundary') {
      const changed = this.compacting;
      this.compacting = false;
      return changed;
    }
    if (raw.subtype !== 'init') return this.tasks(raw);
    this.answered = false;
    return true;
  }

  /** The CLI says once which background work is live, and again when that changes. */
  private tasks(raw: Frame): boolean {
    const [agents, others] = [liveAgentIds(raw), liveNonAgentTaskIds(raw)];
    if (!agents || !others) return false;
    this.background = agents.length + others.length;
    return true;
  }

  private streamed(event: Frame | undefined): boolean {
    if (!event) return false;
    this.streams = true;
    switch (event.type) {
      case 'message_start': {
        const usage = record(record(event.message)?.usage);
        this.nextStep(usage);
        // Calls of a message that never came whole.
        this.group?.dropUnfinished();
        this.writing.clear();
        this.block = '';
        this.answered = false;
        return true;
      }
      case 'content_block_start': {
        const started = record(event.content_block);
        if (!started) return false;
        this.block = text(started.type);
        this.speaks(started.text);
        this.step.written += tokensIn(text(started.text));
        if (this.block === 'tool_use' && typeof started.id === 'string') {
          this.openGroup().write(started.id, text(started.name));
          this.writing.set(event.index, started.id);
        }
        return true;
      }
      case 'content_block_delta': {
        const delta = record(event.delta);
        if (!delta) return false;
        if (typeof delta.thinking === 'string') this.step.thoughtText += tokensIn(delta.thinking);
        this.speaks(delta.text);
        this.step.written += tokensIn(text(delta.text)) + tokensIn(text(delta.partial_json));
        const id = this.writing.get(event.index);
        if (id !== undefined) this.group?.writing(id, text(delta.partial_json));
        return true;
      }
      case 'content_block_stop':
        this.block = '';
        return true;
      case 'message_delta': {
        const usage = record(event.usage);
        if (!usage) return false;
        // Cumulative for the call. A provider that says nothing at the start says what it was sent here.
        if (count(usage.output_tokens) > 0) this.step.reported = count(usage.output_tokens);
        this.step.report(usage);
        return true;
      }
      case 'message_stop':
        this.settle();
        this.block = '';
        return true;
      default:
        return false;
    }
  }

  /** A whole message, or a block of one: its calls run now. */
  private said(message: Frame | undefined): boolean {
    // The CLI's own words (an error it reports as a message) are not the model's.
    if (!message || message.model === '<synthetic>') return false;
    const content = blocks(message);
    if (!this.streams) this.saidWhole(message, content);
    for (const part of content) {
      if (!this.streams) this.speaks(part.text);
      if (part.type !== 'tool_use' || typeof part.id !== 'string') continue;
      this.tool = toolName(text(part.name));
      this.openGroup().start(part.id, text(part.name), part.input);
    }
    return content.length > 0;
  }

  /** Without partial frames, a message is all there is to go by. */
  private saidWhole(message: Frame, content: readonly Frame[]): void {
    const id = text(message.id);
    if (this.step.id !== id) this.nextStep(record(message.usage), id);
    for (const part of content) {
      this.step.written += tokensIn(text(part.text)) + tokensIn(text(part.thinking));
      if (part.type === 'tool_use') this.step.written += tokensIn(JSON.stringify(part.input) ?? '');
    }
  }

  private returned(raw: Frame): boolean {
    const results = blocks(raw.message).filter((part) => part.type === 'tool_result');
    for (const part of results) {
      const id = text(part.tool_use_id);
      const ok = part.is_error !== true;
      const said = resultText(part.content);
      const account = ok && results.length === 1 ? record(raw.tool_use_result) : undefined;
      const ended = {
        ok,
        // Its words only when there is no account: a command can print another one's.
        background: account
          ? LAUNCHED.has(account.status) || typeof account.backgroundTaskId === 'string'
          : LAUNCH_WORDS.test(said),
        ...(ok ? { lines: linesOf(account) } : { text: said }),
      };
      if (!this.group?.finish(id, ended)) this.before?.finish(id, ended);
    }
    return results.length > 0;
  }

  /** The model said something to the reader: what it does next is another group. A text can be blank between two calls. */
  private speaks(said: unknown): void {
    if (/\S/.test(text(said))) this.group?.close();
  }

  private nextStep(usage: Frame | undefined, id?: string): void {
    this.settle();
    this.step = new Step(id);
    if (usage) this.step.report(usage);
  }

  private settle(): void {
    if (this.step.settled) return;
    this.step.settled = true;
    this.out += this.step.down;
  }

  private openGroup(): ToolGroup {
    if (this.group && !this.group.closed) return this.group;
    this.before = this.group;
    this.group = new ToolGroup();
    return this.group;
  }
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => text(record(part)?.text)).join('\n');
}

/** The lines a Write or an Edit changed, from the CLI's own account of it. */
function linesOf(result: Frame | undefined): LineChanges | undefined {
  if (!result || !Array.isArray(result.structuredPatch)) return undefined;
  if (result.type === 'create') {
    const content = text(result.content);
    return { added: content === '' ? 0 : content.replace(/\n$/, '').split('\n').length, removed: 0 };
  }
  const lines = { added: 0, removed: 0 };
  for (const hunk of result.structuredPatch) {
    const changed = record(hunk)?.lines;
    for (const line of Array.isArray(changed) ? changed : []) {
      if (text(line).startsWith('+')) lines.added += 1;
      else if (text(line).startsWith('-')) lines.removed += 1;
    }
  }
  return lines;
}
