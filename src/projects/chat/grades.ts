/**
 * Whose it is to answer what a task asks. Two grades: what cannot be undone, or nobody could tell, is its person's; all
 * else the project answers by itself. What the words of that person mean is not asked here (`reader.ts`).
 */

/** What an answer to a question may let happen. Rather one too many than one too few. */
const CANNOT_BE_UNDONE =
  /머지|병합|푸시|커밋|올[려리릴]|배포|릴리[즈스]|출시|게시|발행|운영|삭제|제거|없애|없앨|비울|비우|비워|지울|지우|지워|폐기|초기화|덮어|강제|재시작|되돌릴 수 없|롤백|결제|송금|환불|발송|보낼|보내|초대|권한|비밀 ?(번호|값)|자격 ?증명|merg|commit|\bmain\b|push|deploy|releas|publish|\bship|\bprod\b|production|restart|delet|remov|\bdrop|truncat|destroy|wipe|reset|overwrit|force|roll ?back|irrevers|cannot be undone|can['’]t be undone|\bpay|refund|purchas|\bsend\b|e-?mail|permission|credential|secret|password/i;

/** What says by itself that there is no way back, whatever else is said. */
const FOR_GOOD =
  /되돌릴 수 없|복구할 수 없|영구|완전히 (삭제|사라)|for good|permanent|irrevers|irrecover|cannot be (undone|recovered)|can['’]t be (undone|recovered)/i;
/** A command that takes something away, also where nobody has marked it: a file that was never committed is gone. */
const TAKES_AWAY =
  /(^|[\s;&|(`'"])(rm|rmdir|unlink|shred|truncate|dd|mkfs\S*)\s|\s-delete\b|\bgit\s+(-\S+\s+\S+\s+)*((clean|reset\s+--hard|restore|stash\s+(drop|clear)|branch\s+-D|push)\b|checkout\s+(\S+\s+)?(--|\.)(?=[\s"']|$))|\b(drop|truncate)\s+(table|database|schema|index)\b|\bdelete\s+from\b|\b(unlink|rmtree|rmSync|removeSync|unlinkSync)\s*\(/i;

/**
 * `reversible`: what the task says itself; where it says that there is no way back, there is none. `weighs`: what hangs on
 * the answer, in the task's words. Where the two say different things it is not for the project to choose.
 */
export const cannotBeUndone = (
  question: string,
  { reversible, weighs = '' }: { reversible?: boolean; weighs?: string } = {},
): boolean =>
  reversible === false ||
  CANNOT_BE_UNDONE.test(question) ||
  (reversible === true ? FOR_GOOD : CANNOT_BE_UNDONE).test(weighs);

export interface PermissionCall {
  /** What would run, whole. */
  input: string;
  /** There is more of it than `input` has. */
  truncated?: true;
  /** The number of what cannot be undone in it (somalib/permission/irreversible). */
  irreversible?: string;
  /** What the bot's own look at the call says; none: it could not tell. */
  advice?: 'approve' | 'deny';
}

/** Only one that was read whole, can be undone, and that the bot's own look at it finds right. */
export const isOrdinaryCall = ({ input, truncated, irreversible, advice }: PermissionCall): boolean =>
  !truncated &&
  !irreversible &&
  advice === 'approve' &&
  // It comes as JSON: a new line in it is two letters, and the command after that begins with none of them.
  !TAKES_AWAY.test(input.replace(/\\[nrt]/g, '\n'));
