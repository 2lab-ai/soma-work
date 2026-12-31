/**
 * Which requests of a task its person answers, and when words they wrote before are that answer already.
 *
 * Two grades. `person`: the answer does or allows something that cannot be taken back, or nobody could tell. It is
 * shown to its person, unless words of their own say it already. All others the project may answer by itself.
 *
 * That someone has said it already is never taken from the model: it names the post and copies the words, and the host
 * looks whether that person wrote them, about this task, and whether they name the deed. The check is by words and errs
 * to one side: what it does not understand is shown to the person, who has it answered with one press.
 */

import { partOf } from './words';

/** What an answer lets happen. */
export type Deed =
  | 'merge'
  | 'deploy'
  | 'publish'
  | 'delete'
  | 'overwrite'
  | 'pay'
  | 'send'
  | 'access'
  // What is done with a task itself (`acts.ts`), never what a task asks.
  | 'stop'
  | 'close'
  | 'rewind'
  | 'start-over'
  | 'start'
  | 'go-on'
  | 'cancel'
  | 'take-in'
  | 'take-out'
  | 'let-in'
  | 'hand-done'
  /** Something else that cannot be undone, or that cannot be told. No words name it. */
  | 'other';

interface DeedWords {
  /** In what a task asks. Rather one too many than one too few. None: no task asks for it in words. */
  asked?: RegExp;
  /** In what a person wrote: that they want it. */
  wanted: RegExp;
}

