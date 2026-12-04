/**
 * The only `terminal_reason` compatible with "this turn ended normally".
 *
 * `queued_turn_count: 0` means the backlog is empty OR the session is ending
 * and discarded it (sdk.d.ts:4793/4847). The two are indistinguishable from the
 * count alone, so consumption is claimed only on an otherwise-clean result: any
 * other reason (and any error subtype) discards instead, costing a re-run
 * rather than a lost user message.
 */
export const HEALTHY_TERMINAL_REASON = 'completed';

/**
 * Did this turn end well enough for "no backlog" to mean "the backlog ran"?
 * The same answer says a model turn carried the session's transcript to a
 * healthy end (06 §6.12): the steer settlement and the stream's `result`
 * event read it from one place.
 *
 * Duck-typed on the raw frame: `terminal_reason` is declared on the success
 * result (sdk.d.ts:4850) but absent on older producers, and the settlement must
 * read whatever actually arrived rather than trust a declared shape.
 */
export function isHealthyTurnResult(raw: Record<string, unknown>): boolean {
  if (raw.subtype !== 'success' || raw.is_error === true) return false;
  const terminalReason = raw.terminal_reason;
  return terminalReason === undefined || terminalReason === HEALTHY_TERMINAL_REASON;
}
