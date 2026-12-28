/**
 * The answer a running turn is giving (.prd/49 §4): what it said so far, in order — its own words and the messages it
 * sent to its thread — and what is left of the turn's final text once it ends. State and rules only; the recorder keeps
 * the turn, the file and the audience.
 */

export interface SaidPart {
  text: string;
  /** `answer`: the turn's own text. `thread`: a message it sent to its thread itself (`send_thread_message`). */
  via: 'answer' | 'thread';
}

export interface LiveAnswer {
  /** The conversation turn that grows; undefined while nothing was said since the turn (or a person's message) began. */
  turnId?: string;
  /** What that turn shows. */
  parts: SaidPart[];
  /** Every text of the running turn as the model gave it, shown or not, closed answers included. */
  said: string[];
  /** Something of this running turn was shown. */
  shown: boolean;
}

export const newLiveAnswer = (): LiveAnswer => ({ parts: [], said: [], shown: false });

/** The parts as one Markdown text: each is a paragraph of its own. */
export const answerText = (parts: readonly SaidPart[]): string => parts.map((p) => p.text).join('\n\n');

/**
 * What the turn's final text (`said` joined by newlines, plus a result the stream never carried) holds beyond what was
 * said on the way: '' when nothing. Undefined when the two do not match — then the final text stands as a whole.
 */
export function unsaidOf(live: LiveAnswer, finalText: string): string | undefined {
  if (live.said.length === 0) return finalText;
  const said = live.said.join('\n');
  if (finalText === said) return '';
  return finalText.startsWith(`${said}\n`) ? finalText.slice(said.length + 1) : undefined;
}

/** The parts of the settled answer: what was shown, then what was not said yet. */
export function settledParts(live: LiveAnswer, finalText: string): SaidPart[] {
  const rest = unsaidOf(live, finalText);
  if (rest === '') return live.parts;
  if (rest !== undefined) return rest.trim() ? [...live.parts, { text: rest, via: 'answer' }] : live.parts;
  return [...live.parts.filter((p) => p.via === 'thread'), { text: finalText, via: 'answer' }];
}
