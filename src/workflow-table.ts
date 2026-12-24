/**
 * Which workflow a session's first message starts, read off the message itself.
 *
 * The table is link kinds and a few orders, so no model is asked and no turn waits for one: every workflow but
 * `default` needs a GitHub PR or issue, a Jira, Linear or Confluence link, or a deploy directive. Rows are tried from
 * top to bottom, the first match wins.
 */
import { decodeSlackEntities } from './format/display-title';
import type { SessionLink, SessionLinks, WorkflowType } from './types';

/** A deploy directive read off a message: `repo1,repo2 source -> target`. */
export interface DeployDirective {
  repos: string[];
  source: string;
  target: string;
}

const LEADING_USER_MENTIONS_RE = /^(?:\s*<@[A-Za-z0-9]+(?:\|[^>]*)?>)*\s*/;
const DEPLOY_WORD = '(?:\\bdeploy\\b|배포)';
const REPO = '[A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)?';
const REF = '[A-Za-z0-9_./-]+';
const DEPLOY_DIRECTIVE_RE = new RegExp(
  `^(${DEPLOY_WORD}\\s+)?(${REPO}(?:\\s*,\\s*${REPO})*)(?:\\s*:)?\\s+(${REF})\\s*(?:->|→)\\s*(${REF})(\\s+.*)?$`,
  'i',
);
const DEPLOY_WORD_RE = new RegExp(DEPLOY_WORD, 'i');
/** `foo -> bar` under these words is a rename in the code. */
const RENAME_RE = /바꿔|바꾸|변경|교체|이름|\b(?:rename|replace|change)\b/i;
/** `source -> target` with no repo, on a line that orders a deploy: the workflow asks which one. */
const DEPLOY_NO_REPO_RE = new RegExp(
  `^(?:${DEPLOY_WORD}\\s+${REF}\\s*(?:->|→)\\s*${REF}(?:\\s|$)|${REF}\\s*(?:->|→)\\s*${REF}\\s+(?:.*\\s)?` +
    '(?:배포\\s*(?:해(?!도|야|서|선)|하자|하고|부탁|ㄱ|[.!]|$)|\\bdeploy\\s*(?:please|it\\b|[.!]|$)))',
  'i',
);

/** The message without Slack's escapes and the mentions in front of it (the bot's may be stripped already). */
const bodyOf = (text: string): string => decodeSlackEntities(text ?? '').replace(LEADING_USER_MENTIONS_RE, '');

