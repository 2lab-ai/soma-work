/**
 * Command parsing utilities for Slack bot commands
 */

// Every effort level the app sets — soma-lib `EFFORT_LEVELS` (this package does not depend on soma-lib): the SDK's
// five, then `ultra` and `persistent` (Codex's persistent mode, llmux #349), which only a model whose llmux catalog
// menu lists them runs (the setters check the model).
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

export type CctAction =
  | { action: 'status' }
  | { action: 'set'; target: string }
  | { action: 'next' }
  | { action: 'usage'; target?: string }
  | { action: 'add-forbidden' }
  | { action: 'rm-forbidden' }
  | { action: 'auto'; dry: boolean };

/**
 * Auth backend command (#llmux runtime switch).
 *   - `auth`                        → { action: 'status' }  (mode card)
 *   - `auth llmux` / `auth cct|ccp` → { action: 'set-mode', mode }
 *   - `set auth llmux|cct|ccp`      → same (legacy `set auth` form)
 *   - `auth switch <name>`          → { action: 'switch', target } (llmux manual switch)
 *   - `auth key` / bare `key`       → { action: 'key' } (DM the caller their
 *     personal llmux client key + local Claude Code setup; non-admin allowed)
 *   - `auth key rotate` / `key rotate` → { action: 'key-rotate' } (replace the
 *     caller's key: the old secret stops working, the new one is DMed; non-admin allowed)
 */
export type AuthCommandAction =
  | { action: 'status' }
  | { action: 'set-mode'; mode: 'llmux' | 'ccp' }
  | { action: 'switch'; target: string }
  | { action: 'key' }
  | { action: 'key-rotate' };

export type BypassAction = 'on' | 'off' | 'status';
export type SandboxAction = 'on' | 'off' | 'status';
export type SandboxTarget = 'sandbox' | 'network';
export type SandboxCommand = { target: SandboxTarget; action: SandboxAction };
export type PersonaAction = { action: 'list' | 'status' | 'set'; persona?: string };
export type MemoryAction =
  | { action: 'show' }
  | { action: 'clear'; index?: number }
  | { action: 'save'; target: 'memory' | 'user'; content: string }
  // Hierarchical (taxonomy) memory — user-facing text interface.
  | { action: 'pages' } // list the semantic page index + episodic days
  | { action: 'page'; id: string } // show one semantic page (e.g. agent/foo, project/x/1)
  | { action: 'search'; query: string } // search pages by keyword
  | { action: 'episodic'; date?: string } // show episodic observations for a day
  | { action: 'note'; content: string } // append an episodic observation (manage)
  | { action: 'rmpage'; id: string } // remove a semantic page (manage)
  | { action: 'help' }; // list all memory subcommands
export type ModelAction = { action: 'list' | 'status' | 'set'; model?: string };
export type NewCommandResult = { prompt?: string };
export type GoalAction =
  | { action: 'status' }
  | { action: 'set'; objective: string }
  | { action: 'pause' }
  // `goal resume` — the most recently paused goal; `goal resume <n>` — the
  // n-th paused goal as `goal` lists it (1-based).
  | { action: 'resume'; index?: number }
  | { action: 'complete' }
  | { action: 'clear' }
  // `goal auto` / `set goal auto` — toggle (or explicitly set) the per-user
  // autogoal mode. `mode` undefined ⇒ toggle the current value.
  | { action: 'auto'; mode?: 'on' | 'off' }
  // `goal max <N>` / `set goal <N>` — override the auto-continuation cap.
  // The parser passes the raw integer through; the handler clamps/validates.
  | { action: 'max'; max: number }
  | { action: 'invalid'; reason: 'missing_objective' | 'invalid_max' };
export type OnboardingCommandResult = { prompt?: string };
export type SessionsCommandResult = { isPublic: boolean };
export type SessionThemeCommandResult = { theme: string | null } | null;
export type LinkCommandResult = { linkType: 'issue' | 'pr' | 'doc'; url: string } | null;
export type SessionCommandAction =
  | { type: 'info' }
  | { type: 'model'; action: 'status' | 'set'; model?: string }
  | { type: 'verbosity'; action: 'status' | 'set'; level?: string }
  | { type: 'effort'; action: 'status' | 'set'; level?: string }
  | { type: 'thinking'; action: 'status' | 'set'; value?: string }
  | { type: 'thinking_summary'; action: 'status' | 'set'; value?: string };

/**
 * Leading inline session directives parsed off an instruction message.
 * See `CommandParser.parseInlineSessionDirectives`.
 */
export interface InlineSessionDirectives {
  /** Raw model input from a leading `%model <value>` directive (unresolved alias). */
  model?: string;
  /** True when a leading `%nogoal` directive was present. */
  noGoal: boolean;
  /** Instruction text remaining after stripping the leading directives. */
  remainder: string;
}

export type MarketplaceAction =
  | { action: 'list' }
  | { action: 'add'; repo: string; name?: string; ref?: string }
  | { action: 'remove'; name: string };

export type PluginsAction =
  | { action: 'list' }
  | { action: 'add'; pluginRef: string }
  | { action: 'remove'; pluginRef: string }
  | { action: 'update' }
  | { action: 'rollback'; pluginRef: string }
  | { action: 'backups'; pluginRef: string };

export type EmailAction = { action: 'status' } | { action: 'set'; email: string };

/**
 * Autoskill command actions. `status` renders the management card (bare
 * `autoskill`); `set` replaces the registered list (`set autoskill a, b`),
 * with an empty list meaning "clear".
 */
export type AutoskillAction = { action: 'status' } | { action: 'set'; skills: string[] };

export type RateAction = { action: 'status' } | { action: 'up' } | { action: 'down' };

export type AdminAction =
  | { action: 'menu' }
  | { action: 'setup' }
  | { action: 'delegate'; rest: string }
  | { action: 'accept'; targetUser: string }
  | { action: 'deny'; targetUser: string }
  | { action: 'users' }
  | { action: 'config'; sub: 'show' }
  | { action: 'config'; sub: 'set'; key: string; value: string };

/**
 * Sub-command roots accepted after the `admin ` prefix that are delegated to
 * their original handlers (PromptHandler, SandboxHandler, …). Restricting to
 * known roots keeps prose like "admin 페이지 만들어줘" out of the command
 * router (it falls through to the model instead).
 */
const ADMIN_DELEGATE_ROOTS = ['show', 'sandbox', 'plugins', 'cct', 'ui-test'] as const;
const ADMIN_SUB_ROOTS = ['setup', 'users', 'accept', 'deny', 'config', ...ADMIN_DELEGATE_ROOTS] as const;
const ADMIN_COMMAND_RE = new RegExp(`^\\/?admin(?:\\s+(?:${ADMIN_SUB_ROOTS.join('|')})\\b[\\s\\S]*)?$`, 'i');

export class CommandParser {
  /**
   * Check if text is an admin command.
   *
   * Two grammars are accepted:
   * - Canonical `admin` namespace (#1076): `admin`, `admin setup`,
   *   `admin users`, `admin accept @user`, `admin config …`, and
   *   `admin <delegated>` for admin-gated commands owned by other handlers
   *   (`admin show prompt`, `admin sandbox on`, …).
   * - Legacy bare forms (`accept`/`deny`/`users`/`config`) kept as aliases.
   */
  static isAdminCommand(text: string): boolean {
    const trimmed = text.trim();
    return (
      ADMIN_COMMAND_RE.test(trimmed) ||
      /^\/?(?:accept|deny)\s+<@\w+(?:\|[^>]*)?>$/i.test(trimmed) ||
      /^\/?users$/i.test(trimmed) ||
      /^\/?config\s+\S+/i.test(trimmed)
    );
  }

