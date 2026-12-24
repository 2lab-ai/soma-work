import { describe, expect, it } from 'vitest';
import type { WorkflowType } from '../types';
import { classifyWorkflow, extractSessionLinks, parseDeployDirective } from '../workflow-table';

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
    // Said about work that is done, asked as a question, or pasted as a title: nobody asked for a push or a draft PR.
    [`${PR} 수정해서 올렸습니다 리뷰 부탁드려요`, 'pr-review'],
    [`${PR} 피드백 반영해서 수정하고 푸시했어요. 다시 리뷰해줘`, 'pr-review'],
    [`컨플릭트 해결하고 올렸습니다 ${PR} 리뷰 부탁`, 'pr-review'],
    [`${PR} 수정했습니다 리뷰 부탁`, 'pr-review'],
    [`${PR} 고칠 부분 있는지 봐줘`, 'pr-review'],
    [`${PR} 고쳐야 할 부분 알려줘`, 'pr-review'],
    [`${PR} 고쳐줘야 할까?`, 'pr-review'],
    [`${PR} "수정해줘"라고 했는데 됐는지 확인해줘`, 'pr-review'],
    [`Fix login timeout ${PR}`, 'pr-review'],
    [`Fix the login timeout ${PR}`, 'pr-review'],
    [`${PR} 리뷰해줘\nfix(auth): token refresh`, 'pr-review'],
    [`${PR}\nfix: token refresh`, 'pr-review'],
    [`does this fix ${ISSUE}?`, 'jira-brainstorming'],
    [`${ISSUE} 누가 작업하고 있어?`, 'jira-brainstorming'],
    [`${ISSUE} 이거 어떻게 구현해야 할지 검토해줘`, 'jira-brainstorming'],
    [`${ISSUE} 어떻게 처리해야 할까?`, 'jira-brainstorming'],
    [`${ISSUE} 지금 작업해도 되는지 봐줘`, 'jira-brainstorming'],
    [`${ISSUE} 개발 시작 전에 분석만 해줘`, 'jira-brainstorming'],
    [`어제 한 작업 ${ISSUE} 봐줘`, 'jira-brainstorming'],
    // Quoted from somebody else, or asked rather than ordered.
    [`${PR}\n&gt; 수정해주세요\n위 코멘트 무슨 뜻이야?`, 'pr-review'],
    [`fix this? ${PR} or is it fine`, 'pr-review'],
    [`${ISSUE} 수정해, 말아? 의견 줘`, 'jira-brainstorming'],
  ])('starts no push and no pull request nobody asked for: %s → %s', (text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });

  it.each<[string, WorkflowType]>([
    [`fix ${PR}\n픽스 후, 검증해주고 문제 없으면 머지 ㄱ`, 'pr-fix-and-update'],
    [`can you fix ${PR}`, 'pr-fix-and-update'],
    [`could you please fix ${PR}?`, 'pr-fix-and-update'],
    [`fix the PR ${PR}`, 'pr-fix-and-update'],
    [`fix all the review comments ${PR}`, 'pr-fix-and-update'],
    [`${PR} 수정해 주실래요.`, 'pr-fix-and-update'],
    [`${PR} 이거 고쳐줄 수 있어?`, 'pr-fix-and-update'],
    [`&gt; $using-epic-tasks 로 해주세요\n${PR} 고쳐줘`, 'pr-fix-and-update'],
    [`${PR} fix this, it blocks us`, 'pr-fix-and-update'],
    [`${PR} 리뷰 내용 좀 고쳐 주세요.`, 'pr-fix-and-update'],
    [`${PR}\n코멘트 달린 것 수정 부탁드립니다`, 'pr-fix-and-update'],
    [`이거 해결해줘 <${PR}|PR>`, 'pr-fix-and-update'],
    [`${ISSUE} 진행 ㄱㄱ`, 'jira-create-pr'],
    [`${ISSUE}\n작업 시작하자`, 'jira-create-pr'],
  ])('starts the work that was asked for: %s → %s', (text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });

  it.each<[string, WorkflowType]>([
    // The skill is what the person asked for, whatever the message links.
    [`${GH_ISSUE} $z ㄱ`, 'default'],
    [`${PR}\n$using-epic-tasks로 문서 업데이트`, 'default'],
    [`fix ${ISSUE} $user:fix`, 'default'],
    ['projalpha develop -> stage $user:notify', 'deploy'],
    // A shell variable is no skill.
    [`${PR} $HOME 경로 확인해줘`, 'pr-review'],
  ])('a named skill goes before the links: %s → %s', (text, workflow) => {
    expect(classifyWorkflow(text)).toBe(workflow);
  });

  it.each<[string, WorkflowType]>([
    ['owner/projalpha develop -> dev2', 'deploy'],
    ['deploy owner/a,owner/b main -> prod', 'deploy'],
    ['<@U0BOT> owner/projalpha develop -&gt; dev2', 'deploy'],
    ['배포 projalpha develop -> dev2', 'deploy'],
    ['projalpha develop → dev2', 'deploy'],
    ['안녕하세요\ndeploy projalpha develop -> dev2', 'deploy'],
    ['deploy develop -> stage', 'deploy'],
    ['안녕하세요\ndeploy develop -> stage', 'deploy'],
    ['owner/projalpha develop -> stage please', 'deploy'],
    ['owner/projalpha develop -> stage 부탁해요', 'deploy'],
    ['main -&gt; deploy/dev 배포하고 확인해줘', 'deploy'],
    // An arrow alone is not a deploy.
    ['src/utils.ts foo -> bar 로 바꿔줘', 'default'],
    ['a -> b 로 이름 바꿔줘', 'default'],
    ['로그를 봐줘\nstate idle -> busy', 'default'],
    ['src/utils.ts foo -> bar\n이렇게 이름 바꿔줘', 'default'],
    ['README.md old -> new 로 바꿔줘', 'default'],
    ['deployment -> stage 로 바꿔줘', 'default'],
    // Said not to, or asked whether.
    ['develop -> prod 배포하지마', 'default'],
    ['develop -> prod 배포해도 되나', 'default'],
    // The word in a branch's name, or in a clause that only mentions it.
    ['main -> deploy/dev 차이 알려줘', 'default'],
    ['develop -> dev2 배포 전에 변경사항만 정리해줘', 'default'],
    ['어제 이거 왜 실패했어?\ndeploy projalpha develop -> dev2', 'default'],
  ])('the deploy forms its workflow lists: %s → %s', (text, workflow) => {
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

describe('parseDeployDirective', () => {
  it('reads owners, the Korean word and the arrow sign', () => {
    const directive = { repos: ['owner/a', 'b'], source: 'develop', target: 'dev2' };
    expect(parseDeployDirective('owner/a, b develop -> dev2')).toEqual(directive);
    expect(parseDeployDirective('부탁해요\n배포 owner/a,b: develop → dev2')).toEqual(directive);
    // The word with no repo names none.
    expect(parseDeployDirective('배포 develop -> stage')).toBeUndefined();
  });
});