const WORDS: Record<Exclude<Deed, 'other'>, DeedWords> = {
  merge: { asked: /머지|병합|\bmerg/i, wanted: /머지|병합|\bmerg/i },
  deploy: {
    asked: /배포|운영 ?(환경|서버|반영)|재시작|\bdeploy|\bship\b|\bprod(uction)?\b|\brestart/i,
    wanted: /배포|\bdeploy|\bship\b/i,
  },
  publish: {
    asked: /릴리[즈스]|출시|게시|발행|공개|\breleas|\bpublish/i,
    wanted: /릴리[즈스]|출시|게시|발행|공개|\breleas|\bpublish/i,
  },
  delete: {
    asked: /삭제|지울|지우|지워|제거|폐기|초기화|\bdelet|\bremov|\bdrop\b|\bdestroy|\bwipe|\breset|\brm\b/i,
    wanted: /삭제|지워|지우|제거|폐기|초기화|\bdelet|\bremov|\bdrop\b|\bwipe|\breset/i,
  },
  overwrite: {
    asked: /덮어|강제|롤백|\bforce|\boverwrit|\broll ?back|\bmain에|\b(to|on|into) main\b/i,
    wanted: /덮어|강제|롤백|\bforce|\boverwrit|\broll ?back/i,
  },
  pay: {
    asked: /결제|송금|환불|구매|\bpay|\brefund|\bpurchas/i,
    wanted: /결제|송금|환불|구매|\bpay|\brefund|\bpurchas/i,
  },
  send: {
    asked: /발송|(메일|메시지|문자|초대).{0,12}(보내|보낼)|\be-?mail|\bsend\b/i,
    wanted: /발송|(메일|메시지|문자|초대).{0,12}보내|\be-?mail|\bsend\b/i,
  },
  access: {
    asked: /권한|비밀번호|비밀 ?값|자격 ?증명|\bcredential|\bsecret|\bpassword|\bpermission|\baccess\b/i,
    wanted: /권한|비밀번호|비밀 ?값|자격 ?증명|\bcredential|\bsecret|\bpassword|\bpermission|\baccess\b/i,
  },
  stop: { wanted: /멈[춰추]|중단|중지|정지|종료|그만|죽여|\b(stop|halt|kill|abort|terminate|interrupt)/i },
  close: {
    wanted: /닫아|닫고|닫자|닫기|끝내|종료|정리|치워|휴지통|버려|\b(close|end|terminate|trash|kill|clean up)\b/i,
  },
  rewind: { wanted: /롤백|되돌[려리]|되감|이전으로|전으로|\broll ?back|\brewind|\bundo|\bgo back/i },
  'start-over': { wanted: /초기화|새로 시작|처음부터|리셋|비워|비우|\b(renew|reset|start over|clean slate|clear)\b/i },
  start: { wanted: /시작|진행|승인|착수|\b(start|go ahead|approve|proceed)/i },
  'go-on': { wanted: /계속|이어|진행|승인|\b(continue|go on|keep going|proceed|approve)/i },
  cancel: { wanted: /취소|빼|지워|삭제|없애|\b(cancel|drop|remove|delete)/i },
  'take-in': {
    wanted:
      /추가|넣어|넣고|넣자|모아|모으|가져와|붙여|합쳐|편입|관리해|\b(add|include|collect|gather|bring|take in|adopt|manage|track)\b/i,
  },
  'take-out': { wanted: /빼|떼|제거|제외|분리|꺼내|내보내|\b(remove|detach|exclude|take out|drop|unlink)\b/i },
  'let-in': { wanted: /허락|허용|승인|수락|들여|\b(allow|approve|accept|let)\b/i },
  'hand-done': {
    wanted:
      /했어|했다|했음|했습니다|했는데|완료|끝냈|됐어|안 ?돼|안 ?됨|실패|\b(done|did|finished|failed)\b|n(’|')t work/i,
  },
};

const DEEDS = Object.keys(WORDS) as Exclude<Deed, 'other'>[];
/** The answer cannot be taken back, in the task's own words. */
const NO_WAY_BACK = /되돌릴 수 없|\birrevers|cannot be undone|can(’|')?t be undone/i;

/** What an answer to this question may let happen; none: an ordinary one. `reversible`: as the task says itself. */
export function deedsOfQuestion(text: string, reversible?: boolean): Deed[] {
  const named = DEEDS.filter((deed) => WORDS[deed].asked?.test(text));
  return !named.length && (reversible === false || NO_WAY_BACK.test(text)) ? ['other'] : named;
}

/** By the number of `irreversibleAction` (somalib/permission/irreversible). */
const DEED_OF_CALL: Record<string, Deed> = {
  'pr-merge': 'merge',
  'git-push-deploy': 'deploy',
  'deploy-script': 'deploy',
  'prod-deploy': 'deploy',
  'workflow-run': 'deploy',
  'k8s-change': 'deploy',
  'helm-change': 'deploy',
  'infra-apply': 'deploy',
  'git-push-tag': 'publish',
  'release-publish': 'publish',
  'package-publish': 'publish',
  'image-push': 'publish',
  'git-force-push': 'overwrite',
  'git-reset-hard': 'overwrite',
  'git-push-delete': 'delete',
  'git-clean': 'delete',
  'git-branch-force-delete': 'delete',
  'release-delete': 'delete',
  'repo-delete': 'delete',
  'deploy-delete': 'delete',
  'docker-data-delete': 'delete',
  'find-delete': 'delete',
  'rm-recursive': 'delete',
  'k8s-delete': 'delete',
  'infra-destroy': 'delete',
  'db-delete': 'delete',
  'redis-flush': 'delete',
};

export interface PermissionCall {
  /** What would run, whole. */
  input: string;
  /** There is more of it than `input` has. */
  truncated?: true;
  /** The number of what cannot be undone in it. */
  irreversible?: string;
  /** What the bot's own look at the call says; none: it could not tell. */
  advice?: 'approve' | 'deny';
}

/** `never`: no words answer it, only a press of its person: nobody here has read the whole of it. */
export function gradeOfCall(call: PermissionCall): { deeds: Deed[]; never?: true } {
  if (call.truncated) return { deeds: ['other'], never: true };
  if (call.irreversible) return { deeds: [DEED_OF_CALL[call.irreversible] ?? 'other'] };
  return { deeds: call.advice === 'approve' ? [] : ['other'] };
}

/** The parts of it that say one thing each: "not this, but that" is two. */
const clauses = (text: string): string[] =>
  text
    .split(/\n|(?<=[.!?。…])\s+|[,;，、]|->|→|(?<=말고)\s|(?<=않고)\s/)
    .map((each) => each.trim())
    .filter(Boolean);

/** "Do not ask" is no "do not". */
const UNASKED =
  /(묻지|물어보지|확인받지)\s?(말고|마(라|세요)?|않고)|허락(은|을)?\s?(없이|받지 ?않고)|without asking|(don(’|')?t|do not|no need to) ask( me)?( again)?/gi;
const NO =
  /하지\s?(마|말|않)|[가-힣]지\s?(마|말|않)|말고|말아|(^|\s)안\s|안\s?(돼|된다|되|할|해|함)|못|금지|보류|멈|중단|취소|나중|아직|전에|물어|묻고|허락|확인받|\b(not|never|no|stop|hold|wait|ask|without|before|cancel)\b|n(’|')t\b/i;
const refuses = (clause: string): boolean => NO.test(clause.replace(UNASKED, ' '));
/** The same, said of this deed: that something is to be stopped is no "no" to stopping it. */
const refusesDeed = (clause: string, deed: Exclude<Deed, 'other'>): boolean =>
  refuses(clause.replace(new RegExp(WORDS[deed].wanted.source, 'gi'), '가'));
/** It asks about it, or tells of it: "배포했어", "배포는 잘 됐네". That they told someone to is an order: "배포하라고 했잖아". */
const TELLS = /[?？]\s*$|(할까|될까|까요|나요|[했됐](어|네|다|음|군|습니다)|되었|완료됐|\b(was|were|did|has been)\b)/i;
const TOLD_TO = /라고\s?(했|한|말|시켰|몇)|\b(I|we) (said|told)\b/i;
const orders = (clause: string, deed: Exclude<Deed, 'other'>): boolean =>
  WORDS[deed].wanted.test(clause) &&
  !refusesDeed(clause, deed) &&
  // Of what they did with their own hands they can only tell.
  (deed === 'hand-done' || TOLD_TO.test(clause) || !TELLS.test(clause));

/** What is deployed has to be merged first: who wants the one has said the other. */
const COVERS: Partial<Record<Deed, Deed[]>> = { deploy: ['merge'] };

/** Whether these words want every one of the deeds, and refuse none. */
export function wants(words: string, deeds: readonly Deed[]): boolean {
  const all = clauses(words);
  const wanted = DEEDS.filter((deed) => all.some((clause) => orders(clause, deed)));
  const covered = new Set<Deed>(wanted.flatMap((deed) => [deed, ...(COVERS[deed] ?? [])]));
  return deeds.length > 0 && deeds.every((deed) => covered.has(deed)) && !takesBack(words, deeds);
}

/** Said of nothing in particular, it is said of this too. */
const STOP = /^(다\s?|일단\s?|잠깐\s?)*(멈춰|멈추|중단|그만|취소|하지\s?마|stop\b|hold\b|wait\b|cancel\b)/i;

/** Whether these words, written later, say no to one of them. */
export const takesBack = (words: string, deeds: readonly Deed[]): boolean =>
  clauses(words).some(
    (clause) =>
      (STOP.test(clause) && !deeds.some((deed) => deed !== 'other' && WORDS[deed].wanted.test(clause))) ||
      deeds.some((deed) => deed !== 'other' && WORDS[deed].wanted.test(clause) && refusesDeed(clause, deed)),
  );

/** It is said of all there is, not of one piece of work. */
export const saysAll = (words: string): boolean =>
  /(^|\s)(다|전부|모두|모든|전체|앞으로|항상|언제나|매번)(\s|$)|\b(all|every|everything|always|from now on)\b/i.test(
    words,
  );

const YES =
  /^(응|네|넵|예|ㅇㅇ|ㅇㅋ|그래|좋아|좋습니다|오케이|승인|허락|진행|계속|그렇게|부탁|해\s?(줘|주세요)?|ok(ay)?|yes|yep|sure|approved?|go( ahead| on)?|do it|please do|proceed)(?![A-Za-z])/i;
/** A short yes to what was just asked. */
export const saysYes = (words: string): boolean => {
  const all = words.trim();
  return all.length <= 60 && YES.test(all) && !clauses(all).some((each) => refuses(each) || /[?？]\s*$/.test(each));
};

/** Words of a person, and what is known of them. */
export interface Said {
  words: string;
  /** Written in the message that is answered now, after the task had asked, and nothing else waits for them. */
  toThis: boolean;
  /** What the same person wrote after it, the oldest first. */
  since: readonly string[];
}

/** The part of the post that allows the deeds, or why it does not. */
export function leaveIn(post: Said, copied: string, deeds: readonly Deed[]): { text: string } | { why: string } {
  const part = partOf(post.words, copied);
  if (!part) return { why: 'These are not the words of that post. Copy them exactly.' };
  if (part === 'cut') return { why: 'Copy whole sentences or lines of the post, not a piece of one.' };
  if (post.since.some((later) => takesBack(later, deeds))) {
    return { why: 'The person said no to this after that. Leave the request to them.' };
  }
  if (wants(part.text, deeds) || (post.toThis && saysYes(part.text))) return { text: part.text };
  return { why: 'These words do not name what would be done. Leave the request to the person: the page shows it.' };
}