  /**
   * Parse admin command
   */
  static parseAdminCommand(text: string): AdminAction | null {
    const trimmed = text.trim();

    // Bare `admin` → admin command menu
    if (/^\/?admin$/i.test(trimmed)) {
      return { action: 'menu' };
    }

    // `admin setup` → idempotent re-initialization
    if (/^\/?admin\s+setup$/i.test(trimmed)) {
      return { action: 'setup' };
    }

    // `admin <rest>` → namespaced legacy actions (accept/deny/users/config)
    // or delegation to another admin-gated handler (show/sandbox/plugins/…).
    const adminPrefixMatch = trimmed.match(/^\/?admin\s+([\s\S]+)$/i);
    if (adminPrefixMatch) {
      const rest = adminPrefixMatch[1].trim();
      const namespaced = CommandParser.parseAdminCommand(rest);
      if (namespaced && namespaced.action !== 'menu' && namespaced.action !== 'setup') {
        return namespaced;
      }
      const root = rest.split(/\s+/)[0]?.toLowerCase() ?? '';
      if ((ADMIN_DELEGATE_ROOTS as readonly string[]).includes(root)) {
        return { action: 'delegate', rest };
      }
      return null;
    }

    // accept <@U123> or accept <@U123|name>
    const acceptMatch = trimmed.match(/^\/?accept\s+<@(\w+)(?:\|[^>]*)?>$/i);
    if (acceptMatch) {
      return { action: 'accept', targetUser: acceptMatch[1] };
    }

    // deny <@U123> or deny <@U123|name>
    const denyMatch = trimmed.match(/^\/?deny\s+<@(\w+)(?:\|[^>]*)?>$/i);
    if (denyMatch) {
      return { action: 'deny', targetUser: denyMatch[1] };
    }

    // users
    if (/^\/?users$/i.test(trimmed)) {
      return { action: 'users' };
    }

    // config show
    if (/^\/?config\s+show$/i.test(trimmed)) {
      return { action: 'config', sub: 'show' };
    }

    // config KEY=VALUE
    const configSetMatch = trimmed.match(/^\/?config\s+(\w+)=(.*)$/i);
    if (configSetMatch) {
      return { action: 'config', sub: 'set', key: configSetMatch[1], value: configSetMatch[2] };
    }

    return null;
  }

  /**
   * Check if text is an auth command (#llmux runtime switch).
   *
   * Accepted: `auth`, `auth llmux`, `auth cct`, `auth ccp`,
   * `set auth llmux|cct|ccp`, `auth switch <name>`, `auth key [rotate]`, and the
   * bare `key [rotate]` shorthand (exact words only — prose starting with "key"
   * stays chat).
   */
  static isAuthCommand(text: string): boolean {
    const trimmed = text.trim();
    if (/^\/?key(?:\s+rotate)?$/i.test(trimmed)) return true;
    return /^\/?(?:set\s+)?auth(?:\s+(?:llmux|cct|ccp|key(?:\s+rotate)?|switch\s+\S+))?$/i.test(trimmed);
  }

  /** Parse an auth command. See {@link AuthCommandAction}. */
  static parseAuthCommand(text: string): AuthCommandAction {
    const trimmed = text.trim();
    if (/^\/?key\s+rotate$/i.test(trimmed) || /^\/?(?:set\s+)?auth\s+key\s+rotate$/i.test(trimmed)) {
      return { action: 'key-rotate' };
    }
    if (/^\/?key$/i.test(trimmed) || /^\/?(?:set\s+)?auth\s+key$/i.test(trimmed)) {
      return { action: 'key' };
    }
    const modeMatch = trimmed.match(/^\/?(?:set\s+)?auth\s+(llmux|cct|ccp)$/i);
    if (modeMatch) {
      const raw = modeMatch[1].toLowerCase();
      return { action: 'set-mode', mode: raw === 'llmux' ? 'llmux' : 'ccp' };
    }
    const switchMatch = trimmed.match(/^\/?auth\s+switch\s+(\S+)$/i);
    if (switchMatch) {
      return { action: 'switch', target: switchMatch[1] };
    }
    return { action: 'status' };
  }

  /**
   * Check if text is a cct command.
   *
   * `/z` refactor (#506): only the canonical `cct` / `cct set <n>` / `cct next`
   * forms are accepted. Legacy `set_cct <n>` / `nextcct` underscore aliases
   * are no longer recognised — ZRouter.translateToLegacy bridges the `/z` form
   * before we reach here.
   *
   * Wave 5 (#569): the text grammar is now READ-ONLY for write operations.
   * `cct usage [<name>]` is accepted; `cct add …` and `cct rm …` are matched
   * so the handler can emit a "use the card" error — token mutation via text
   * is disabled in favour of the `/z cct` Block Kit modal buttons.
   */
  static isCctCommand(text: string): boolean {
    return /^\/?cct(?:\s+(?:next|set\s+\S+|usage(?:\s+\S+)?|add(?:\s+.*)?|rm(?:\s+.*)?|remove(?:\s+.*)?|auto(?:\s+dry)?))?$/i.test(
      text.trim(),
    );
  }

  /**
   * Parse cct command.
   *
   * Accepted forms:
   *   - `cct`                          → { action: 'status' }
   *   - `cct set <name>`               → { action: 'set', target }
   *   - `cct next`                     → { action: 'next' }
   *   - `cct usage`                    → { action: 'usage' }
   *   - `cct usage <name>`             → { action: 'usage', target }
   *   - `cct add …`                    → { action: 'add-forbidden' } (handler emits error)
   *   - `cct rm …` / `cct remove …`    → { action: 'rm-forbidden' } (handler emits error)
   */
  static parseCctCommand(text: string): CctAction {
    const trimmed = text.trim();
    if (/^\/?cct\s+next$/i.test(trimmed)) {
      return { action: 'next' };
    }
    const setMatch = trimmed.match(/^\/?cct\s+set\s+(\S+)$/i);
    if (setMatch) {
      return { action: 'set', target: setMatch[1] };
    }
    // usage with optional name
    const usageMatch = trimmed.match(/^\/?cct\s+usage(?:\s+(\S+))?$/i);
    if (usageMatch) {
      const target = usageMatch[1];
      return target ? { action: 'usage', target } : { action: 'usage' };
    }
    // auto — manual admin trigger of #737 auto-rotate. Longest-match first:
    // `cct auto dry` (eval-only) MUST be tested before `cct auto` (live rotate)
    // so the bare form is not greedy-matched first. Force-on at the handler:
    // the AUTO_ROTATE_ENABLED env knob gates the *hourly* tick only — `cct auto`
    // is an explicit operator request and must always evaluate.
    if (/^\/?cct\s+auto\s+dry$/i.test(trimmed)) {
      return { action: 'auto', dry: true };
    }
    if (/^\/?cct\s+auto$/i.test(trimmed)) {
      return { action: 'auto', dry: false };
    }
    // add / rm / remove — forbidden via text; handler returns error referencing the card.
    if (/^\/?cct\s+add\b/i.test(trimmed)) {
      return { action: 'add-forbidden' };
    }
    if (/^\/?cct\s+(?:rm|remove)\b/i.test(trimmed)) {
      return { action: 'rm-forbidden' };
    }
    return { action: 'status' };
  }

  /**
   * Check if text is an MCP info command.
   *
   * `/z` refactor (#506): legacy `servers` / `server` / `?` suffix aliases
   * are removed — only the canonical `mcp` / `mcp list` / `mcp info` /
   * `mcp status` forms are accepted.
   */
  static isMcpInfoCommand(text: string): boolean {
    return /^\/?mcp(?:\s+(?:info|list|status))?$/i.test(text.trim());
  }

  /**
   * Check if text is an MCP reload command.
   */
  static isMcpReloadCommand(text: string): boolean {
    return /^\/?mcp\s+(?:reload|refresh)$/i.test(text.trim());
  }

  /**
   * Check if text is the `dashboard` Slack command (issue #704).
   *
   * Accepts bare `dashboard` / `/dashboard`. Sub-commands are intentionally
   * NOT supported — the command's sole job is to mint and reply with a
   * one-click SSO URL for the requesting user.
   */
  static isDashboardCommand(text: string): boolean {
    return /^\/?dashboard$/i.test(text.trim());
  }