const linesOf = (text: string): string[] =>
  bodyOf(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** A question stands before line `index`: a directive under it is what the question is about. */
const askedBefore = (lines: string[], index: number): boolean => lines.slice(0, index).some((l) => l.includes('?'));

/**
 * The deploy directive of a message: `[deploy|배포] repos[:] source -> target`, optionally followed by words after
 * whitespace, on the first non-empty line after any leading user mentions — or on a later line that starts with the
 * word, unless a question stands before it. The Slack-escaped arrow (`-&gt;`) the message event carries is decoded
 * first; `→` reads the same.
 */
export function parseDeployDirective(text: string): DeployDirective | undefined {
  const lines = linesOf(text);
  for (const [index, line] of lines.entries()) {
    const match = line.match(DEPLOY_DIRECTIVE_RE);
    if (!match || (index > 0 && (!match[1] || askedBefore(lines, index)))) continue;
    const repos = match[2].split(',').map((r) => r.trim());
    // `deploy develop -> stage` is the keyword with no repo, not a repo named `deploy`.
    if (repos.length === 1 && /^(?:deploy|배포)$/i.test(repos[0])) continue;
    // `src/utils.ts old -> new` and "rename it", there or on the next line.
    if (!match[1] && !DEPLOY_WORD_RE.test(match[5] ?? '') && RENAME_RE.test(lines.join('\n'))) continue;
    return { repos, source: match[3], target: match[4] };
  }
  return undefined;
}

/** Does the message ask for a deploy: a directive, or its arrow on a line that orders one? */
function asksForDeploy(text: string): boolean {
  if (parseDeployDirective(text)) return true;
  const lines = linesOf(text);
  return lines.some(
    (line, index) =>
      DEPLOY_NO_REPO_RE.test(line) && (index === 0 || (/^(?:deploy|배포)\s/i.test(line) && !askedBefore(lines, index))),
  );
}

const JIRA_ISSUE_RE =
  /atlassian\.net\/browse\/(\w+-\d+)|[?&;]selectedIssue=(\w+-\d+)|atlassian\.net\/jira\/\S*?\/issues\/(\w+-\d+)/;
const JIRA_BOARD_RE = /atlassian\.net\/jira\/\S*?\/boards\/\d+/;
const GITHUB_PR_RE = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;
const GITHUB_ISSUE_RE = /github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/;
const CONFLUENCE_RE = /https?:\/\/\S*atlassian\.net\/wiki\/spaces\/\S+/;
const LINEAR_ISSUE_RE = /linear\.app\/([\w-]+)\/issues?\/(\w+-\d+)/;

/** The whole URL around a match, without Slack's `|label>` tail; `known` when the text holds no full URL. */
function urlAround(text: string, link: RegExp, known: string): string {
  const url = text.match(new RegExp(`https?:\\/\\/[^\\s<>|]*?(?:${link.source})[^\\s<>|]*`));
  return url ? url[0] : known;
}

/** The first link of each kind a message names; for the issue, Jira before GitHub before Linear. */
export function extractSessionLinks(text: string): SessionLinks {
  const links: SessionLinks = {};
  const link = (type: SessionLink['type'], provider: SessionLink['provider'], label: string, url: string) => ({
    url,
    type,
    provider,
    label,
  });

  const jira = text.match(JIRA_ISSUE_RE);
  const github = text.match(GITHUB_ISSUE_RE);
  const linear = text.match(LINEAR_ISSUE_RE);
  if (jira) {
    const key = jira[1] ?? jira[2] ?? jira[3];
    links.issue = link('issue', 'jira', key, urlAround(text, JIRA_ISSUE_RE, `https://atlassian.net/browse/${key}`));
  } else if (github) {
    links.issue = link('issue', 'github', `#${github[3]}`, urlAround(text, GITHUB_ISSUE_RE, `https://${github[0]}`));
  } else if (linear) {
    links.issue = link('issue', 'linear', linear[2], urlAround(text, LINEAR_ISSUE_RE, `https://${linear[0]}`));
  }

  const pr = text.match(GITHUB_PR_RE);
  if (pr) links.pr = link('pr', 'github', `PR #${pr[3]}`, urlAround(text, GITHUB_PR_RE, `https://${pr[0]}`));

  const doc = text.match(CONFLUENCE_RE);
  if (doc) links.doc = link('doc', 'confluence', 'Confluence', doc[0].replace(/[>|].*$/, ''));
  return links;
}

/** Marks where a link stood, so the words around it can be read without the words inside it. */
const LINK = '\u0001';

const LINKS = `${LINK}(?:\\s*${LINK})*`;

/** What a person orders fixed by its kind, as no title does: "fix the PR", "fix all review comments". */
const OBJECT =
  '(?:the|this|that|these|all|my|our)\\s+(?:(?:the|open|review|failing|remaining|unresolved)\\s+)*' +
  '(?:prs?|pull requests?|issues?|tickets?|comments?|reviews?|findings|tests?|ci|build|conflicts?)\\b';

type Verb = 'plan' | 'fix' | 'work';
/** Verb → its nouns in Korean, what makes an order of them ("수정" + "해"), and a verb that needs no noun. */
const KOREAN: Record<Verb, { nouns: string; does: string; verb?: string }> = {
  plan: { nouns: '계획|플랜', does: '세워|짜|잡아|작성해|만들어|수립해|해' },
  fix: { nouns: '수정|픽스|해결', does: '해', verb: '고쳐' },
  work: { nouns: '작업|처리|구현|개발|진행', does: '시작해|해' },
};
/** Where a clause ends: an order stands there, a mention of one goes on ("수정해서 …", "수정해줘야 …"). */
const CLAUSE_END = `(?!\\s*,?\\s*말(?:아|까|지))(?=\\s*(?:[.!~,)\\n]|[ㅋㅎㅠㅜ]|${LINK}|$))`;

/**
 * Does the message order `verb`, not merely say it? What these words start pushes commits or opens a pull request, so
 * a message that says the work is done, asks about it or quotes a title must not: when in doubt it is read as no
 * order, and the review or the analysis it then starts offers the work itself. In English the verb leads the message
 * or follows the link; in Korean it ends its clause as an order, or is the whole message beside the link.
 */
function asksFor(verb: Verb, words: string): boolean {
  const { nouns, does, verb: alone } = KOREAN[verb];
  const on = verb === 'work' ? '(?:\\s+on)?' : '';
  const what = `(?:\\s*:?\\s*${LINK}|\\s+(?:this|it|these)\\b|\\s+${OBJECT})`;
  const order =
    '\\s*(?:줘요?|주세요|주십시오|라|(?:줄래요?|주실래요?|주시겠어요|(?:줄|주실)\\s*수\\s*있(?:어요?|나요|을까요?))\\s*\\??)?';
  return [
    `^(?:please\\s+)?${verb}${on}${what}(?![^.!\\n]*\\?)`,
    `^(?:please\\s+)?(?:can|could) you\\s+(?:please\\s+)?${verb}${on}${what}`,
    `^please\\s+${verb}\\b`,
    `^${LINKS}\\s*(?:please\\s+)?${verb}${on}(?:\\s+(?:this|it))?\\s*(?:[.!,\\n]|$)`,
    `(?:${nouns})(?:을|를)?\\s*(?:좀\\s*)?(?:(?:${does})${order}|(?:시작)?하자)${CLAUSE_END}`,
    `(?:${nouns})\\s*(?:좀\\s*)?(?:부탁(?:해요?|합니다|드려요|드립니다)?|ㄱ+)${CLAUSE_END}`,
    `^(?:${nouns})\\s*:?\\s*${LINKS}$`,
    `^${LINKS}\\s*(?:${nouns})$`,
    ...(alone ? [`${alone}${order}${CLAUSE_END}`, `고치자${CLAUSE_END}`] : []),
  ].some((pattern) => new RegExp(pattern, 'i').test(words));
}

/** A skill the person named (`$z`, `$user:notes`): that is what the turn does, whatever the message links. */
const NAMED_SKILL_RE = /(?:^|\s)\$[a-z][\w:-]*/;

export function classifyWorkflow(text: string): WorkflowType {
  const body = bodyOf(text).trim();
  // `z …` is the person's own controller, whatever it links.
  if (/^[$/]?z(?:\s|$)/i.test(body)) return 'default';
  if (asksForDeploy(text)) return 'deploy';
  // What a quoted line orders was said to somebody else.
  const own = body.replace(/^\s*>.*$/gm, '').trim();
  if (NAMED_SKILL_RE.test(own)) return 'default';

  const links = extractSessionLinks(body);
  if (!links.issue && !links.pr && !JIRA_BOARD_RE.test(body)) return 'default';
  const words = own.replace(/<?https?:\/\/[^\s>]+>?/g, LINK);

  if (links.issue?.provider === 'jira') {
    if (asksFor('plan', words)) return 'jira-planning';
    if (asksFor('fix', words) || asksFor('work', words)) return 'jira-create-pr';
  }
  if (links.pr && asksFor('fix', words)) return 'pr-fix-and-update';
  if (links.pr && links.doc) return 'pr-docs-confluence';
  if (links.issue) return 'jira-brainstorming';
  if (JIRA_BOARD_RE.test(body)) return 'jira-executive-summary';
  return 'pr-review';
}
