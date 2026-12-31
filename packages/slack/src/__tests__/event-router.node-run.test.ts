import { describe, expect, it } from 'vitest';
import { withoutHostOnlyFields } from '../event-router';

/**
 * #1535 (RN-3) — `routeContext.nodeRun` names the node a new card's first turn runs on (the person's own, chosen by 내 맥에서
 * 실행 or their default run location, checked by the host at the gate). Only the host sets it: a Slack event claiming
 * it is not trusted — the router drops it before the pipeline sees the event.
 */
describe('withoutHostOnlyFields — nodeRun', () => {
  it('drops the node a Slack event names for its own first turn, keeping the rest of its route context', () => {
    const event = {
      user: 'U1',
      channel: 'C1',
      ts: '1.1',
      text: 'hi',
      routeContext: { nodeRun: 'node_theirs', verbatimPrompt: true },
    };
    const clean = withoutHostOnlyFields(event) as Record<string, any>;
    expect(clean.routeContext).toEqual({ verbatimPrompt: true });
    expect(event.routeContext.nodeRun).toBe('node_theirs');
  });

  // #1665 — a scheduled job's new card stays on the main host unless its job opted into the node: only the cron
  // scheduler (the host) says so, never a Slack event.
  it('drops a Slack event’s claim that a cron job opted into the node (cronRunsOnNode)', () => {
    const event = {
      user: 'U1',
      channel: 'C1',
      ts: '1.1',
      text: 'hi',
      routeContext: { cronRunsOnNode: true, cronFire: true },
    };
    const clean = withoutHostOnlyFields(event) as Record<string, any>;
    expect(clean.routeContext).toEqual({ cronFire: true });
    expect(event.routeContext.cronRunsOnNode).toBe(true);
  });

  it('drops a Slack event’s claim to be let into a project by its chat (projectLetInBy), and a title of its own', () => {
    const event = { user: 'U1', channel: 'C1', ts: '1.1', taskTitle: 'x', routeContext: { projectLetInBy: 'U2' } };
    const clean = withoutHostOnlyFields(event) as Record<string, any>;
    expect(clean).not.toHaveProperty('taskTitle');
    expect(clean.routeContext).not.toHaveProperty('projectLetInBy');
  });

  it('drops a Slack event’s request of a retry (undelivered)', () => {
    const routeContext = { autoResume: true, undelivered: { text: 'x', user: 'U2' } };
    const event = { user: 'U1', channel: 'C1', ts: '1.1', text: 'hi', routeContext };
    expect((withoutHostOnlyFields(event) as Record<string, any>).routeContext).toEqual({ autoResume: true });
  });

  it('drops a Slack event’s claim that a project’s owner let a cron job in (cronLetInBy)', () => {
    const event = { user: 'U1', channel: 'C1', ts: '1.1', text: 'hi', routeContext: { cronLetInBy: 'U2' } };
    expect((withoutHostOnlyFields(event) as Record<string, any>).routeContext).not.toHaveProperty('cronLetInBy');
  });
});
