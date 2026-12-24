/**
 * Which workflow a session's first message starts, read off the message itself.
 *
 * The table is link kinds and a few verbs, so no model is asked and no turn waits for one: every workflow but
 * `default` needs a GitHub PR or issue, a Jira, Linear or Confluence link, or a deploy directive. Rows are tried from
 * top to bottom, the first match wins.
 */
import { decodeSlackEntities } from './format/display-title';
import type { SessionLink, SessionLinks, WorkflowType } from './types';

/** A deploy directive read off the first line of a message: `repo1,repo2 source -> target`. */
export interface DeployDirective {
  repos: string[];
  source: string;
  target: string;
}

const LEADING_USER_MENTIONS_RE = /^(?:\s*<@[A-Za-z0-9]+(?:\|[^>]*)?>)*\s*/;
const DEPLOY_DIRECTIVE_RE =
  /^(?:deploy\s+)?([A-Za-z0-9_.-]+(?:\s*,\s*[A-Za-z0-9_.-]+)*)(?:\s*:)?\s+([A-Za-z0-9_./-]+)\s*->\s*([A-Za-z0-9_./-]+)(?:\s+.*)?$/i;

/** The message without Slack's escapes and the mentions in front of it (the bot's may be stripped already). */
const bodyOf = (text: string): string => decodeSlackEntities(text ?? '').replace(LEADING_USER_MENTIONS_RE, '');

/**
 * The deploy directive of a message: the first non-empty line after any leading user mentions must be
 * `[deploy] repos[:] source -> target`, optionally followed by words after whitespace. The Slack-escaped arrow
 * (`-&gt;`) the message event carries is decoded first.
 */
export function parseDeployDirective(text: string): DeployDirective | undefined {
  const line = bodyOf(text)
    .split('\n')
    .find((l) => l.trim() !== '');
  const match = line?.trim().match(DEPLOY_DIRECTIVE_RE);
  if (!match) return undefined;
  const repos = match[1].split(',').map((r) => r.trim());
  // `deploy develop -> stage` is the keyword with no repo, not a repo named `deploy`.
  if (repos.length === 1 && repos[0].toLowerCase() === 'deploy') return undefined;
  return { repos, source: match[2], target: match[3] };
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

type Verb = 'plan' | 'fix' | 'work';
/** Verb → a word that asks for it in Korean by its form alone, and nouns that ask for it with a verb after them. */
const KOREAN: Record<Verb, { word?: string; nouns: string }> = {
  plan: { nouns: '계획|플랜' },
  fix: { word: '고쳐|고치자|고칠', nouns: '수정|픽스|해결' },
  work: { nouns: '작업|처리|구현|개발|진행' },
};
const KOREAN_ASKS =
  '\\s*(?:을|를)?\\s*(?:좀\\s*)?(?:해|하자|하고|부탁|시작|세워|세우|짜|잡아|작성|만들|수립|요청|ㄱㄱ)';

/**
 * Does the message ask for `verb`, not merely say it ("how does this work?")? In English the verb leads the message
 * or stands next to the link; in Korean it carries an ending that asks, or is a label next to the link.
 */
function asksFor(verb: Verb, words: string): boolean {
  const { word, nouns } = KOREAN[verb];
  const on = verb === 'work' ? '(?:\\s+on)?' : '';
  return [
    `^(?:please\\s+)?${verb}\\b${on}`,
    `(?:^|\\s)${verb}${on}\\s*:?\\s*${LINK}`,
    `${LINK}\\s+(?:please\\s+)?${verb}\\b(?:\\s*[.!]?\\s*$|\\s+(?:this|it)\\b)`,
    `(?:${nouns})${KOREAN_ASKS}`,
    `(?:^|\\s)(?:${nouns})\\s*:?\\s*${LINK}`,
    `${LINK}\\s+(?:${nouns})\\s*[.!]?\\s*$`,
    ...(word ? [word] : []),
  ].some((pattern) => new RegExp(pattern, 'im').test(words));
}

export function classifyWorkflow(text: string): WorkflowType {
  const body = bodyOf(text).trim();
  // `z …` is the person's own controller, whatever it links.
  if (/^[$/]?z(?:\s|$)/i.test(body)) return 'default';
  if (parseDeployDirective(text)) return 'deploy';

  const links = extractSessionLinks(body);
  if (!links.issue && !links.pr && !JIRA_BOARD_RE.test(body)) return 'default';
  const words = body.replace(/<?https?:\/\/[^\s>]+>?/g, LINK);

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
