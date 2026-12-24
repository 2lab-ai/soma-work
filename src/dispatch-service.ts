/**
 * DispatchService - Routes user messages to appropriate workflows
 * Uses ClaudeHandler.dispatchOneShot for the title and size (unified auth path)
 */

import { parseSafeguardFlag, type SafeguardFlagInfo, safeguardFlagOf } from '@soma/common/safeguard';
import * as fs from 'fs';
import * as path from 'path';
import { type AuxModel, auxModelFor } from './agent-runtime/aux-model';
import type { ClaudeHandler } from './claude-handler';
import { scoreComplexity } from './complexity-scorer';
import { decodeSlackEntities, PLACEHOLDER_SESSION_TITLE, sanitizeSessionTitle } from './format/display-title';
import { Logger } from './logger';
import type { SessionLinks, WorkflowType } from './types';
import type { EffortLevel } from './user-settings-store';
import { classifyWorkflow, extractSessionLinks, parseDeployDirective } from './workflow-table';

// Pure title/text helpers live with the title rules in @soma/common; re-exported
// here for existing importers.
export { decodeSlackEntities, sanitizeSessionTitle } from './format/display-title';

// The title and size are a `haiku`-tier aux call (agent-runtime/aux-model.ts): the `haiku` alias for a Claude main
// model, `luna` for Codex, `grok` at effort low for Grok — resolved through the alias table at call time, so a
// model update needs no change here. The main model is the session's model, else the sender's default model.
// DEFAULT_DISPATCH_MODEL (operator) overrides it as-is.

// Reasoning effort for that call when the tier names none (every provider but Grok). With no effort,
// Claude Code sends Haiku a fixed 31,999-token thinking budget (max_tokens 32,000); with it the request
// carries adaptive thinking at this effort.
const DISPATCH_EFFORT: EffortLevel = 'medium';

// Dispatch prompt file path
const DISPATCH_PROMPT_PATH = path.join(__dirname, 'prompt', 'dispatch.prompt');

/**
 * The dispatcher's estimate of how much work the first input asks for: `small` is one task or less
 * (about 10 minutes), `large` is more. The dashboard's epic switch makes an epic only for `large`.
 */
export type DispatchWorkSize = 'small' | 'large';

/** The size field of a dispatch answer, or undefined when it is missing or not one of the two. */
export function parseDispatchWorkSize(raw: unknown): DispatchWorkSize | undefined {
  if (typeof raw !== 'string') return undefined;
  const size = raw.trim().toLowerCase();
  return size === 'small' || size === 'large' ? size : undefined;
}

/** What the message itself says, known the moment it arrives. */
export interface DispatchDecision {
  workflow: WorkflowType;
  /** A title to start with: the message's own first words. */
  title: string;
  /** Set only when no model has to be asked: the title and the size are final (a deploy directive). */
  size?: DispatchWorkSize;
  links?: SessionLinks;
}

/** What a model says about the message, while the turn already runs. Missing → the model gave none. */
export interface DispatchDescription {
  title?: string;
  /** The work size estimate; the dashboard's epic switch is the one reader that waits for it. */
  size?: DispatchWorkSize;
  /**
   * The query itself was blocked by Anthropic's safeguards: the work runs on the same blocked content, so the
   * session initializer halts the session.
   */
  safeguardFlag?: SafeguardFlagInfo;
}

/** How long the title and size may take before the session keeps the title it started with. */
const DESCRIBE_TIMEOUT_MS = 30_000;

/**
 * What a session's first message starts: the workflow is read off the message in code (`workflow-table.ts`), so the
 * turn starts at once; a small model names the session and estimates the work meanwhile.
 */
class DispatchService {
  private logger = new Logger('DispatchService');
  /** DEFAULT_DISPATCH_MODEL — the operator override; unset → the `haiku` tier of the main model. */
  private modelOverride: string | undefined;
  private dispatchPrompt: string | undefined;
  private isConfigured: boolean = false;
  private claudeHandler: ClaudeHandler | undefined;