  /**
   * Check if text is a bypass command
   */
  // --- Notify command ---
  static isNotifyCommand(text: string): boolean {
    return /^\/?notify\s/i.test(text.trim()) || /^\/?notify$/i.test(text.trim());
  }

  static parseNotifyCommand(text: string): { action: string; value?: string } | null {
    const trimmed = text.trim().replace(/^\//, '');
    // Handle "notify telegram off" as a special case
    const telegramOffMatch = trimmed.match(/^notify\s+telegram\s+off$/i);
    if (telegramOffMatch) {
      return { action: 'telegram_off' };
    }
    const match = trimmed.match(/^notify\s+(on|off|status|telegram)\s*(.*)$/i);
    if (!match) return null;
    return { action: match[1].toLowerCase(), value: match[2] || undefined };
  }

  // --- Webhook command ---
  static isWebhookCommand(text: string): boolean {
    return /^\/?webhook\s/i.test(text.trim()) || /^\/?webhook$/i.test(text.trim());
  }

  static parseWebhookCommand(text: string): { action: string; value?: string } | null {
    const trimmed = text.trim().replace(/^\//, '');
    const match = trimmed.match(/^webhook\s+(register|remove|test)\s*(.*)$/i);
    if (!match) return null;
    return { action: match[1].toLowerCase(), value: match[2] || undefined };
  }

  static isBypassCommand(text: string): boolean {
    return /^\/?bypass(?:\s+(?:on|off|true|false|enable|disable|status))?$/i.test(text.trim());
  }

  /**
   * Parse bypass command to determine action
   */
  static parseBypassCommand(text: string): BypassAction {
    const match = text.trim().match(/^\/?bypass(?:\s+(on|off|true|false|enable|disable|status))?$/i);
    if (!match?.[1]) {
      return 'status';
    }

    const action = match[1].toLowerCase();
    const enableActions = ['on', 'true', 'enable'];
    const disableActions = ['off', 'false', 'disable'];

    if (enableActions.includes(action)) return 'on';
    if (disableActions.includes(action)) return 'off';
    return 'status';
  }

  /**
   * Matches:
   *   sandbox
   *   sandbox on|off|true|false|enable|disable|status
   *   sandbox network
   *   sandbox network on|off|true|false|enable|disable|status
   */
  static isSandboxCommand(text: string): boolean {
    return /^\/?sandbox(?:\s+network)?(?:\s+(?:on|off|true|false|enable|disable|status))?$/i.test(text.trim());
  }

  /**
   * Parse sandbox command. Returns `{ target, action }` where target is
   * either `sandbox` (the OS-level sandbox itself) or `network` (the
   * per-user network allowlist toggle inside the sandbox). Missing action
   * resolves to `status`.
   */
  static parseSandboxCommand(text: string): SandboxCommand {
    const match = text.trim().match(/^\/?sandbox(?:\s+(network))?(?:\s+(on|off|true|false|enable|disable|status))?$/i);
    const target: SandboxTarget = match?.[1] ? 'network' : 'sandbox';
    if (!match?.[2]) {
      return { target, action: 'status' };
    }

    const action = match[2].toLowerCase();
    const enableActions = ['on', 'true', 'enable'];
    const disableActions = ['off', 'false', 'disable'];

    if (enableActions.includes(action)) return { target, action: 'on' };
    if (disableActions.includes(action)) return { target, action: 'off' };
    return { target, action: 'status' };
  }

  /**
   * Check if text is a memory command
   */
  static isMemoryCommand(text: string): boolean {
    const t = text.trim();
    // L1 verbs (show/clear/save) plus the hierarchical-memory verbs
    // (pages/index/list/page/search/episodic/note/rmpage/help). Only known
    // verbs route here so plain prose starting with "memory" is left to the agent.
    return /^\/?memory(?:\s+(?:show(?:\s+.+)?|clear(?:\s+\d+)?|save\s+(?:user|memory)\s+.+|pages|index|list|page\s+.+|search\s+.+|episodic(?:\s+\S+)?|note\s+.+|rmpage\s+.+|help))?$/i.test(
      t,
    );
  }

  /**
   * Parse memory command. Recognizes the flat L1 verbs (show/save/clear) and
   * the hierarchical-memory text interface (pages/page/search/episodic/note/
   * rmpage/help).
   */
  static parseMemoryCommand(text: string): MemoryAction {
    const trimmed = text.trim();

    // memory save user|memory <content>
    const saveMatch = trimmed.match(/^\/?memory\s+save\s+(user|memory)\s+(.+)$/is);
    if (saveMatch) {
      return { action: 'save', target: saveMatch[1].toLowerCase() as 'memory' | 'user', content: saveMatch[2].trim() };
    }

    if (/^\/?memory\s+clear\s+(\d+)$/i.test(trimmed)) {
      const match = trimmed.match(/^\/?memory\s+clear\s+(\d+)$/i);
      return { action: 'clear', index: parseInt(match![1], 10) };
    }

    if (/^\/?memory\s+clear$/i.test(trimmed)) {
      return { action: 'clear' };
    }

    // ── Hierarchical memory verbs ──
    if (/^\/?memory\s+(pages|index|list)$/i.test(trimmed)) {
      return { action: 'pages' };
    }

    if (/^\/?memory\s+help$/i.test(trimmed)) {
      return { action: 'help' };
    }

    // memory rmpage <id>  |  memory page rm <id>
    const rmMatch = trimmed.match(/^\/?memory\s+(?:rmpage|page\s+rm)\s+(.+)$/i);
    if (rmMatch) {
      return { action: 'rmpage', id: rmMatch[1].trim() };
    }

    // memory page <id>  |  memory show <id>
    const pageMatch = trimmed.match(/^\/?memory\s+(?:page|show)\s+(.+)$/i);
    if (pageMatch) {
      return { action: 'page', id: pageMatch[1].trim() };
    }

    const searchMatch = trimmed.match(/^\/?memory\s+search\s+(.+)$/i);
    if (searchMatch) {
      return { action: 'search', query: searchMatch[1].trim() };
    }

    // memory episodic [YYYY-MM-DD]
    const epMatch = trimmed.match(/^\/?memory\s+episodic(?:\s+(\S+))?$/i);
    if (epMatch) {
      return { action: 'episodic', date: epMatch[1]?.trim() };
    }

    const noteMatch = trimmed.match(/^\/?memory\s+note\s+(.+)$/is);
    if (noteMatch) {
      return { action: 'note', content: noteMatch[1].trim() };
    }

    return { action: 'show' };
  }

  /**
   * Check if text is a persona command
   */
  static isPersonaCommand(text: string): boolean {
    return /^\/?persona(?:\s+(?:list|status|set\s+\S+))?$/i.test(text.trim());
  }

  /**
   * Parse persona command
   */
  static parsePersonaCommand(text: string): PersonaAction {
    const trimmed = text.trim();

    if (/^\/?persona\s+list$/i.test(trimmed)) {
      return { action: 'list' };
    }

    const setMatch = trimmed.match(/^\/?persona\s+set\s+(\S+)$/i);
    if (setMatch) {
      return { action: 'set', persona: setMatch[1] };
    }

    return { action: 'status' };
  }

  /**
   * Check if text is a model command
   */
  static isModelCommand(text: string): boolean {
    return /^\/?model(?:\s+(?:list|status|set\s+\S+|\S+))?$/i.test(text.trim());
  }

  /**
   * Parse model command
   */
  static parseModelCommand(text: string): ModelAction {
    const trimmed = text.trim();

    if (/^\/?model\s+list$/i.test(trimmed)) {
      return { action: 'list' };
    }

    // Match "model set opus-4.5" or "model opus-4.5" (shorthand)
    const setMatch = trimmed.match(/^\/?model\s+(?:set\s+)?(\S+)$/i);
    if (setMatch && setMatch[1] !== 'list' && setMatch[1] !== 'status') {
      return { action: 'set', model: setMatch[1] };
    }

    return { action: 'status' };
  }

  /**
   * Check if text is a verbosity command
   */
  static isVerbosityCommand(text: string): boolean {
    return /^\/?verbosity(?:\s+\S+)?$/i.test(text.trim());
  }

  /**
   * Parse verbosity command
   */
  static parseVerbosityCommand(text: string): { action: 'status' | 'set'; level?: string } {
    const trimmed = text.trim();
    const match = trimmed.match(/^\/?verbosity\s+(\S+)$/i);
    if (match && match[1] !== 'status') {
      return { action: 'set', level: match[1] };
    }
    return { action: 'status' };
  }

  /**
   * Check if text is an effort command (user-global setter).
   *
   * `effort` / `effort <level>` sets the user's default effort level and
   * persists it via `userSettingsStore.setUserDefaultEffort()`. Affects all
   * future sessions plus the current session live.
   *
   * Session-only changes use the `%effort` / `$effort` prefix forms handled
   * by `SessionCommandHandler`. Invariant: bare command = user-global,
   * prefixed command = session-scoped.
   */
  static isEffortCommand(text: string): boolean {
    return /^\/?effort(?:\s+\S+)?$/i.test(text.trim());
  }

  /**
   * Parse effort command: `effort`, `effort status`, `effort <level>`.
   */
  static parseEffortCommand(text: string): { action: 'status' | 'set'; level?: string } {
    const trimmed = text.trim();
    const match = trimmed.match(/^\/?effort\s+(\S+)$/i);
    if (match && match[1] !== 'status') {
      return { action: 'set', level: match[1] };
    }
    return { action: 'status' };
  }

  /**
   * Check if text is a restore credentials command.
   *
   * `/z` refactor (#506): legacy `credentials` / `credentials status` aliases
   * are removed — only `restore` / `restore status` / `restore restore` forms
   * are accepted; a removed alias falls through as an unhandled command.
   */
  static isRestoreCommand(text: string): boolean {
    return /^\/?restore(?:\s+(?:restore|status))?$/i.test(text.trim());
  }

  /**
   * Check if text is a "show prompt" command (admin only).
   *
   * `/z` refactor (#506): underscore alias `show_prompt` is removed —
   * only the space form `show prompt` is accepted.
   */
  static isShowPromptCommand(text: string): boolean {
    return /^\/?show\s+prompt$/i.test(text.trim());
  }

  /**
   * Check if text is a "show instructions" command (admin only).
   *
   * `/z` refactor (#506): underscore alias `show_instructions` is removed —
   * only the space form `show instructions` is accepted.
   */
  static isShowInstructionsCommand(text: string): boolean {
    return /^\/?show\s+instructions$/i.test(text.trim());
  }

  /**
   * Check if text is a help command.
   *
   * `/z` refactor (#506): legacy `commands` / `command` / `?` suffix aliases
   * are removed — only `help` is accepted.
   */
  static isHelpCommand(text: string): boolean {
    return /^\/?help$/i.test(text.trim());
  }

  /**
   * Check if text is a context command (shows token usage)
   */
  static isContextCommand(text: string): boolean {
    return /^\/?context$/i.test(text.trim());
  }

  /**
   * Check if text is a usage command
   */
  static isUsageCommand(text: string): boolean {
    return /^\/?usage(?:\s+.*)?$/i.test(text.trim());
  }

  /**
   * Parse usage command: usage [week|month] [@user]
   */
  static parseUsageCommand(text: string): { period: 'today' | 'week' | 'month'; userId?: string } {
    const trimmed = text.trim().replace(/^\//, '');
    let period: 'today' | 'week' | 'month' = 'today';
    let userId: string | undefined;

    const parts = trimmed
      .replace(/^usage\s*/i, '')
      .trim()
      .split(/\s+/);
    for (const part of parts) {
      if (/^week$/i.test(part)) period = 'week';
      else if (/^month$/i.test(part)) period = 'month';
      else if (/^today$/i.test(part)) period = 'today';
      else {
        // Match Slack user mention: <@U123ABC> or <@U123ABC|name>
        const userMatch = part.match(/^<@(\w+)(?:\|[^>]*)?>$/);
        if (userMatch) userId = userMatch[1];
      }
    }

    return { period, userId };
  }

  /**
   * Check if text is a renew command (save → reset → load)
   * Supports: renew, /renew, renew <prompt>, /renew <prompt>
   */
  static isRenewCommand(text: string): boolean {
    return /^\/?renew(?:\s+[\s\S]*)?$/i.test(text.trim());
  }

  /**
   * Check if text is a /compact command (force context compaction).
   * Also accepts `--yes` as the explicit confirmation variant re-dispatched
   * by the compact_confirm action handler. Anything else after `compact`
   * (e.g. extraneous args) does not match.
   */
  static isCompactCommand(text: string): boolean {
    return /^\/?compact(?:\s+--yes)?$/i.test(text.trim());
  }

  /**
   * Parse `/compact` variants. `confirmed === true` iff the text carries
   * the `--yes` flag (explicit confirmation re-dispatch from the button
   * handler). Used by `CompactHandler.execute` to decide whether to show
   * the yes/no prompt or run the compaction immediately.
   */
  static parseCompactCommand(text: string): { confirmed: boolean } {
    return { confirmed: /^\/?compact\s+--yes$/i.test(text.trim()) };
  }

  /**
   * Check if text is a /compact-threshold command (set per-user auto-compact threshold).
   * Matches `/compact-threshold`, `/compact-threshold 80`, `compact-threshold abc`, etc.
   * See #617 AC1/AC7.
   */
  static isCompactThresholdCommand(text: string): boolean {
    return /^\/?compact-threshold(?:\s+\S+)?$/i.test(text.trim());
  }

  /**
   * Parse /compact-threshold command. Returns raw argument string when present,
   * `undefined` when no argument (current-value query per AC7).
   */
  static parseCompactThresholdCommand(text: string): { rawArg?: string } {
    const match = text.trim().match(/^\/?compact-threshold(?:\s+(\S+))?$/i);
    if (!match) return {};
    return { rawArg: match[1] };
  }

  /** Check if text is the session-scoped token autocompact command. */
  static isAutoCompactCommand(text: string): boolean {
    return /^\/?autocompact(?:\s+\S+)?$/i.test(text.trim());
  }

  /** Parse `/autocompact [tokens|reset]`. */
  static parseAutoCompactCommand(text: string): { rawArg?: string } {
    const match = text.trim().match(/^\/?autocompact(?:\s+(\S+))?$/i);
    if (!match) return {};
    return { rawArg: match[1] };
  }

  /**
   * Check if text is a /new command
   */
  static isNewCommand(text: string): boolean {
    return /^\/?new(?:\s+[\s\S]*)?$/i.test(text.trim());
  }

  /**
   * Check if text is an onboarding command
   */
  static isOnboardingCommand(text: string): boolean {
    return /^\/?onboarding(?:\s+[\s\S]*)?$/i.test(text.trim());
  }

  /**
   * Check if text is a goal command.
   *
   * Matches the canonical `goal …` root, plus the literal aliases the user
   * asked for: `set goal auto` and `set goal <N>` (digits). `set goal <text>`
   * is intentionally NOT a general objective setter — only the `auto` and
   * numeric-cap forms are aliased so the command surface stays unfragmented.
   */
  static isGoalCommand(text: string): boolean {
    const trimmed = text.trim();
    if (/^\/?goal(?:\s+[\s\S]*)?$/i.test(trimmed)) return true;
    return /^\/?set\s+goal\s+(?:auto|max\b|\d+)\b[\s\S]*$/i.test(trimmed);
  }

  /**
   * Parse goal command variants.
   *
   * The `set goal auto` / `set goal <N>` aliases are normalized to their
   * canonical `goal auto` / `goal <N>` form up front so the rest of the
   * parser only deals with the `goal …` root.
   */
  static parseGoalCommand(text: string): GoalAction {
    // Normalize the `set goal auto` / `set goal <N>` aliases → `goal …`.
    const aliasNormalized = text.trim().replace(/^\/?set\s+goal\b/i, 'goal');
    const match = aliasNormalized.match(/^\/?goal(?:\s+([\s\S]*))?$/i);
    const rest = match?.[1]?.trim();
    if (!rest || /^(?:status|show)$/i.test(rest)) {
      return { action: 'status' };
    }

    if (/^pause$/i.test(rest)) return { action: 'pause' };
    const resumeMatch = rest.match(/^resume(?:\s+(\d+))?$/i);
    if (resumeMatch) {
      if (!resumeMatch[1]) return { action: 'resume' };
      return { action: 'resume', index: Number(resumeMatch[1]) };
    }
    if (/^(?:done|complete|completed)$/i.test(rest)) return { action: 'complete' };
    if (/^(?:clear|remove|delete)$/i.test(rest)) return { action: 'clear' };

    // Autogoal mode toggle: `goal auto` (toggle), `goal auto on`, `goal auto off`.
    const autoMatch = rest.match(/^auto(?:\s+(on|off|enable|disable|true|false))?$/i);
    if (autoMatch) {
      const word = autoMatch[1]?.toLowerCase();
      if (!word) return { action: 'auto' };
      const on = word === 'on' || word === 'enable' || word === 'true';
      return { action: 'auto', mode: on ? 'on' : 'off' };
    }

    // Max-continuation override: `goal max <N>` or the bare `goal <N>` /
    // `set goal <N>` form. A purely numeric argument is a cap override, never
    // an objective (an all-digit objective is meaningless). Explicit
    // `goal set <N>` still routes to the objective setter below.
    const maxMatch = rest.match(/^max(?:\s+(\S+))?$/i);
    if (maxMatch) {
      const n = Number(maxMatch[1]);
      if (!maxMatch[1] || !Number.isInteger(n)) return { action: 'invalid', reason: 'invalid_max' };
      return { action: 'max', max: n };
    }
    if (/^\d+$/.test(rest)) {
      return { action: 'max', max: Number(rest) };
    }

    const setMatch = rest.match(/^set(?:\s+([\s\S]+))?$/i);
    if (setMatch) {
      const objective = setMatch[1]?.trim();
      if (!objective) return { action: 'invalid', reason: 'missing_objective' };
      return { action: 'set', objective };
    }

    return { action: 'set', objective: rest };
  }

  /**
   * Parse /new command to extract optional prompt
   */
  static parseNewCommand(text: string): NewCommandResult {
    const match = text.trim().match(/^\/?new(?:\s+(.+))?$/is);
    if (!match) {
      return {};
    }
    // match[1] is the optional prompt (everything after /new)
    const prompt = match[1]?.trim();
    return { prompt: prompt || undefined };
  }

  /**
   * Parse /onboarding command to extract optional prompt
   */
  static parseOnboardingCommand(text: string): OnboardingCommandResult {
    const match = text.trim().match(/^\/?onboarding(?:\s+(.+))?$/is);
    if (!match) {
      return {};
    }

    const prompt = match[1]?.trim();
    return { prompt: prompt || undefined };
  }

  /**
   * Check if text is a sessions command (with optional 'public' flag)
   */
  static isSessionsCommand(text: string): boolean {
    return (
      /^\/?sessions?(?:\s+(?:public|theme(?:\s*=\s*\S+)?))?$/i.test(text.trim()) ||
      /^\/?theme(?:\s+(?:set\s+)?\S+|\s*=\s*\S+)?$/i.test(text.trim())
    );
  }

  /**
   * Check if text is a sessions theme command.
   * Matches: "sessions theme", "sessions theme=A", "theme", "theme set B", "theme=C"
   */
  static isSessionThemeCommand(text: string): boolean {
    const t = text.trim();
    return /^\/?sessions?\s+theme(\s*=\s*\S+)?$/i.test(t) || /^\/?theme(?:\s+(?:set\s+)?\S+|\s*=\s*\S+)?$/i.test(t);
  }

  /**
   * Parse session theme command.
   * Returns { theme: string } for set, { theme: null } for query, null if not a theme command.
   */
  static parseSessionThemeCommand(text: string): SessionThemeCommandResult {
    const t = text.trim();
    // "sessions theme=X" or "sessions theme X"
    const sessMatch = t.match(/^\/?sessions?\s+theme\s*[=\s]\s*(\S+)$/i);
    if (sessMatch) return { theme: sessMatch[1] };
    // "theme set X" or "theme=X" or "theme X"
    const themeMatch = t.match(/^\/?theme\s+(?:set\s+)?(\S+)$/i) || t.match(/^\/?theme\s*=\s*(\S+)$/i);
    if (themeMatch) return { theme: themeMatch[1] };
    // "sessions theme" or "theme" alone → query
    if (/^\/?sessions?\s+theme$/i.test(t) || /^\/?theme$/i.test(t)) return { theme: null };
    return null;
  }

  /**
   * Parse sessions command to determine if public
   */
  static parseSessionsCommand(text: string): SessionsCommandResult {
    const isPublic = /^\/?sessions?\s+public$/i.test(text.trim());
    return { isPublic };
  }

  /**
   * Check if text is an all_sessions command
   */
  static isAllSessionsCommand(text: string): boolean {
    return /^\/?all_sessions?$/i.test(text.trim());
  }

  /**
   * Parse terminate command, returns session key or null.
   *
   * `/z` refactor (#506): legacy `kill` / `end` / `_session` suffix aliases
   * are removed — only `terminate <key>` / `sessions terminate <key>` forms
   * are accepted (the `sessions terminate` whitelist entry is handled by the
   * naked-whitelist in z/whitelist.ts).
   */
  static parseTerminateCommand(text: string): string | null {
    const match = text.trim().match(/^\/?terminate\s+(.+)$/i);
    return match ? match[1].trim() : null;
  }

  /**
   * Check if text is a close command
   */
  static isCloseCommand(text: string): boolean {
    return /^\/?close$/i.test(text.trim());
  }

  /**
   * Check if text is a link command
   */
  static isLinkCommand(text: string): boolean {
    return /^\/?link\s+(?:issue|pr|doc)\s+\S+$/i.test(text.trim());
  }

  /**
   * Parse link command
   * Example: "link issue https://xxx.atlassian.net/browse/PROJ-123"
   */
  static parseLinkCommand(text: string): LinkCommandResult {
    const match = text.trim().match(/^\/?link\s+(issue|pr|doc)\s+(\S+)$/i);
    if (!match) return null;
    return {
      linkType: match[1].toLowerCase() as 'issue' | 'pr' | 'doc',
      url: match[2],
    };
  }

  /**
   * Check if text is an email command (set email / show email)
   */
  static isEmailCommand(text: string): boolean {
    return /^\/?(?:set|show)\s+email\b/i.test(text.trim());
  }

  /**
   * Parse email command
   */
  static parseEmailCommand(text: string): EmailAction {
    const trimmed = text.trim();

    if (/^\/?show\s+email\s*$/i.test(trimmed)) {
      return { action: 'status' };
    }

    const setMatch = trimmed.match(/^\/?set\s+email\s+(\S+)\s*$/i);
    if (setMatch) {
      // Strip Slack's mailto auto-link: <mailto:x@y|x@y> → x@y
      let email = setMatch[1];
      const mailtoMatch = email.match(/^<mailto:[^|]+\|([^>]+)>$/);
      if (mailtoMatch) {
        email = mailtoMatch[1];
      }
      return { action: 'set', email };
    }

    // "set email" with no argument → show status
    return { action: 'status' };
  }

  /**
   * Check if text is an autoskill command.
   * Matches: bare `autoskill`, `set autoskill`, `set autoskill <list>`.
   */
  static isAutoskillCommand(text: string): boolean {
    return /^\/?(?:set\s+)?autoskill\b/i.test(text.trim());
  }

  /**
   * Parse an autoskill command.
   *
   * - `autoskill`                       → status (render card)
   * - `set autoskill`                   → status (no list ⇒ show card)
   * - `set autoskill a, b c`            → set ['a','b','c'] (comma/space split)
   * - `set autoskill clear` / `none`    → set [] (clear all)
   * - `autoskill clear`                 → set [] (clear all)
   */
  static parseAutoskillCommand(text: string): AutoskillAction {
    const trimmed = text.trim();
    const match = trimmed.match(/^\/?(?:set\s+)?autoskill\b\s*(.*)$/i);
    const rest = (match?.[1] ?? '').trim();

    if (!rest) {
      return { action: 'status' };
    }
    if (/^(clear|none|off|reset)$/i.test(rest)) {
      return { action: 'set', skills: [] };
    }
    // Split on commas and/or whitespace; drop a leading `$` so `$using-ssot`
    // and `using-ssot` are equivalent. Keep only kebab-ish tokens.
    const skills = rest
      .split(/[\s,]+/)
      .map((s) => s.replace(/^\$/, '').trim())
      .filter((s) => s.length > 0);
    return { action: 'set', skills };
  }

  /**
   * Check if text is a rate command (rate / rate + / rate -)
   */
  static isRateCommand(text: string): boolean {
    return /^\/? *rate(?:\s+[+-])?\s*$/i.test(text.trim());
  }

  /**
   * Parse rate command
   */
  static parseRateCommand(text: string): RateAction {
    const trimmed = text.trim();
    if (/^\/? *rate\s+\+\s*$/i.test(trimmed)) return { action: 'up' };
    if (/^\/? *rate\s+-\s*$/i.test(trimmed)) return { action: 'down' };
    return { action: 'status' };
  }

  /**
   * Check if text is a marketplace command
   */
  static isMarketplaceCommand(text: string): boolean {
    return /^\/?marketplace(?:\s+(?:add|remove)\s+\S+(?:\s+--\S+\s+\S+)*)?$/i.test(text.trim());
  }

  /**
   * Parse marketplace command
   */
  static parseMarketplaceCommand(text: string): MarketplaceAction {
    const trimmed = text.trim();

    // Match: marketplace add owner/repo [--name x] [--ref y]
    const addMatch = trimmed.match(/^\/?marketplace\s+add\s+(\S+)(.*)?$/i);
    if (addMatch) {
      const repo = addMatch[1];
      const rest = addMatch[2] || '';
      const nameMatch = rest.match(/--name\s+(\S+)/i);
      const refMatch = rest.match(/--ref\s+(\S+)/i);
      const result: MarketplaceAction = { action: 'add', repo };
      const name = nameMatch?.[1];
      const ref = refMatch?.[1];
      if (name && ref) {
        return { action: 'add', repo, name, ref };
      }
      if (name) {
        return { action: 'add', repo, name };
      }
      if (ref) {
        return { action: 'add', repo, ref };
      }
      return result;
    }

    // Match: marketplace remove <name>
    const removeMatch = trimmed.match(/^\/?marketplace\s+remove\s+(\S+)$/i);
    if (removeMatch) {
      return { action: 'remove', name: removeMatch[1] };
    }

    return { action: 'list' };
  }

  /**
   * Check if text is a plugins command.
   *
   * `/z` refactor (#506): Korean alias `플러그인 업데이트` is removed — only
   * the English `plugins <verb>` / `plugin <verb>` forms are accepted.
   */
  static isPluginsCommand(text: string): boolean {
    return /^\/?plugins?(?:\s+(?:add|remove|rollback|backups)\s+\S+|\s+update)?$/i.test(text.trim());
  }

  /**
   * Parse plugins command.
   */
  static parsePluginsCommand(text: string): PluginsAction {
    const trimmed = text.trim();

    // Match: plugins update
    if (/^\/?plugins?\s+update$/i.test(trimmed)) {
      return { action: 'update' };
    }

    // Match: plugins add <pluginRef>
    const addMatch = trimmed.match(/^\/?plugins?\s+add\s+(\S+)$/i);
    if (addMatch) {
      return { action: 'add', pluginRef: addMatch[1] };
    }

    // Match: plugins remove <pluginRef>
    const removeMatch = trimmed.match(/^\/?plugins?\s+remove\s+(\S+)$/i);
    if (removeMatch) {
      return { action: 'remove', pluginRef: removeMatch[1] };
    }

    // Match: plugins rollback <pluginRef>
    const rollbackMatch = trimmed.match(/^\/?plugins?\s+rollback\s+(\S+)$/i);
    if (rollbackMatch) {
      return { action: 'rollback', pluginRef: rollbackMatch[1] };
    }

    // Match: plugins backups <pluginRef>
    const backupsMatch = trimmed.match(/^\/?plugins?\s+backups\s+(\S+)$/i);
    if (backupsMatch) {
      return { action: 'backups', pluginRef: backupsMatch[1] };
    }

    return { action: 'list' };
  }

  /**
   * Check if text is a session command (% prefix; $ prefix accepted during deprecation grace period).
   *
   * Primary prefix: `%` (e.g., `%`, `%model`, `%model opus`, `%verbosity compact`)
   * Legacy prefix: `$` — still accepted so existing users are not broken, but
   *   `SessionCommandHandler` emits a deprecation notice and asks users to switch to `%`.
   *
   * `$` is now reserved for forced skill invocation (`$plugin:skill`, `$skill`).
   * Session subcommands (model/verbosity/effort/thinking/thinking_summary) never collide with
   * local skill names, but we keep both prefixes recognized so the router can route `$model`
   * to the session handler (NOT the skill handler) during the grace period.
   */
  static isSessionCommand(text: string): boolean {
    return /^[%$](?:model|verbosity|effort|thinking_summary|thinking)?(?:\s+\S+)?$/i.test(text.trim());
  }

  /**
   * Detect whether a session command was issued with the deprecated `$` prefix.
   * Returns true only for text that is a session command AND starts with `$`.
   */
  static isDeprecatedSessionCommand(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed.startsWith('$')) return false;
    return CommandParser.isSessionCommand(trimmed);
  }

  /**
   * Parse a session command. Accepts both `%` (preferred) and `$` (deprecated) prefixes.
   * Examples: `%`, `%model`, `%model opus`, `%effort high`, `%thinking on`, `%thinking_summary off`.
   */
  static parseSessionCommand(text: string): SessionCommandAction {
    const trimmed = text.trim();

    const modelMatch = trimmed.match(/^[%$]model(?:\s+(\S+))?$/i);
    if (modelMatch) {
      return modelMatch[1]
        ? { type: 'model', action: 'set', model: modelMatch[1] }
        : { type: 'model', action: 'status' };
    }

    const verbosityMatch = trimmed.match(/^[%$]verbosity(?:\s+(\S+))?$/i);
    if (verbosityMatch) {
      return verbosityMatch[1]
        ? { type: 'verbosity', action: 'set', level: verbosityMatch[1] }
        : { type: 'verbosity', action: 'status' };
    }

    const effortMatch = trimmed.match(/^[%$]effort(?:\s+(\S+))?$/i);
    if (effortMatch) {
      return effortMatch[1]
        ? { type: 'effort', action: 'set', level: effortMatch[1] }
        : { type: 'effort', action: 'status' };
    }

    // %thinking_summary must be checked before %thinking (longer prefix first)
    const thinkingSummaryMatch = trimmed.match(/^[%$]thinking_summary(?:\s+(\S+))?$/i);
    if (thinkingSummaryMatch) {
      return thinkingSummaryMatch[1]
        ? { type: 'thinking_summary', action: 'set', value: thinkingSummaryMatch[1] }
        : { type: 'thinking_summary', action: 'status' };
    }

    const thinkingMatch = trimmed.match(/^[%$]thinking(?:\s+(\S+))?$/i);
    if (thinkingMatch) {
      return thinkingMatch[1]
        ? { type: 'thinking', action: 'set', value: thinkingMatch[1] }
        : { type: 'thinking', action: 'status' };
    }

    return { type: 'info' };
  }

  /**
   * Parse LEADING inline session directives off an instruction message.
   *
   * Two directives are recognized, in any order and combination:
   *   - `%model <value> {instruction}` — a session-scoped model change that must
   *     be applied BEFORE the remaining instruction is processed. The message is
   *     treated as TWO actions: the model change, then the instruction (which
   *     re-enters the normal pipeline — commands, `$skill`, autogoal, dispatch).
   *   - `%nogoal {instruction}` — suppress autogoal promotion for this message;
   *     the instruction is followed without becoming the session goal.
   *
   * Returns `null` when the text carries no inline directive. Notably:
   *   - Bare `%model <value>` (no remainder) is NOT inline — it keeps its
   *     existing full-match session-command routing (`isSessionCommand`).
   *   - Mid-text occurrences (`please run %model x`) are NOT directives; only
   *     leading prefixes count.
   *
   * Bare `%nogoal` (no remainder) IS returned (with `remainder: ''`) so the
   * caller can answer with a usage hint instead of dispatching the literal text.
   */
  static parseInlineSessionDirectives(text: string): InlineSessionDirectives | null {
    let rest = (text ?? '').trim();
    let model: string | undefined;
    let noGoal = false;
    let matched = false;

    for (;;) {
      const modelMatch = rest.match(/^%model\s+(\S+)\s+([\s\S]+)$/i);
      if (modelMatch) {
        model = modelMatch[1];
        rest = modelMatch[2].trim();
        matched = true;
        continue;
      }
      const noGoalMatch = rest.match(/^%nogoal(?:\s+([\s\S]*))?$/i);
      if (noGoalMatch) {
        noGoal = true;
        rest = (noGoalMatch[1] ?? '').trim();
        matched = true;
        continue;
      }
      break;
    }

    return matched ? { model, noGoal, remainder: rest } : null;
  }

  /**
   * Known command keywords (for `isPotentialCommand` hint detection).
   *
   * `/z` refactor (#506) — removed aliases (they fall through unhandled, #530):
   *  - `set_cct`, `nextcct` — underscore form
   *  - `servers` — use `mcp [list|reload]`
   *  - `credentials` — use `restore`
   *  - `commands`, `command`, `?` — use `help`
   *  - `kill`, `end` — use `terminate`
   *  - `플러그인` — use `plugins` / `plugin`
   */
  private static readonly COMMAND_KEYWORDS = new Set([
    // Admin commands
    'admin',
    'accept',
    'deny',
    'users',
    'config',
    // Token management
    'cct',
    // Auth backend (#llmux runtime switch)
    'auth',
    // Working directory
    'cwd',
    // MCP
    'mcp',
    // Dashboard (Slack SSO link — #704)
    'dashboard',
    // Permissions
    'bypass',
    // Sandbox
    'sandbox',
    // Memory
    'memory',
    // Persona & Model & Verbosity
    'persona',
    'model',
    'verbosity',
    'effort',
    // Sessions
    'sessions',
    'terminate',
    'new',
    'onboarding',
    'context',
    'renew',
    'compact',
    'autocompact',
    'goal',
    'close',
    'link',
    // Credentials
    'restore',
    // Help
    'help',
    // Token usage
    'usage',
    // Marketplace & Plugins
    'marketplace',
    'plugins',
    'plugin',
    // Future: save/load (oh-my-claude skills)
    'save',
    'load',
    // Email — multi-word keys (detected via two-word `show_email` / `set_email` join)
    'set_email',
    'show_email',
    // Admin: show prompt / show instructions (detected via two-word join)
    'show_prompt',
    'show_instructions',
    // Rating
    'rate',
    // Notification
    'notify',
    'webhook',
    // Display language (#772)
    'lang',
    'language',
    // Epic tasks on the dashboard (E4 ④a-2)
    'epictasks',
    // Report
    'report',
    // Skills
    'skills',
    'skill',
  ]);

  /**
   * Greedy free-form command roots: `goal <objective>` / `renew <text>` carry a
   * free-form argument that the handler treats as an instruction (and the word
   * itself is everyday English). When they appear with a multi-word/free-form
   * argument AND no session exists, GoalHandler/RenewHandler decline
   * (`handled:false`) so the message starts a fresh conversation. For that
   * fall-through to actually reach the work turn, `isPotentialCommand` must NOT
   * classify the argument-carrying form as a command — otherwise CommandRouter
   * emits the ❓ unrecognized-command hint and drops the user's text. See #1068.
   *
   * The plain-text branch already gets this for free (multi-word text is never
   * a "potential command"); this set extends the same rule to the slash form.
   * Bare `/goal` / `/renew` (no argument) stay potential and keep the hint.
   */
  private static readonly GREEDY_FREEFORM_ROOTS = new Set(['goal', 'renew']);

  /**
   * Check if text looks like a command but may not be recognized
   * Used to provide feedback for unrecognized commands
   */
  static isPotentialCommand(text: string): { isPotential: boolean; keyword?: string } {
    const trimmed = text.trim();
    if (!trimmed) return { isPotential: false };

    const normalized = trimmed.toLowerCase().replace(/\s+/g, ' ');
    const words = normalized.split(' ');
    const firstWord = words[0];

    // % prefix (primary) or $ prefix (legacy, deprecated): only known session command roots
    // (%/$, %model, %verbosity, %effort, %thinking, %thinking_summary).
    // Note: $plugin:skill / bare $skill are handled by SkillForceHandler (routed earlier).
    if (firstWord.startsWith('%') || firstWord.startsWith('$')) {
      if (/^[%$](?:model|verbosity|effort|thinking_summary|thinking)?(?:\s|$)/i.test(normalized)) {
        return { isPotential: true, keyword: firstWord };
      }
      return { isPotential: false };
    }

    // / prefix: only if the slash-root is a known keyword
    if (firstWord.startsWith('/')) {
      const slashRoot = firstWord.slice(1);
      if (CommandParser.COMMAND_KEYWORDS.has(slashRoot)) {
        // Greedy free-form roots (`/goal <objective>`, `/renew <text>`): a
        // multi-word/free-form argument is an instruction, not a command
        // invocation — don't flag it as a potential command. Same outcome the
        // plain-text branch below gives ALL multi-word text, but root-scoped
        // here since other slash roots must keep hinting. Bare `/goal` /
        // `/renew` still hint. See #1068.
        if (CommandParser.GREEDY_FREEFORM_ROOTS.has(slashRoot) && words.length > 1) {
          return { isPotential: false };
        }
        return { isPotential: true, keyword: slashRoot };
      }
      if (words.length >= 2) {
        const twoWord = `${slashRoot}_${words[1]}`;
        if (CommandParser.COMMAND_KEYWORDS.has(twoWord)) {
          return { isPotential: true, keyword: twoWord };
        }
      }
      return { isPotential: false };
    }

    // Plain text: ONLY exact single-word match (e.g., "help" alone, not "help me with X")
    if (words.length === 1 && CommandParser.COMMAND_KEYWORDS.has(firstWord)) {
      return { isPotential: true, keyword: firstWord };
    }

    // Exact fixed multi-word commands (e.g., "show prompt", "show instructions")
    if (words.length === 2) {
      const twoWord = `${words[0]}_${words[1]}`;
      if (CommandParser.COMMAND_KEYWORDS.has(twoWord)) {
        return { isPotential: true, keyword: twoWord };
      }
    }

    return { isPotential: false };
  }

  /**
   * Generate help message
   */
  static getHelpMessage(): string {
    const commands = [
      '*📚 Available Commands*',
      '',
      '*Working Directory:*',
      '• `cwd` or `/cwd` - Show current working directory',
      '  _각 사용자는 고정된 디렉토리(`BASE_DIR/{userId}/`)를 사용합니다._',
      '',
      '*Sessions:*',
      '• `sessions` or `/sessions` - Show your active sessions (ephemeral)',
      '• `sessions public` - Show your sessions to everyone in channel',
      '• `all_sessions` or `/all_sessions` - Show all active sessions',
      '• `terminate <session-key>` - Terminate a specific session',
      "• `close` or `/close` - Close current thread's session",
      '• `new` or `/new` - Reset session context (start fresh conversation in same thread)',
      '• `new <prompt>` or `/new <prompt>` - Reset and start with new prompt',
      '• `onboarding` or `/onboarding` - Run onboarding workflow anytime',
      '• `context` or `/context` - Show current session token usage and cost',
      '• `renew` or `/renew` - Save context, reset session, and reload (for long sessions)',
      '• `compact` or `/compact` - Force context compaction (for testing compression)',
      '• `autocompact` - Show the current session token threshold',
      '• `autocompact <tokens>` - Set a session threshold (100k–1M; e.g. 800k)',
      '• `autocompact reset` - Return to the model/default threshold',
      '• `goal` or `/goal` - Set or view the active session goal',
      '• `goal <objective>` - Set/replace the active goal and continue working',
      '• `goal pause` - Set the current goal aside; the next queued goal starts (or the goal work ends)',
      '• `goal resume [n]` - Resume a paused goal: now if no goal runs, otherwise right after the current one',
      '• `goal done|clear` - Complete the current goal / drop every goal',
      '',
      '*Cron:*',
      '• `cron` or `schedule` (크론/스케줄) - List cron jobs (admins see all users with owner)',
      "• `cron model <name> <default|fast|model>` - Change job model (default = creator's current model)",
      '• `cron target <name> <channel|dm|thread>` - Change where results are delivered',
      "• `cron delete <name>` - Delete a job (admins: append `<@owner>` to address another user's job)",
      '',
      '*Links:*',
      '• `link issue <url>` - Attach issue link to current session',
      '• `link pr <url>` - Attach PR link to current session',
      '• `link doc <url>` - Attach doc link to current session',
      '',
      '*Display language:*',
      '• `lang` - Show your display language (dashboard, thread, answers)',
      '• `lang ko|en` - Switch it (Korean by default)',
      '',
      '*Epic Tasks:*',
      '• `epictasks on|off` - Allow making epic tasks on the dashboard (per user, off by default)',
      '',
      '*MCP Servers:*',
      '• `mcp` or `/mcp` - Show MCP server status',
      '• `mcp reload` or `/mcp reload` - Reload MCP configuration',
      '',
      '*Permissions:*',
      '• `bypass` or `/bypass` - Show permission bypass status',
      '• `bypass on` or `/bypass on` - Enable permission bypass',
      '• `bypass off` or `/bypass off` - Disable permission bypass',
      '',
      '*Sandbox:*',
      '• `sandbox` or `/sandbox` - Show sandbox status',
      '• `sandbox on` or `/sandbox on` - Enable sandbox (admin only)',
      '• `sandbox off` or `/sandbox off` - Disable sandbox (admin only)',
      '• `sandbox network` - Show sandbox network allowlist status',
      '• `sandbox network on` - Enable network allowlist (default; takes effect next turn)',
      '• `sandbox network off` - Disable network allowlist — full outbound access (takes effect next turn)',
      '',
      '*Email:*',
      '• `show email` - Show your configured email',
      '• `set email <email>` - Set your email (used for Co-Authored-By in commits)',
      '',
      '*Rating:*',
      '• `rate` - Show current model rating',
      '• `rate +` - Increase rating by 1 (max 10)',
      '• `rate -` - Decrease rating by 1 (min 0)',
      '',
      '*Persona:*',
      '• `persona` or `/persona` - Show current persona',
      '• `persona list` or `/persona list` - List available personas',
      '• `persona set <name>` or `/persona set <name>` - Set persona',
      '',
      '*Model & Verbosity:*',
      '• `model` - Show/set default model (persists across sessions)',
      '• `model <name>` - Set default model (e.g., `model opus`)',
      '• `model list` - List available models',
      '• `verbosity` - Show current log verbosity',
      '• `verbosity <level>` - Set log verbosity (minimal/compact/detail/verbose)',
      '• `effort` - Show current default effort level',
      `• \`effort <level>\` - Set default effort (${EFFORT_LEVELS.join('/')}). Persists for all future sessions.`,
      '',
      '*Session Settings (`%` prefix):*',
      '_Note: `$` prefix is deprecated for session commands — use `%` instead._',
      '_`$` is now reserved for forced skill invocation (`$z`, `$stv:new-task`, etc.)._',
      '• `%` - Show current session info (model, effort, verbosity, context, etc.)',
      '• `%model` - Show session model',
      '• `%model <name>` - Change model for this session only',
      '• `%model <name> <지시>` - Change session model, then run the instruction (model applies before autogoal)',
      '• `%nogoal <지시>` - Run the instruction WITHOUT autogoal promotion',
      '• `%effort` - Show session effort level',
      `• \`%effort <level>\` - Change effort for this session only (${EFFORT_LEVELS.join('/')})`,
      '• `%verbosity` - Show session verbosity',
      '• `%verbosity <level>` - Change verbosity for this session only',
      '• `%thinking` - Show extended thinking (adaptive reasoning) status',
      '• `%thinking on|off` - Toggle extended thinking for this session',
      '• `%thinking_summary` - Show thinking summary display status',
      '• `%thinking_summary on|off` - Toggle thinking output display for this session',
      '',
      '*Marketplace:*',
      '• `marketplace` or `/marketplace` - Show registered marketplaces',
      '• `marketplace add owner/repo` - Add a marketplace from GitHub repo',
      '• `marketplace add owner/repo --name custom` - Add with custom name',
      '• `marketplace add owner/repo --ref branch` - Add with specific git ref',
      '• `marketplace remove name` - Remove a marketplace by name',
      '',
      '*Plugins:*',
      '• `plugins` or `/plugins` - Show installed plugins',
      '• `plugins add pluginName@marketplaceName` - Install a plugin',
      '• `plugins remove pluginName@marketplaceName` - Remove a plugin',
      '• `plugins update` - Force re-download all plugins (Admin only)',
      '',
      '*Prompt & Instructions (Admin):*',
      '• `show prompt` - Show the system prompt used in this session',
      '• `show instructions` - Show user instructions stored in this session',
      '',
      '*Auth Backend:*',
      '• `auth` - Show auth backend card: current mode (llmux/cct), llmux pool usage, settings',
      '• `auth llmux` / `auth cct` - Switch auth backend at runtime (Admin only; llmux is default, cct is legacy)',
      '• `auth switch <name>` - Manually switch the llmux account (Admin only)',
      '',
      '*Token Management (Admin):*',
      '• `cct` - Show OAuth token pool status (Block Kit card)',
      '• `cct set <name>` - Switch active token (e.g., `cct set cct2`)',
      '• `cct next` - Rotate to next available token',
      '• `cct usage [<name>]` - Show usage snapshot (7d/7d-sonnet) for a slot; defaults to active',
      '• `cct auto` - Run auto-rotation evaluation now (ignores `AUTO_ROTATE_ENABLED`; rotates if a better slot wins)',
      '• `cct auto dry` - Same evaluation, but only reports what *would* happen (no rotation)',
      '• _Note: token add/remove via text is disabled — use the *Add* / *Remove* buttons on the `/z cct` card._',
      '',
      '*Credentials:*',
      '• `restore` or `/restore` - Restore Claude credentials from backup',
      '',
      '*Token Usage:*',
      "• `usage` or `/usage` - Show today's token usage and rankings",
      "• `usage week` - Show this week's token usage",
      "• `usage month` - Show this month's token usage",
      "• `usage @user` - Show specific user's token usage",
      '• `usage card` or `/usage card` - Post your personal 30-day usage card (PNG) to the channel',
      '',
      '*Admin:*',
      '• `admin` - Show all admin-only commands (admin only)',
      '• `admin setup` - Idempotently re-run startup setup (channel-repo scan, MCP config reload, admin cache)',
      '',
      '*Help:*',
      '• `help` or `/help` - Show this help message',
    ];
    return commands.join('\n');
  }
}
