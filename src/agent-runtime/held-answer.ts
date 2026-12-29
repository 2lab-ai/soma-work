/**
 * The host-made frame that says an answer of a turn that stays open (.prd/49 D18).
 *
 * `ClaudeHandler` holds a turn's `result` while its background work runs (#257). The turn's end waits; what it answered
 * does not: the handler puts this frame where the held `result` stood, and the Claude-Code mapper turns it into the
 * neutral `answer` event. Producer and consumer sit in different layers, so the subtype lives here (as
 * `steer-settlement.ts`).
 *
 * Neutral zone: no SDK import.
 */
export const HELD_ANSWER_SUBTYPE = 'held_answer';

/** On the turn's own `result`: the text it carries was said in such a frame already. */
export const ANSWER_SAID_FIELD = 'answer_said';