  constructor(claudeHandler?: ClaudeHandler) {
    this.claudeHandler = claudeHandler;
    this.modelOverride = process.env.DEFAULT_DISPATCH_MODEL || undefined;
    this.loadDispatchPrompt();
    this.validateConfiguration();
  }

  /**
   * Set ClaudeHandler instance (for lazy initialization)
   */
  setClaudeHandler(claudeHandler: ClaudeHandler): void {
    this.claudeHandler = claudeHandler;
    this.validateConfiguration();
  }

  private loadDispatchPrompt(): void {
    try {
      if (fs.existsSync(DISPATCH_PROMPT_PATH)) {
        this.dispatchPrompt = fs.readFileSync(DISPATCH_PROMPT_PATH, 'utf-8');
        this.logger.debug('Loaded dispatch prompt', { path: DISPATCH_PROMPT_PATH });
      } else {
        this.logger.warn('Dispatch prompt not found', { path: DISPATCH_PROMPT_PATH });
      }
    } catch (error) {
      this.logger.error('Failed to load dispatch prompt', error);
    }
  }

  /**
   * Validate dispatch configuration at startup
   */
  private validateConfiguration(): void {
    if (!this.dispatchPrompt) {
      this.logger.error('DISPATCH CONFIG ERROR: No dispatch prompt loaded. Sessions keep the title they start with.', {
        expectedPath: DISPATCH_PROMPT_PATH,
        modelOverride: this.modelOverride,
      });
      this.isConfigured = false;
      return;
    }

    // Note: No ANTHROPIC_API_KEY check needed - we use ClaudeHandler's auth (subscription credentials)
    this.isConfigured = true;
    this.logger.debug('Dispatch service configured', {
      modelOverride: this.modelOverride,
      promptLength: this.dispatchPrompt.length,
      hasClaudeHandler: !!this.claudeHandler,
    });
  }

  /**
   * Check if dispatch service is properly configured
   */
  isReady(): boolean {
    return this.isConfigured && !!this.claudeHandler;
  }

  /** The workflow, the links and a title to start with, read off the message in code. */
  classify(userMessage: string): DispatchDecision {
    const text = decodeSlackEntities(userMessage ?? '');
    const complexity = scoreComplexity(userMessage);
    const links = extractSessionLinks(text);
    const directive = parseDeployDirective(userMessage);
    const decision: DispatchDecision = {
      workflow: classifyWorkflow(userMessage),
      title: directive
        ? this.sanitizeTitle(`${directive.repos.join(',')} ${directive.source} -> ${directive.target} Deploy`)
        : this.generateFallbackTitle(text, links),
      ...(directive ? { size: 'small' as const } : {}),
      ...(Object.keys(links).length > 0 ? { links } : {}),
    };
    this.logger.info(
      `📍 DISPATCH → [${decision.workflow}] "${decision.title}" complexity=${complexity.score}/${complexity.tier}`,
      {
        workflow: decision.workflow,
        title: decision.title,
        links: Object.keys(links),
        complexity: { score: complexity.score, tier: complexity.tier },
      },
    );
    return decision;
  }

