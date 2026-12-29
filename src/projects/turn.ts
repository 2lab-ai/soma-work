/**
 * Whether a session's turn is a project's, and whether it may run — asked on every turn, by the session's task id.
 *
 * A project's task runs with its project's memory instead of its owner's, so what cannot be told is never taken for "no
 * project": a vault or a project that cannot be read stops the turn. The options builder asks last (nothing starts
 * without it); the message pipeline asks first, so that the person reads a sentence instead of a failed turn.
 *
 * No text here names the project: a refusal is posted in the thread, where others read it.
 */

import { getSandboxAllowUnavailable } from '../config';
import { isEnvironmentUser } from '../env-users';
import { Logger } from '../logger';
import { isSafePathSegment } from '../path-utils';
import { projectPromptOf } from './prompt';
import { type Membership, type Project, projectVault } from './vault';

const logger = new Logger('ProjectTurn');

export type ProjectRefusalCode =
  | 'unreadable'
  | 'deleted'
  | 'archived'
  | 'not-allowed'
  | 'no-sandbox'
  | 'on-node'
  | 'other-task'
  | 'special';

export interface ProjectTurn {
  project: Project;
  taskId: string;
}

export interface ProjectTurnRefusal {
  refused: ProjectRefusalCode;
  /** For the person in the thread. */
  text: string;
}

const REFUSAL_TEXT: Record<ProjectRefusalCode, string> = {
  unreadable: '⛔ 이 작업이 속한 프로젝트를 읽지 못해 실행하지 않았습니다. 관리자에게 봇 로그 확인을 요청해 주세요.',
  deleted: '⛔ 이 작업이 속한 프로젝트가 삭제되어 이어 갈 수 없습니다. 새 작업으로 시작해 주세요.',
  archived: '⛔ 보관한 프로젝트의 작업이라 실행하지 않았습니다. 대시보드에서 프로젝트를 되살린 뒤 다시 보내 주세요.',
  'not-allowed':
    '⛔ 이 작업에 지시할 허락이 없어 실행하지 않았습니다. 프로젝트를 만든 사람이나 관리자가 허락하면 다시 보내 주세요.',
  'no-sandbox':
    '⛔ 프로젝트 작업은 샌드박스 안에서만 실행합니다. 이 계정으로는 샌드박스 안에서 실행할 수 없어 시작하지 않았습니다.',
  'on-node': '⛔ 프로젝트 작업은 봇 서버에서만 실행합니다. 원격 노드에 배치된 카드에서는 실행하지 않습니다.',
  'other-task':
    '⛔ 이 스레드에서 다른 작업이 먼저 시작되어 프로젝트 작업을 시작하지 않았습니다. 다시 보내면 새 스레드에서 시작합니다.',
  special: '⛔ 에픽과 장애 대응 작업은 아직 프로젝트에서 실행할 수 없습니다.',
};

const SANDBOX_NOT_SURE_TEXT =
  '⛔ 이 호스트는 샌드박스 없이도 명령을 실행하도록 설정되어 있어 프로젝트 작업을 실행하지 않습니다. 관리자에게 `SOMA_SANDBOX_ALLOW_UNAVAILABLE` 설정 확인을 요청해 주세요.';

export const projectRefusal = (refused: ProjectRefusalCode, text = REFUSAL_TEXT[refused]): ProjectTurnRefusal => ({
  refused,
  text,
});

/**
 * A project's task runs in a sandbox that is sure to be on, or not at all. A person's own switch does not turn it off
 * there (`sandboxOffFor`); an environment user has none anywhere, that is what it is for.
 */
export function projectSandboxRefusal(user: string): ProjectTurnRefusal | undefined {
  if (isEnvironmentUser(user) || !isSafePathSegment(user)) return projectRefusal('no-sandbox');
  return getSandboxAllowUnavailable() ? projectRefusal('no-sandbox', SANDBOX_NOT_SURE_TEXT) : undefined;
}

/** The project of a task, or that it has one nothing can be told of. Undefined: an ordinary task. */
export function projectMembershipOf(taskId: string | undefined): Membership | undefined {
  try {
    return projectVault().membershipOf(taskId);
  } catch (error) {
    logger.error('The project vault cannot be read — no turn runs until it can', error);
    return { kind: 'unreadable', projectId: '' };
  }
}

export interface TurnSession {
  taskId?: string;
  ownerId?: string;
  nodePlacement?: unknown;
}

/**
 * Undefined: an ordinary task, for anyone. A project's turn is its owner's or that of someone who was let in
 * (`ProjectVault.mayInstruct`), asked anew each time: a permission taken back holds from the next turn. The host's
 * turns on a person's behalf (a goal's next step, a restart's, their cron) carry that person's id as the speaker.
 */
export function projectTurnOf(
  session: TurnSession | undefined,
  speaker: string | undefined,
): ProjectTurn | ProjectTurnRefusal | undefined {
  const membership = projectMembershipOf(session?.taskId);
  if (!membership) return undefined;
  if (membership.kind !== 'project') return projectRefusal(membership.kind);
  const { project } = membership;
  if (!session?.taskId) return projectRefusal('unreadable');
  if (project.status === 'archived') return projectRefusal('archived');
  if (session.nodePlacement !== undefined) return projectRefusal('on-node');
  // Last who speaks: for someone who may not yet, its owner is asked only when their leave is all that is missing.
  const held = speaker ? projectSandboxRefusal(speaker) : projectRefusal('not-allowed');
  if (held) return held;
  if (!projectVault().mayInstruct(project, speaker, session.taskId)) return projectRefusal('not-allowed');
  return { project, taskId: session.taskId };
}

/**
 * Whether the person may instruct this task of a project; undefined for an ordinary one. False too when nothing can be
 * told of the project.
 */
export function mayInstructProjectTask(taskId: string | undefined, userId: string | undefined): boolean | undefined {
  const membership = projectMembershipOf(taskId);
  if (!membership) return undefined;
  return membership.kind === 'project' && projectVault().mayInstruct(membership.project, userId, taskId);
}

/** What the turn's prompt says of the project; a memory that cannot be read stops the turn, it is never an empty one. */
export function projectPromptOfTurn(turn: ProjectTurn): { userRevision: string; text: string } {
  try {
    return projectPromptOf(projectVault(), turn.project);
  } catch (error) {
    logger.error('A project’s memory cannot be read — its turn does not start', { projectId: turn.project.id, error });
    throw new ProjectTurnRefusedError(projectRefusal('unreadable'));
  }
}

/** The turn does not start. The message is the whole sentence for the person. */
export class ProjectTurnRefusedError extends Error {
  /** The stream executor posts the message as it is. */
  readonly code = 'PROJECT_TURN_REFUSED';

  constructor(readonly refusal: ProjectTurnRefusal) {
    super(refusal.text);
    this.name = 'ProjectTurnRefusedError';
  }
}
