import { describe, expect, it } from 'vitest';
import type { WorkflowType } from '../types';
import { classifyWorkflow, extractSessionLinks } from '../workflow-table';

const ISSUE = 'https://acme.atlassian.net/browse/ABC-789';
const BOARD = 'https://acme.atlassian.net/jira/software/projects/ABC/boards/123';
const GH_ISSUE = 'https://github.com/org/repo/issues/456';
const PR = 'https://github.com/org/repo/pull/456';
const LINEAR = 'https://linear.app/team/issue/ABC-123/fix-login-timeout';
const WIKI = 'https://acme.atlassian.net/wiki/spaces/TEAM/pages/123/ChangeLogs';

describe('classifyWorkflow — which workflow a first message starts', () => {
  // The rows and examples the dispatch prompt had when a model read them (2026-12-24).
  const examples: Array<[string, WorkflowType]> = [
    [BOARD, 'jira-executive-summary'],
    [PR, 'pr-review'],
    [GH_ISSUE, 'jira-brainstorming'],
    [LINEAR, 'jira-brainstorming'],
    [`fix ${ISSUE}`, 'jira-create-pr'],
    [`${WIKI} ${PR}`, 'pr-docs-confluence'],
    ['Tell me how to implement Redis caching', 'default'],
    ['z fix login timeout bug', 'default'],
    ['z https://github.com/org/repo/issues/123', 'default'],
    ['z https://github.com/org/repo/pull/456', 'default'],
    ['projalpha develop -> stage', 'deploy'],
    ['deploy projalpha,projbeta main -> prod', 'deploy'],
    ['로그인 화면 버튼 문구 오타 고쳐줘', 'default'],
    [
      '새작업 개선: 1. 작은 작업은 에픽 대신 일반으로 2. 계획 토글을 시작 버튼 옆으로 옮기고 애니메이션 3. 계획 품질 리서치하고 후속 작업 제안',
      'default',
    ],
  ];
  it.each(examples)('%s → %s', (text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });

  it.each<[string, string, WorkflowType]>([
    ['plan + Jira issue', `plan ${ISSUE}`, 'jira-planning'],
    ['work + Jira issue', `work on ${ISSUE}`, 'jira-create-pr'],
    ['fix + GitHub PR', `fix ${PR}`, 'pr-fix-and-update'],
    ['work + GitHub PR is no row', `work on ${PR}`, 'pr-review'],
    ['fix + GitHub issue is no row', `fix ${GH_ISSUE}`, 'jira-brainstorming'],
    ['plan + GitHub issue is no row', `plan ${GH_ISSUE}`, 'jira-brainstorming'],
    ['Confluence + PR in either order', `${PR} ${WIKI}`, 'pr-docs-confluence'],
    ['Confluence alone', WIKI, 'default'],
    ['Jira issue', ISSUE, 'jira-brainstorming'],
    ['Jira issue opened on a board', `${BOARD}?selectedIssue=ABC-123`, 'jira-brainstorming'],
    [
      'Jira issue in a project',
      'https://acme.atlassian.net/jira/software/c/projects/ABC/issues/ABC-9',
      'jira-brainstorming',
    ],
    ['Linear issues path', 'https://linear.app/team/issues/ABC-123', 'jira-brainstorming'],
    ['Jira issue + PR, no verb: the issue row comes first', `${ISSUE} ${PR}`, 'jira-brainstorming'],
    ['Jira issue + PR + fix: the issue row comes first', `fix ${ISSUE} ${PR}`, 'jira-create-pr'],
    ['fix + PR + Confluence: the fix row comes first', `fix ${PR} see ${WIKI}`, 'pr-fix-and-update'],
  ])('row order: %s', (_what, text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });

  it.each<[string, WorkflowType]>([
    [`${ISSUE} 계획 세워줘`, 'jira-planning'],
    [`${ISSUE} 플랜 짜줘`, 'jira-planning'],
    [`계획: ${ISSUE}`, 'jira-planning'],
    [`${ISSUE} 이거 고쳐줘`, 'jira-create-pr'],
    [`${ISSUE} 수정해줘`, 'jira-create-pr'],
    [`${ISSUE} 작업 시작해`, 'jira-create-pr'],
    [`이 이슈 처리해줘 ${ISSUE}`, 'jira-create-pr'],
    [`${ISSUE} 구현 부탁해`, 'jira-create-pr'],
    [`${ISSUE} 작업`, 'jira-create-pr'],
    [`${PR} 고쳐줘`, 'pr-fix-and-update'],
    [`${PR} 리뷰 코멘트 수정해줘`, 'pr-fix-and-update'],
    [`${PR} 리뷰해줘`, 'pr-review'],
  ])('the verbs in Korean: %s → %s', (text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });

  it.each<[string, WorkflowType]>([
    // The word is there, the request is not.
    [`how does this work? ${ISSUE}`, 'jira-brainstorming'],
    [`the login page doesn't work since yesterday ${ISSUE}`, 'jira-brainstorming'],
    [`${ISSUE} 작업 상황 알려줘`, 'jira-brainstorming'],
    [`${ISSUE} 진행 상황 정리해줘`, 'jira-brainstorming'],
    [`what is the plan here? ${ISSUE}`, 'jira-brainstorming'],
    // A word inside a link is not a verb.
    ['https://github.com/org/fix-repo/pull/7', 'pr-review'],
    [LINEAR, 'jira-brainstorming'],
  ])('a verb that asks for nothing changes nothing: %s → %s', (text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });

  it.each<[string, WorkflowType]>([
    [`<@U0BOT> fix <${ISSUE}|ABC-789>`, 'jira-create-pr'],
    [`<@U0BOT> <@U1> z ${PR}`, 'default'],
    [`Z ${PR}`, 'default'],
    [`$z ${GH_ISSUE}`, 'default'],
    [`/z ${GH_ISSUE}`, 'default'],
    [`zebra ${PR}`, 'pr-review'],
    ['projalpha develop -&gt; stage', 'deploy'],
    [`please fix ${PR}`, 'pr-fix-and-update'],
    ['', 'default'],
    ['   ', 'default'],
  ])('mentions, Slack link markup and the z prefix: %s → %s', (text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });
});

describe('extractSessionLinks', () => {
  it('keeps the kinds apart and prefers a Jira issue over a GitHub one', () => {
    const links = extractSessionLinks(`<${ISSUE}|ABC-789> ${GH_ISSUE} ${PR} ${WIKI}`);
    expect(links.issue).toEqual({ url: ISSUE, type: 'issue', provider: 'jira', label: 'ABC-789' });
    expect(links.pr).toEqual({ url: PR, type: 'pr', provider: 'github', label: 'PR #456' });
    expect(links.doc).toEqual({ url: WIKI, type: 'doc', provider: 'confluence', label: 'Confluence' });
  });

  it('reads GitHub and Linear issues', () => {
    expect(extractSessionLinks(GH_ISSUE).issue).toMatchObject({ url: GH_ISSUE, provider: 'github', label: '#456' });
    expect(extractSessionLinks(LINEAR).issue).toMatchObject({ url: LINEAR, provider: 'linear', label: 'ABC-123' });
    expect(extractSessionLinks('https://linear.app/team/issues/ABC-7').issue).toMatchObject({ label: 'ABC-7' });
  });

  it('finds nothing in plain words', () => {
    expect(extractSessionLinks('no links here')).toEqual({});
  });
});
