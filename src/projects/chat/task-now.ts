/** What can be done with a task now, read off its card (`acts.ts`). */

import type { KanbanSession } from '../../conversation/dashboard';
import type { ProjectTaskView } from '../board';
import type { TaskNow } from './acts';

export type ActCard = Pick<
  KanbanSession,
  | 'conversationId'
  | 'model'
  | 'effort'
  | 'effortLevels'
  | 'starred'
  | 'goal'
  | 'pendingGoalDecision'
  | 'taskPlan'
  | 'userActions'
  | 'followups'
  | 'pendingInstructionApprovals'
  | 'userQueue'
  | 'turnBusy'
> &
  Partial<Pick<KanbanSession, 'activityState'>>;

const LINE = 'line:';

export function taskNowOf(
  task: Pick<ProjectTaskView, 'taskId' | 'title' | 'request' | 'conversationId'>,
  live: { key: string; card: ActCard; turn?: number } | undefined,
): TaskNow {
  const { taskId } = task;
  const about = {
    taskId,
    title: task.title || task.request,
    goals: [],
    byHand: [],
    queue: [],
    turnEpoch: 0,
    letIn: [],
  };
  if (!live) return taskId.startsWith(LINE) ? { ...about, line: taskId.slice(LINE.length) } : about;
  const { key, card, turn } = live;
  const { goal, pendingGoalDecision: asked, taskPlan, followups, userQueue } = card;
  const conversationId = card.conversationId ?? task.conversationId;
  return {
    ...about,
    sessionKey: key,
    ...(conversationId ? { conversationId } : {}),
    model: card.model,
    ...(card.effort ? { effort: card.effort } : {}),
    ...(card.effortLevels ? { efforts: card.effortLevels } : {}),
    ...(card.starred ? { starred: true } : {}),
    ...(turn === undefined ? {} : { turn }),
    // The one says that it works, the other that a turn has it while it does not say so yet.
    ...(card.activityState === 'working' || card.turnBusy ? { busy: true } : {}),
    goals: [
      ...(goal?.current
        ? [
            {
              id: goal.current.goalId,
              objective: goal.current.objective,
              state: goal.current.status,
              ...(goal.current.stalled ? { stalled: true as const } : {}),
              place: 'current' as const,
            },
          ]
        : []),
      ...(goal?.queue ?? []).map(({ goalId, objective }) => ({
        id: goalId,
        objective,
        state: 'queued' as const,
        place: 'queued' as const,
      })),
      ...(goal?.paused ?? []).map(({ goalId, objective }) => ({
        id: goalId,
        objective,
        state: 'paused' as const,
        place: 'paused' as const,
      })),
    ],
    ...(asked
      ? {
          goalDecision: {
            goalId: asked.goalId,
            decisionId: asked.decisionId,
            objective: asked.objective,
            ...(asked.reason ? { why: asked.reason } : {}),
            at: asked.askedAt,
          },
        }
      : {}),
    ...(taskPlan
      ? {
          plan: {
            ...{ revision: taskPlan.revision, state: taskPlan.state },
            ...(taskPlan.summary ? { summary: taskPlan.summary } : {}),
            ...(taskPlan.submittedAt ? { at: taskPlan.submittedAt } : {}),
          },
        }
      : {}),
    byHand: (card.userActions ?? [])
      .filter(({ status }) => status === 'pending')
      .map(({ id, title }) => ({ id, title })),
    queue: (followups?.items ?? []).map(({ id, text, epoch }) => ({ id, text, epoch })),
    turnEpoch: followups?.turnEpoch ?? 0,
    letIn: (card.pendingInstructionApprovals ?? []).map((each) => ({
      id: each.requestId,
      from: each.requesterName ?? each.requesterId,
      text: each.preview,
      revision: each.count,
    })),
    ...(userQueue ? { line: userQueue.entryId } : {}),
  };
}
