/**
 * Non-admin DM input gate for the `/z` surface (Issue #553).
 *
 * Bare `[cmd] [args]` forms are routed by CommandRouter for everyone (#531);
 * this module only decides which inputs a NON-ADMIN may send in a DM.
 */

import { stripZPrefix } from './strip-z-prefix';

/**
 * `/z` topics that are considered "safe" for non-admin DM use.
 *
 * Derived from the registered topic set in `src/slack/z/topics/index.ts`.
 * Intentionally excludes:
 *  - session-creating topics that spawn a new AI session with the text as a
 *    prompt: `new`, `renew`, `compact`. These are the DM silent-drop vector
 *    Issue #553 targeted — non-admins must not be able to open prompt
 *    sessions via the `/z` surface.
 *  - topics that don't exist as first-class `/z` verbs: `thinking`,
 *    `thinking_summary`.
 *
 * Note: topics in the list (persona, model, verbosity, effort, theme, cwd,
 * email, memory, notify, sandbox, auth, bypass) configure user/session
 * settings and do NOT execute prompts (`cct` is retired: it only answers that
 * llmux manages the accounts). `persona`/`model`/etc. are explicit
 * settings topics surfaced to end users through the docs — keeping them
 * accessible from DM for non-admins is intentional and matches the SSOT:
 * "어드민이 아니면 프롬프트는 안받고 그냥 일반 커맨드만 받음 — 설정 처리나
 * 세션리스트 확인 등".
 *
 * Matched against the text AFTER `stripZPrefix()` has removed the `/z`
 * marker. The trailing `(?:\s+.*)?` allows subcommands/args (e.g.
 * `/z sessions public`, `/z theme set dark`, `/z model haiku`).
 */
/** `lang`, `lang ko|en`, `lang set en`, `language …` — the LangHandler grammar (src/slack/commands/lang-handler.ts). */
const LANG_COMMAND = /^\/?(?:lang|language)(?:\s+(?:set\s+)?\S+)?$/;

const SAFE_Z_TOPICS =
  /^(?:help|sessions?|theme|persona|model|verbosity|effort|cwd|email|memory|notify|sandbox|cct|auth|bypass)(?:\s+.*)?$/;

/** CommandParser.isDashboardCommand's grammar: the sign-in link, for its sender only. The only way into a new install's dashboard. */
const DASHBOARD_COMMAND = /^\/?dashboard$/;

/**
 * Non-admin DM policy gate (Issue #553).
 *
 * Returns `true` when `text` is allowed for a non-admin user in a DM.
 * Allowed surface: safe `/z` topics, naked `sessions`/`theme`/`help`/`dashboard`, and
 * the `%…` / `$…` session-config prefix. Plain prose and session-creating
 * commands (`new`, `renew`, prompts) are NOT allowed — the caller must
 * reject those with an ephemeral notice.
 *
 * Admin users bypass this gate entirely at the call site.
 */
export function isDmAllowedForNonAdmin(text: string): boolean {
  const raw = (text ?? '').trim();
  if (!raw) return false;

  // `/z …` surface — strip prefix then match against the safe topic list.
  const zStripped = stripZPrefix(raw);
  if (zStripped !== null) {
    const t = zStripped.trim().toLowerCase();
    if (!t) return true; // bare `/z` → help card
    // Display language (#772): exactly the LangHandler grammar, nothing after the language.
    if (/^(?:lang|language)\b/.test(t)) return LANG_COMMAND.test(t);
    return SAFE_Z_TOPICS.test(t) || DASHBOARD_COMMAND.test(t);
  }

  // Naked surface — help / dashboard / sessions / theme / key / %…$… only.
  const lower = raw.toLowerCase();
  if (/^help$/.test(lower)) return true;
  if (DASHBOARD_COMMAND.test(lower)) return true;
  // Personal llmux client key — DM is the PRIMARY surface for this command
  // (the response carries a secret, delivered by DM). Grammar mirrors
  // CommandParser.isAuthCommand's `key` arm exactly: bare word, optional
  // leading slash, `auth key` (with the legacy `set` prefix), each optionally
  // followed by `rotate` (replace the caller's own key). Anything wider would
  // let prose through; anything narrower rejects forms the router runs.
  if (/^\/?key(?:\s+rotate)?$/.test(lower)) return true;
  if (/^\/?(?:set\s+)?auth\s+key(?:\s+rotate)?$/.test(lower)) return true;
  if (/^sessions?$/.test(lower)) return true;
  if (/^sessions?\s+public$/.test(lower)) return true;
  if (/^sessions?\s+terminate\s+\S+$/.test(lower)) return true;
  if (/^sessions?\s+theme(?:\s+(?:set\s+)?\S+|\s*=\s*\S+)?$/.test(lower)) return true;
  if (/^theme(?:\s+(?:set\s+)?\S+|\s*=\s*\S+)?$/.test(lower)) return true;
  // Display language (#772) — grammar mirrors LangHandler exactly; a setting, never a prompt.
  if (LANG_COMMAND.test(lower)) return true;
  // `%` is primary, `$` is deprecated (SessionCommandHandler still accepts both).
  if (/^[%$](?:model|verbosity|effort|thinking_summary|thinking)?(?:\s+\S+)?$/.test(lower)) return true;
  // autocompact [tokens|reset] — session-scoped threshold config, not a
  // prompt. Grammar mirrors CommandParser.isAutoCompactCommand exactly
  // (bare status / set tokens / reset); with no active session the handler
  // replies "No active session" instead of opening one, so it's as safe as
  // theme/model for a non-admin DM.
  if (/^\/?autocompact(?:\s+\S+)?$/.test(lower)) return true;

  return false;
}