  /**
   * Ask a small model for the session's title and the size of the work. Never rejects; what it did not say is missing.
   * @param tenantUserId - The Slack user who sent the message. In llmux mode the call carries their own key (metered
   *   under their tenant); absent → the shared key. Their default model is the main model when no session model is given.
   * @param mainModel - The model of the session the message lands in, when it exists: the call's tier follows its
   *   provider.
   */
  async describe(userMessage: string, tenantUserId?: string, mainModel?: string): Promise<DispatchDescription> {
    if (!this.isConfigured || !this.dispatchPrompt || !this.claudeHandler) {
      this.logger.warn('DISPATCH: no title or size — the service is not configured');
      return {};
    }
    const startTime = Date.now();
    const aux = this.auxModel(tenantUserId, mainModel);
    const abortController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abortController.abort('describe-timeout');
        reject(new Error(`no answer in ${DESCRIBE_TIMEOUT_MS} ms`));
      }, DESCRIBE_TIMEOUT_MS);
    });
    try {
      const responseText = await Promise.race([
        this.claudeHandler.dispatchOneShot(
          userMessage,
          this.dispatchPrompt,
          aux.model,
          abortController,
          undefined,
          undefined,
          aux.effort ?? DISPATCH_EFFORT,
          { tenantUserId },
        ),
        late,
      ]);
      const blocked = parseSafeguardFlag(responseText);
      if (blocked) {
        this.logger.warn('DISPATCH: title query blocked by Anthropic safeguards', { ...blocked });
        return { safeguardFlag: blocked };
      }
      const description = this.parseResponse(responseText);
      this.logger.info(
        `DISPATCH: titled "${description.title ?? '?'}" size=${description.size ?? '?'} (${Date.now() - startTime}ms)`,
        { ...description, model: aux.model },
      );
      return description;
    } catch (error) {
      const blocked = safeguardFlagOf(error);
      this.logger.warn('DISPATCH: no title or size', {
        elapsedMs: Date.now() - startTime,
        error: (error as Error)?.message ?? String(error),
      });
      return blocked ? { safeguardFlag: blocked } : {};
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Extract JSON object from text using brace balancing
   * Handles nested objects and strings containing braces
   */
  private extractJson(text: string): string | null {
    const start = text.indexOf('{');
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let escapeNext = false;

    for (let i = start; i < text.length; i++) {
      const char = text[i];

      // Handle escape sequences in strings
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (char === '\\' && inString) {
        escapeNext = true;
        continue;
      }

      // Toggle string mode on quotes
      if (char === '"') {
        inString = !inString;
        continue;
      }

      // Skip brace counting inside strings
      if (inString) continue;

      // Track brace depth
      if (char === '{') depth++;
      if (char === '}') {
        depth--;
        if (depth === 0) {
          return text.slice(start, i + 1);
        }
      }
    }

    return null;
  }

  /** The title and size of a model answer (JSON); what is missing or odd is left out. */
  private parseResponse(text: string): DispatchDescription {
    const jsonStr = this.extractJson(text);
    try {
      const parsed = jsonStr ? JSON.parse(jsonStr) : undefined;
      const title = typeof parsed?.title === 'string' ? sanitizeSessionTitle(parsed.title) : '';
      const size = parseDispatchWorkSize(parsed?.size);
      return { ...(title ? { title } : {}), ...(size ? { size } : {}) };
    } catch (error) {
      this.logger.warn('DISPATCH: answer is not JSON', {
        textPreview: text.substring(0, 100),
        error: (error as Error)?.message ?? String(error),
      });
      return {};
    }
  }

  /**
   * Sanitize title to remove Slack special formatting
   * Prevents mention injection (<!channel>, <@U123>) and link formatting
   */
  private sanitizeTitle(title: string): string {
    return sanitizeSessionTitle(title) || PLACEHOLDER_SESSION_TITLE;
  }

  /** The message's own first words; for a message that is only links, what they name. */
  private generateFallbackTitle(message: string, links: SessionLinks = {}): string {
    const words = sanitizeSessionTitle(message.replace(/<?https?:\/\/[^\s>]+>?/g, ' '));
    const named = [links.issue, links.pr, links.doc].map((link) => link?.label).filter(Boolean);
    const title = words || named.join(' · ');
    return title.length > 50 ? `${title.substring(0, 50)}...` : title || PLACEHOLDER_SESSION_TITLE;
  }

  /** The model (and grok effort) for this sender / session — see the tier note at the top. */
  private auxModel(tenantUserId?: string, mainModel?: string): AuxModel {
    return auxModelFor('haiku', { mainModel, userId: tenantUserId, override: this.modelOverride });
  }
}

// Singleton instance
let dispatchServiceInstance: DispatchService | undefined;

/**
 * Get singleton DispatchService instance
 */
export function getDispatchService(): DispatchService {
  if (!dispatchServiceInstance) {
    dispatchServiceInstance = new DispatchService();
  }
  return dispatchServiceInstance;
}

/**
 * Initialize dispatch service with ClaudeHandler
 * Must be called once after ClaudeHandler is created
 */
export function initializeDispatchService(claudeHandler: ClaudeHandler): DispatchService {
  const service = getDispatchService();
  service.setClaudeHandler(claudeHandler);
  return service;
}
