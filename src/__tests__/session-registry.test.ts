import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../env-paths', () => ({
  DATA_DIR: '/tmp/soma-work-session-registry-test',
}));

import { enterQueue } from 'somalib/work-queue/ledger';
import { MemoryWorkQueueStore } from 'somalib/work-queue/memory-store';
import { Logger } from '../logger';
import { modelCatalog } from '../model-catalog';
import { SessionRegistry } from '../session-registry';
import { DEFAULT_MODEL } from '../user-settings-store';
import { holderErrorOf, WORK_QUEUE_IDLE_GRACE_MS, WorkQueueHost } from '../work-queue/host';

const TEST_DATA_DIR = '/tmp/soma-work-session-registry-test';

describe('SessionRegistry persistence', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  // No process survives a restart, so an incident attempt that has not
  // finished was cut by it. The load settles it from the session's own markers
  // — before Slack delivers anything — instead of from the ordinary crash
  // record, which an incident attempt can miss (review of PR #1054, astra P1):
  // `working` is not always saved, a long stop puts the session to sleep, and
  // the shutdown stamp needs an SDK session id.
  describe('a restart settles a cut incident attempt at load', () => {
    const REQUEST = {
      version: 1,
      incident_id: 'EXT|ext:nupro365|NUPRO365 OUTAGE',
      lifecycle_id: '172.001',
      attempt_id: 'AT-1',
      channel_id: 'C123',
      parent_ts: '172.001',
      env: 'stage2',
      summary: 'NUPRO365 OUTAGE',
    };

    function saveIncident(fields: Record<string, unknown>): void {
      const writer = new SessionRegistry();
      const session = writer.createSession('U_EAGLE', 'Eagle', 'C123', '172.001');
      Object.assign(session, { incidentRequest: { ...REQUEST }, activityState: 'idle' }, fields);
      writer.saveSessions();
    }

    function load() {
      const reader = new SessionRegistry();
      reader.loadSessions();
      return {
        restored: reader.getSession('C123', '172.001'),
        owed: reader.takeIncidentResultsOwed(),
        again: reader.takeIncidentResultsOwed(),
        reader,
      };
    }

    it('settles an attempt saved idle with no shutdown stamp and owes its result', () => {
      saveIncident({ activityState: 'idle' });

      const { restored, owed, again, reader } = load();
      expect(reader.getCrashRecoveredSessions().find((r) => r.threadTs === '172.001')).toBeUndefined();
      expect(restored?.incidentAttemptFinishedId).toBe('AT-1');
      expect(restored?.activityState).toBe('idle');
      expect(restored?.incidentResultOwedId).toBe('AT-1');
      expect(owed).toEqual([expect.objectContaining({ channelId: 'C123', threadTs: '172.001', attemptId: 'AT-1' })]);
      expect(owed[0].sessionKey).toBeTruthy();
      // Taken once: a second read finds nothing.
      expect(again).toEqual([]);
    });

    it('settles an attempt saved working, so the ingress admits the retry', () => {
      saveIncident({ activityState: 'working', sessionId: 'session-incident' });

      const { restored, owed } = load();
      expect(restored?.incidentAttemptFinishedId).toBe('AT-1');
      expect(restored?.activityState).toBe('idle');
      expect(owed.map((o) => o.attemptId)).toEqual(['AT-1']);
    });

    it('marks an asleep cut attempt finished but owes no post', () => {
      saveIncident({ state: 'SLEEPING', sleepStartedAt: new Date() });

      const { restored, owed } = load();
      expect(restored?.incidentAttemptFinishedId).toBe('AT-1');
      expect(restored?.activityState).toBe('idle');
      expect(restored?.incidentResultOwedId).toBeUndefined();
      expect(owed).toEqual([]);
    });

    it('owes the result again when an earlier post failed', () => {
      saveIncident({ incidentAttemptFinishedId: 'AT-1', incidentResultOwedId: 'AT-1' });

      const { restored, owed } = load();
      expect(restored?.incidentResultOwedId).toBe('AT-1');
      expect(owed.map((o) => o.attemptId)).toEqual(['AT-1']);
    });

    it('marks a cut attempt whose conclusion was posted finished, and owes nothing', () => {
      saveIncident({ activityState: 'working', incidentAttemptPublishedId: 'AT-1' });

      const { restored, owed } = load();
      expect(restored?.incidentAttemptFinishedId).toBe('AT-1');
      expect(restored?.activityState).toBe('idle');
      expect(restored?.incidentAttemptPublishedId).toBe('AT-1');
      expect(owed).toEqual([]);
    });

    // Review of PR #1054 (astra, round 2 P1): the finished marker is saved
    // before the turn goes idle, so a stop in between leaves `working` on disk
    // beside the marker. Nothing survives a restart, so the session loads idle
    // — the ingress would refuse every retry as `session_busy` otherwise — and
    // a conclusion that was posted is not owed again.
    it('loads a finished attempt saved as working idle, and owes nothing for a posted conclusion', () => {
      saveIncident({ activityState: 'working', incidentAttemptFinishedId: 'AT-1', incidentAttemptPublishedId: 'AT-1' });

      const { restored, owed } = load();
      expect(restored?.activityState).toBe('idle');
      expect(restored?.incidentAttemptFinishedId).toBe('AT-1');
      expect(restored?.incidentResultOwedId).toBeUndefined();
      expect(owed).toEqual([]);
      // Written back, so the next load reads idle too.
      expect(new SessionRegistry().loadSessions()).toBeGreaterThan(0);
      const raw = JSON.parse(fs.readFileSync(`${TEST_DATA_DIR}/sessions.json`, 'utf-8')) as Array<{
        threadTs: string;
        activityState?: string;
      }>;
      expect(raw.find((r) => r.threadTs === '172.001')?.activityState).toBe('idle');
    });

    it('revives an archived incident session with its debt', () => {
      const registry = new SessionRegistry();
      const outcome = registry.restoreArchivedSession(
        {
          ownerId: 'U_EAGLE',
          ownerName: 'Eagle',
          channelId: 'C123',
          threadTs: '172.001',
          sessionId: 'session-incident',
          archivedAt: Date.now(),
          lastActivity: new Date().toISOString(),
          incidentRequest: { ...REQUEST },
          incidentAttemptFinishedId: 'AT-1',
          incidentResultOwedId: 'AT-1',
        } as any,
        '/tmp/U_EAGLE/session_1',
      );

      expect(outcome).toMatchObject({ ok: true });
      const back = registry.getSession('C123', '172.001');
      expect(back?.incidentAttemptFinishedId).toBe('AT-1');
      expect(back?.incidentResultOwedId).toBe('AT-1');
    });

    // A session saved by a build before these markers: finished, nothing owed.
    it('leaves a finished attempt that owes nothing alone', () => {
      saveIncident({ incidentAttemptFinishedId: 'AT-1' });

      const { restored, owed } = load();
      expect(restored?.incidentAttemptFinishedId).toBe('AT-1');
      expect(restored?.incidentResultOwedId).toBeUndefined();
      expect(restored?.incidentAttemptPublishedId).toBeUndefined();
      expect(owed).toEqual([]);
    });
  });

  it('restores action panel state but clears stale messageTs/renderKey on reload', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C123', '171.001');
    session.sessionId = 'session-1';
    session.actionPanel = {
      channelId: 'C123',
      userId: 'U123',
      messageTs: '999.100',
      choiceMessageTs: '999.101',
      waitingForChoice: true,
      choiceBlocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'choose one' } }],
      threadTs: '171.001',
      threadLink: 'https://example.com/thread',
    };

    writer.saveSessions();

    const reader = new SessionRegistry();
    const loaded = reader.loadSessions();
    const restored = reader.getSession('C123', '171.001');

    expect(loaded).toBe(1);
    // messageTs and renderKey are intentionally cleared on restore to prevent stale message_not_found errors
    expect(restored?.actionPanel?.messageTs).toBeUndefined();
    expect(restored?.actionPanel?.renderKey).toBeUndefined();
    // Other actionPanel fields should survive the restore
    expect(restored?.actionPanel?.choiceMessageTs).toBe('999.101');
    expect(restored?.actionPanel?.waitingForChoice).toBe(true);
    expect(restored?.actionPanel?.choiceBlocks).toHaveLength(1);
    expect(restored?.actionPanel?.threadTs).toBe('171.001');
  });

  // .prd/36 D1 — the #726 queue binding is gone; a sessions.json saved with it still loads (the field is dropped).
  it('loads a session saved with the old work queue binding and drops it', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C123', '171.0021');
    session.sessionId = 'session-wq';
    writer.saveSessions();
    const raw = JSON.parse(fs.readFileSync(`${TEST_DATA_DIR}/sessions.json`, 'utf8'));
    const list: any[] = Array.isArray(raw) ? raw : (raw.sessions ?? Object.values(raw));
    list.find((s: any) => s.threadTs === '171.0021').workQueueId = 'deploy-dev2';
    fs.writeFileSync(`${TEST_DATA_DIR}/sessions.json`, JSON.stringify(raw));

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C123', '171.0021')?.sessionId).toBe('session-wq');
    expect((reader.getSession('C123', '171.0021') as any)?.workQueueId).toBeUndefined();
  });

  // #810: "the model was told the display language" survives a restart, so a restart never re-sends
  // <display-lang>. A session saved before the mark existed counts as told once it has an SDK session.
  it('restores displayLangTold; a pre-mark session with an SDK session reads as told', () => {
    const writer = new SessionRegistry();
    const told = writer.createSession('U123', 'Tester', 'C123', '171.0031');
    told.sessionId = 'session-told';
    told.displayLangTold = true;
    const fresh = writer.createSession('U123', 'Tester', 'C123', '171.0032');
    fresh.sessionId = 'session-slash-only';
    fresh.displayLangTold = false;
    // A thread that opened with a slash command and was never told: no mark set at all.
    const neverTold = writer.createSession('U123', 'Tester', 'C123', '171.0033');
    neverTold.sessionId = 'session-slash-only-2';
    writer.saveSessions();
    const raw = JSON.parse(fs.readFileSync(`${TEST_DATA_DIR}/sessions.json`, 'utf8'));
    const list: any[] = Array.isArray(raw) ? raw : (raw.sessions ?? Object.values(raw));
    const legacy = list.find((s: any) => s.threadTs === '171.0031');
    expect(legacy).toBeDefined();
    delete legacy.displayLangTold; // as a build before #810 saved it
    fs.writeFileSync(`${TEST_DATA_DIR}/sessions.json`, JSON.stringify(raw));

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C123', '171.0031')?.displayLangTold).toBe(true);
    expect(reader.getSession('C123', '171.0032')?.displayLangTold).toBe(false);
    // Saved as an explicit false, so the pre-#810 rule never mistakes it for told.
    expect(reader.getSession('C123', '171.0033')?.displayLangTold).toBe(false);
  });

  // .prd/47 — the audio budget survives a restart; a malformed one loads as none.
  it('restores the audio budget and drops a malformed one', () => {
    const writer = new SessionRegistry();
    const sent = writer.createSession('U123', 'Tester', 'C123', '171.0041');
    sent.sessionId = 'session-audio';
    sent.nativeAudio = { sessionId: 'session-audio', bytes: 4096 };
    const bad = writer.createSession('U123', 'Tester', 'C123', '171.0042');
    bad.sessionId = 'session-bad';
    writer.saveSessions();
    const raw = JSON.parse(fs.readFileSync(`${TEST_DATA_DIR}/sessions.json`, 'utf8'));
    const list: any[] = Array.isArray(raw) ? raw : (raw.sessions ?? Object.values(raw));
    list.find((s: any) => s.threadTs === '171.0042').nativeAudio = { bytes: -1 };
    fs.writeFileSync(`${TEST_DATA_DIR}/sessions.json`, JSON.stringify(raw));

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C123', '171.0041')?.nativeAudio).toEqual({ sessionId: 'session-audio', bytes: 4096 });
    expect(reader.getSession('C123', '171.0042')?.nativeAudio).toBeUndefined();
  });

  it('restores bot-initiated thread metadata', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C123', '171.002');
    session.sessionId = 'session-2';
    session.threadModel = 'bot-initiated';
    session.threadRootTs = '777.888';

    writer.saveSessions();

    const reader = new SessionRegistry();
    const loaded = reader.loadSessions();
    const restored = reader.getSession('C123', '171.002');

    expect(loaded).toBe(1);
    expect(restored?.threadModel).toBe('bot-initiated');
    expect(restored?.threadRootTs).toBe('777.888');
  });

  it('persists goal-only sessions before the first Claude sessionId exists', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C_GOAL', '171.G1');
    session.goal = {
      goalId: 'goal-test',
      objective: 'ship the goal command',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      createdBy: 'U123',
      continuationCount: 0,
      maxContinuations: 10,
    };

    writer.saveSessions();

    const reader = new SessionRegistry();
    const loaded = reader.loadSessions();
    const restored = reader.getSession('C_GOAL', '171.G1');

    expect(loaded).toBe(1);
    expect(restored?.sessionId).toBeUndefined();
    expect(restored?.goal?.objective).toBe('ship the goal command');
    expect(restored?.goal?.status).toBe('active');
  });

  it('clears a stale pendingEval on load (process-local eval lease cannot survive restart)', () => {
    // pendingEval marks an in-flight, in-memory completion eval. If the
    // process crashes mid-eval, a persisted pendingEval would make every
    // future turn end short-circuit on `if (goal.pendingEval) return`,
    // permanently killing the goal loop. Load must drop it so the loop
    // resumes on the next turn.
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C_GOAL_PE', '171.G2');
    session.goal = {
      goalId: 'goal-test',
      objective: 'finish the migration',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      createdBy: 'U123',
      continuationCount: 2,
      maxContinuations: 10,
      evalAttemptCount: 1,
      pendingEval: { requestedAt: Date.now(), turnId: 'stuck-turn' },
    };
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_GOAL_PE', '171.G2');

    expect(restored?.goal?.objective).toBe('finish the migration');
    expect(restored?.goal?.status).toBe('active');
    expect(restored?.goal?.pendingEval).toBeUndefined();
    // Other loop state is preserved.
    expect(restored?.goal?.continuationCount).toBe(2);
  });

  it('backfills effort from user default on legacy sessions without effort field', () => {
    // Simulate a sessions.json written before the effort field existed. Without
    // backfill, the restored session would have effort=undefined and the handler
    // would fall through to the SDK internal default instead of the app's
    // DEFAULT_EFFORT ('xhigh'). See review finding on PR #527 (risk vector P3).
    const sessionsFile = `${TEST_DATA_DIR}/sessions.json`;
    fs.writeFileSync(
      sessionsFile,
      JSON.stringify(
        [
          {
            key: 'C-legacy-170.000',
            ownerId: 'U-legacy',
            userId: 'U-legacy',
            channelId: 'C-legacy',
            threadTs: '170.000',
            sessionId: 'legacy-session-1',
            isActive: true,
            lastActivity: new Date().toISOString(),
            state: 'MAIN',
            workflow: 'default',
            // effort deliberately omitted to mimic legacy payload
          },
        ],
        null,
        2,
      ),
    );

    const reader = new SessionRegistry();
    const loaded = reader.loadSessions();
    const restored = reader.getSession('C-legacy', '170.000');

    // Sanity: the session must actually be loaded (not filtered out by age).
    expect(loaded).toBe(1);
    expect(restored).toBeDefined();
    // DEFAULT_EFFORT is 'xhigh' per user-settings-store; user has no stored
    // effort override so legacy restore should backfill to that default.
    expect(restored?.effort).toBe('xhigh');
  });

  it('persists linkHistory and sequence for session resources', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C123', '171.003');
    session.sessionId = 'session-3';

    writer.setSessionLink('C123', '171.003', {
      url: 'https://jira.example/PROJ-100',
      type: 'issue',
      provider: 'jira',
      label: 'PROJ-100',
    });
    writer.setSessionLink('C123', '171.003', {
      url: 'https://jira.example/PROJ-101',
      type: 'issue',
      provider: 'jira',
      label: 'PROJ-101',
    });
    writer.setSessionLink('C123', '171.003', {
      url: 'https://github.com/org/repo/pull/55',
      type: 'pr',
      provider: 'github',
      label: 'PR #55',
    });
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const snapshot = reader.getSessionResourceSnapshot('C123', '171.003');

    expect(snapshot.issues).toHaveLength(2);
    expect(snapshot.prs).toHaveLength(1);
    expect(snapshot.active.issue?.url).toBe('https://jira.example/PROJ-101');
    expect(snapshot.active.pr?.url).toBe('https://github.com/org/repo/pull/55');
    expect(snapshot.sequence).toBeGreaterThan(0);
  });

  it('enforces optimistic sequence checks on updateSessionResources', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C123', '171.004');
    session.sessionId = 'session-4';

    const first = registry.updateSessionResources('C123', '171.004', {
      operations: [
        {
          action: 'add',
          resourceType: 'issue',
          link: {
            url: 'https://jira.example/PROJ-200',
            type: 'issue',
            provider: 'jira',
          },
        },
      ],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const stale = registry.updateSessionResources('C123', '171.004', {
      expectedSequence: 0,
      operations: [
        {
          action: 'set_active',
          resourceType: 'issue',
          url: 'https://jira.example/PROJ-200',
        },
      ],
    });

    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.reason).toBe('SEQUENCE_MISMATCH');
    expect(stale.sequenceMismatch?.actual).toBe(first.snapshot.sequence);
  });

  it('keeps active link cleared when set_active is called without url', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C123', '171.005');
    session.sessionId = 'session-5';

    const addResult = registry.updateSessionResources('C123', '171.005', {
      operations: [
        {
          action: 'add',
          resourceType: 'issue',
          link: {
            url: 'https://jira.example/PROJ-300',
            type: 'issue',
            provider: 'jira',
          },
        },
      ],
    });
    expect(addResult.ok).toBe(true);
    if (!addResult.ok) return;
    expect(addResult.snapshot.active.issue?.url).toBe('https://jira.example/PROJ-300');

    const clearResult = registry.updateSessionResources('C123', '171.005', {
      operations: [
        {
          action: 'set_active',
          resourceType: 'issue',
        },
      ],
    });

    expect(clearResult.ok).toBe(true);
    if (!clearResult.ok) return;
    expect(clearResult.snapshot.active.issue).toBeUndefined();

    const snapshot = registry.getSessionResourceSnapshot('C123', '171.005');
    expect(snapshot.active.issue).toBeUndefined();
  });

  // Session Recovery Fix: sessionWorkingDir must survive save/load
  // Without this, Claude SDK resumes in the wrong cwd → different project hash → "No conversation found"
  it('persists and restores sessionWorkingDir across save/load', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C123', '171.006');
    session.sessionId = 'session-6';
    session.sessionWorkingDir = '/tmp/U123/session_1711111111111_abc123';
    session.state = 'MAIN';

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C123', '171.006');

    expect(restored).toBeDefined();
    expect(restored!.sessionWorkingDir).toBe('/tmp/U123/session_1711111111111_abc123');
  });

  // Edge case: legacy session without sessionWorkingDir survives save/load
  it('legacy session without sessionWorkingDir loads with undefined', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C123', '171.007');
    session.sessionId = 'session-7';
    session.state = 'MAIN';
    // sessionWorkingDir intentionally NOT set (simulates pre-PR#77 session)

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C123', '171.007');

    expect(restored).toBeDefined();
    expect(restored!.sessionWorkingDir).toBeUndefined();
    // effectiveWorkingDir fallback: undefined || baseDir = baseDir
    const baseDir = '/tmp/U123';
    const effectiveDir = restored!.sessionWorkingDir || baseDir;
    expect(effectiveDir).toBe(baseDir);
  });

  // Edge case: multiple sessions with different sessionWorkingDirs
  it('preserves distinct sessionWorkingDir per session across save/load', () => {
    const writer = new SessionRegistry();

    const s1 = writer.createSession('U123', 'Tester', 'C123', '171.008');
    s1.sessionId = 'session-8a';
    s1.sessionWorkingDir = '/tmp/U123/session_aaa';
    s1.state = 'MAIN';

    const s2 = writer.createSession('U456', 'Tester2', 'C456', '171.009');
    s2.sessionId = 'session-8b';
    s2.sessionWorkingDir = '/tmp/U456/session_bbb';
    s2.state = 'MAIN';

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();

    const r1 = reader.getSession('C123', '171.008');
    const r2 = reader.getSession('C456', '171.009');

    expect(r1).toBeDefined();
    expect(r2).toBeDefined();
    expect(r1!.sessionWorkingDir).toBe('/tmp/U123/session_aaa');
    expect(r2!.sessionWorkingDir).toBe('/tmp/U456/session_bbb');
    // No cross-contamination
    expect(r1!.sessionWorkingDir).not.toBe(r2!.sessionWorkingDir);
  });

  // Edge case: backward compatibility — old JSON without sessionWorkingDir field
  it('loads old JSON format without sessionWorkingDir field gracefully', () => {
    // Write a JSON file manually without sessionWorkingDir
    const fs = require('fs');
    const oldFormatSessions = [
      {
        key: 'C123-171.010',
        ownerId: 'U123',
        ownerName: 'Tester',
        channelId: 'C123',
        threadTs: '171.010',
        sessionId: 'session-old',
        isActive: true,
        lastActivity: new Date().toISOString(),
        state: 'MAIN',
        workflow: 'default',
        // NO sessionWorkingDir field — simulates pre-fix JSON
      },
    ];
    fs.writeFileSync(
      require('path').join('/tmp/soma-work-session-registry-test', 'sessions.json'),
      JSON.stringify(oldFormatSessions, null, 2),
    );

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C123', '171.010');

    expect(restored).toBeDefined();
    expect(restored!.sessionWorkingDir).toBeUndefined();
    expect(restored!.sessionId).toBe('session-old');
  });

  it('updateSessionTitle overwrites existing title', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C123', '171.020');
    session.sessionId = 'session-title-1';
    session.title = 'Original Title';

    registry.updateSessionTitle('C123', '171.020', 'New Title');

    const updated = registry.getSession('C123', '171.020');
    expect(updated?.title).toBe('New Title');
  });

  it('updateSessionTitle works on session with no prior title', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C123', '171.021');
    session.sessionId = 'session-title-2';
    // No title set

    registry.updateSessionTitle('C123', '171.021', 'First Title');

    const updated = registry.getSession('C123', '171.021');
    expect(updated?.title).toBe('First Title');
  });

  // A model that read a voice transcript or an image writes this title, so it
  // is untrusted text headed for the Slack thread header and the dashboard.
  it('updateSessionTitle strips Slack control sequences (mentions, link markup)', () => {
    const registry = new SessionRegistry();
    registry.createSession('U123', 'Tester', 'C123', '171.022');

    registry.updateSessionTitle('C123', '171.022', '<!channel> 배포 <@U999> <https://x.io|가이드> 정리');

    expect(registry.getSession('C123', '171.022')?.title).toBe('배포 가이드 정리');
  });

  // Entities are decoded BEFORE stripping: an encoded mention must not come
  // out the other side as a live `<!channel>`.
  it('updateSessionTitle does not let an entity-encoded mention survive as a live one', () => {
    const registry = new SessionRegistry();
    registry.createSession('U123', 'Tester', 'C123', '171.024');

    registry.updateSessionTitle('C123', '171.024', '&lt;!channel&gt; 이미지 분석 &lt;@U999&gt;');

    const title = registry.getSession('C123', '171.024')?.title;
    expect(title).toBe('이미지 분석');
    expect(title).not.toContain('<!channel>');
  });

  it('updateSessionTitle keeps the old title when the new one sanitizes to nothing', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C123', '171.023');
    session.title = 'Keep Me';

    registry.updateSessionTitle('C123', '171.023', '<!here>  ');

    expect(registry.getSession('C123', '171.023')?.title).toBe('Keep Me');
  });

  describe('fillPlaceholderSessionTitle — fill-only write for intent titles', () => {
    it('replaces a host stand-in title and reports it applied', () => {
      const registry = new SessionRegistry();
      const session = registry.createSession('U123', 'Tester', 'C123', '171.030');
      session.title = 'New Session';

      const applied = registry.fillPlaceholderSessionTitle('C123', '171.030', '음성 지시 세션 제목 자동 갱신');

      expect(applied).toBe(true);
      expect(registry.getSession('C123', '171.030')?.title).toBe('음성 지시 세션 제목 자동 갱신');
    });

    it('refuses to overwrite a deliberate title and reports it skipped', () => {
      const registry = new SessionRegistry();
      const session = registry.createSession('U123', 'Tester', 'C123', '171.031');
      session.title = 'PR #42 merged: fix login';

      const applied = registry.fillPlaceholderSessionTitle('C123', '171.031', 'Something else');

      expect(applied).toBe(false);
      expect(registry.getSession('C123', '171.031')?.title).toBe('PR #42 merged: fix login');
    });

    it('sanitizes the filled title', () => {
      const registry = new SessionRegistry();
      const session = registry.createSession('U123', 'Tester', 'C123', '171.032');
      session.title = 'Session Reset';

      expect(registry.fillPlaceholderSessionTitle('C123', '171.032', '<!channel> 이미지 분석')).toBe(true);
      expect(registry.getSession('C123', '171.032')?.title).toBe('이미지 분석');
    });

    it('does nothing when the candidate sanitizes to empty', () => {
      const registry = new SessionRegistry();
      const session = registry.createSession('U123', 'Tester', 'C123', '171.033');
      session.title = 'New Session';

      expect(registry.fillPlaceholderSessionTitle('C123', '171.033', '<!here>')).toBe(false);
      expect(registry.getSession('C123', '171.033')?.title).toBe('New Session');
    });

    it('returns false for an unknown session', () => {
      const registry = new SessionRegistry();
      expect(registry.fillPlaceholderSessionTitle('C404', '1.0', 'Title')).toBe(false);
    });

    // A provisional title (cron job name) is a stand-in too: the first real
    // title replaces it and the provisional flag is cleared.
    it('replaces a provisional cron-job title and clears the flag', () => {
      const registry = new SessionRegistry();
      const session = registry.createSession('U123', 'Tester', 'C123', '171.034');
      session.title = 'nightly-report';
      session.titleProvisional = true;

      expect(registry.fillPlaceholderSessionTitle('C123', '171.034', '야간 리포트 실패 원인 분석')).toBe(true);
      expect(registry.getSession('C123', '171.034')?.title).toBe('야간 리포트 실패 원인 분석');
      expect(registry.getSession('C123', '171.034')?.titleProvisional).toBeUndefined();
    });
  });

  // Security: sessionWorkingDir with path traversal is dropped on load
  it('drops sessionWorkingDir with path traversal on load', () => {
    const fs = require('fs');
    const maliciousSessions = [
      {
        key: 'C123-171.011',
        ownerId: 'U123',
        ownerName: 'Tester',
        channelId: 'C123',
        threadTs: '171.011',
        sessionId: 'session-malicious',
        isActive: true,
        lastActivity: new Date().toISOString(),
        state: 'MAIN',
        workflow: 'default',
        sessionWorkingDir: '/tmp/../etc/passwd', // path traversal attempt
      },
    ];
    fs.writeFileSync(
      require('path').join('/tmp/soma-work-session-registry-test', 'sessions.json'),
      JSON.stringify(maliciousSessions, null, 2),
    );

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C123', '171.011');

    expect(restored).toBeDefined();
    expect(restored!.sessionWorkingDir).toBeUndefined(); // dropped by validation
  });

  it('clearSessionId resets file-access retry state', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_FA', '171.FA1');
    session.sessionId = 'session-fa';
    session.fileAccessRetryCount = 2;
    session.lastErrorContext = '파일 접근이 차단되었습니다: /tmp/blocked.png';
    session.errorRetryCount = 1;

    registry.clearSessionId('C_FA', '171.FA1');

    expect(session.sessionId).toBeUndefined();
    expect(session.fileAccessRetryCount).toBe(0);
    expect(session.lastErrorContext).toBeUndefined();
    expect(session.errorRetryCount).toBe(0);
  });

  it('#810 — a new model context (clearSessionId, resetSessionContext) is told the display language again', () => {
    const registry = new SessionRegistry();
    const a = registry.createSession('U123', 'Tester', 'C_DL', '171.DL1');
    a.sessionId = 'session-dl';
    a.displayLangTold = true;
    registry.clearSessionId('C_DL', '171.DL1');
    expect(a.sessionId).toBeUndefined();
    expect(a.displayLangTold).toBe(false);
    const b = registry.createSession('U123', 'Tester', 'C_DL', '171.DL2');
    b.sessionId = 'session-dl2';
    b.displayLangTold = true;
    registry.resetSessionContext('C_DL', '171.DL2');
    expect(b.sessionId).toBeUndefined();
    expect(b.displayLangTold).toBe(false);
  });

  it('resetSessionContext clears file-access retry state', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_FA', '171.FA2');
    session.sessionId = 'session-fa2';
    session.fileAccessRetryCount = 3;
    session.lastErrorContext = '차단된 파일';

    const result = registry.resetSessionContext('C_FA', '171.FA2');

    expect(result).toBe(true);
    expect(session.fileAccessRetryCount).toBe(0);
    expect(session.lastErrorContext).toBeUndefined();
  });

  it('resetSessionContext clears the active goal for the fresh logical session', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_GOAL_RESET', '171.GR1');
    session.sessionId = 'session-goal-reset';
    session.goal = {
      goalId: 'goal-test',
      objective: 'old objective',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U123',
      continuationCount: 0,
      maxContinuations: 10,
    };

    const result = registry.resetSessionContext('C_GOAL_RESET', '171.GR1');

    expect(result).toBe(true);
    expect(session.goal).toBeUndefined();
  });

  it('resetSessionContext clears a goal-only session even without a sessionId', () => {
    // Regression: `goal set <objective>` creates/updates `session.goal` BEFORE
    // the first Claude turn (so no sessionId yet) and the new saveSessions
    // path persists it. Without this guard, `/new` would return false and the
    // stale goal would leak into the next conversation in the same thread.
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_GOAL_ONLY', '171.GO1');
    session.goal = {
      goalId: 'goal-test',
      objective: 'pre-first-turn objective',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U123',
      continuationCount: 0,
      maxContinuations: 10,
    };
    expect(session.sessionId).toBeUndefined();

    const result = registry.resetSessionContext('C_GOAL_ONLY', '171.GO1');

    expect(result).toBe(true);
    expect(session.goal).toBeUndefined();
  });

  it('resetSessionContext is a no-op when there is no sessionId AND no goal', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_NOOP', '171.NO1');
    expect(session.sessionId).toBeUndefined();
    expect(session.goal).toBeUndefined();

    const result = registry.resetSessionContext('C_NOOP', '171.NO1');

    expect(result).toBe(false);
  });

  // === Issue #214: clearSessionId persists retry state cleanup to disk ===

  it('clearSessionId calls saveSessions to persist cleanup', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_PERSIST', '171.P1');
    session.sessionId = 'session-persist';
    session.fileAccessRetryCount = 2;
    session.errorRetryCount = 1;

    const saveSpy = vi.spyOn(registry as any, 'saveSessions');
    registry.clearSessionId('C_PERSIST', '171.P1');

    expect(saveSpy).toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  // === Issue #215: clearSessionId cancels pending retry timer ===

  it('clearSessionId cancels pendingRetryTimer', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_TIMER', '171.T1');
    session.sessionId = 'session-timer';
    const callback = vi.fn();
    session.pendingRetryTimer = setTimeout(callback, 60_000);
    session.pendingRetryDetail = { attempt: 1, maxAttempts: 3, reason: '429' };

    registry.clearSessionId('C_TIMER', '171.T1');

    expect(session.pendingRetryTimer).toBeUndefined();
    // The dashboard must not keep promising a resume whose timer is gone.
    expect(session.pendingRetryDetail).toBeUndefined();
  });

  it('resetSessionContext cancels pendingRetryTimer', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_TIMER', '171.T2');
    session.sessionId = 'session-timer2';
    const callback = vi.fn();
    session.pendingRetryTimer = setTimeout(callback, 60_000);
    session.pendingRetryDetail = { attempt: 1, maxAttempts: 3, reason: '429' };

    registry.resetSessionContext('C_TIMER', '171.T2');

    expect(session.pendingRetryTimer).toBeUndefined();
    expect(session.pendingRetryDetail).toBeUndefined();
  });

  it('resetSessionContext (`/new`, `/renew`) drops the error the old conversation stopped on, with the retry state', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_TURN_ERR', '171.R1');
    session.sessionId = 'session-r1';
    session.lastTurnError = { text: 'rate limit exceeded', at: 1 };

    registry.resetSessionContext('C_TURN_ERR', '171.R1');

    expect(session.lastTurnError).toBeUndefined();
  });

  it('clearSessionId keeps it: the error path clears the SDK session right after recording the error', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U123', 'Tester', 'C_TURN_ERR', '171.R2');
    session.sessionId = 'session-r2';
    session.lastTurnError = { text: 'Could not process image', at: 1 };

    registry.clearSessionId('C_TURN_ERR', '171.R2');

    expect(session.lastTurnError).toEqual({ text: 'Could not process image', at: 1 });
  });

  it('pendingRetryDetail travels with the persisted retry marker (#351) and is dropped without it', () => {
    const writer = new SessionRegistry();
    const kept = writer.createSession('U123', 'Tester', 'C_TIMER', '171.T3');
    kept.sessionId = 'session-timer3';
    kept.pendingRetryAt = Date.now() + 60_000;
    kept.pendingRetrySessionId = 'session-timer3';
    kept.pendingRetryDetail = { attempt: 1, maxAttempts: 3, reason: '429' };
    const orphan = writer.createSession('U123', 'Tester', 'C_TIMER', '171.T4');
    orphan.sessionId = 'session-timer4';
    orphan.pendingRetryDetail = { attempt: 2, maxAttempts: 3, reason: 'stale' };
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C_TIMER', '171.T3')?.pendingRetryDetail).toEqual({
      attempt: 1,
      maxAttempts: 3,
      reason: '429',
    });
    // No marker → no detail (a card never shows a reason for a retry that is not armed).
    expect(reader.getSession('C_TIMER', '171.T4')?.pendingRetryDetail).toBeUndefined();
  });

  it('… with the requests that never reached the CLI, as they were; what is none is dropped', () => {
    const file = { id: 'F1', name: 'a.txt', mimetype: 'text/plain', filetype: 'text', size: 1 };
    const files = [{ ...file, url_private: 'https://x/1', url_private_download: 'https://x/1d' }];
    const good = [
      { text: 'count the open PRs', user: 'U123', cronJobId: 'j1' },
      { text: '이 로그 봐줘', user: 'U_ADMIN', files, actorUnknown: true as const },
    ];
    const save = (undelivered: unknown) => {
      const writer = new SessionRegistry();
      const session = writer.createSession('U123', 'Tester', 'C_TIMER', '171.T5');
      session.sessionId = 'session-timer5';
      session.pendingRetryAt = Date.now() + 60_000;
      session.pendingRetrySessionId = 'session-timer5';
      session.pendingRetryDetail = { attempt: 1, undelivered } as any;
      writer.saveSessions();
      const reader = new SessionRegistry();
      reader.loadSessions();
      return reader.getSession('C_TIMER', '171.T5')?.pendingRetryDetail?.undelivered;
    };
    expect(save(good)).toEqual(good);
    const odd = [
      null,
      'x',
      { text: '', user: 'U1' },
      { text: 'no speaker' },
      { ...good[1], files: [{ ...files[0], url_private_download: '' }] },
      { ...good[1], files: [{ ...files[0], size: 'big' }] },
      { ...good[1], files: 'a.txt' },
      { ...good[1], actorUnknown: false },
      { ...good[1], cronJobId: 7 },
    ];
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(save([...odd, good[0]])).toEqual([good[0]]);
    const said = warn.mock.calls.filter(([line]: unknown[]) => String(line).includes('undelivered'));
    expect(said).toEqual([[expect.any(String), { sessionKey: expect.any(String), dropped: odd.length }]]);
    warn.mockRestore();
    expect(save('x')).toBeUndefined();
  });

  // The error the last turn ended on outlives its retries (nothing is armed once they ran out), so it is persisted on
  // its own — the work queue host reads it to say why a lane run stopped.
  it('lastTurnError survives a restart without a retry marker', () => {
    const writer = new SessionRegistry();
    const spent = writer.createSession('U123', 'Tester', 'C_TURN_ERR', '171.E1');
    spent.sessionId = 'session-e1';
    spent.lastTurnError = { text: 'API Error: Request rejected (429) · example', at: 1_700_000_000_000 };
    const clean = writer.createSession('U123', 'Tester', 'C_TURN_ERR', '171.E2');
    clean.sessionId = 'session-e2';
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C_TURN_ERR', '171.E1')?.lastTurnError).toEqual({
      text: 'API Error: Request rejected (429) · example',
      at: 1_700_000_000_000,
    });
    expect(reader.getSession('C_TURN_ERR', '171.E2')?.lastTurnError).toBeUndefined();
  });

  it('a session saved before lastTurnError, waiting on a retry armed for its run, loads with that retry’s reason as it (masked)', () => {
    const writer = new SessionRegistry();
    for (const threadTs of ['171.L1', '171.L2', '171.L3', '171.L4']) {
      writer.createSession('U123', 'Tester', 'C_LEGACY', threadTs).sessionId = `session-${threadTs}`;
    }
    writer.saveSessions();
    const file = `${TEST_DATA_DIR}/sessions.json`;
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8')) as Array<Record<string, unknown>>;
    const dueAt = Date.now() + 3 * 60 * 60_000;
    for (const s of saved) {
      delete s.lastTurnError;
      s.pendingRetryAt = dueAt;
      s.pendingRetrySessionId = s.sessionId;
      s.pendingRetryDetail = { attempt: 1, maxAttempts: 3, reason: 'API Error: 401 token=abc123def456 rejected' };
    }
    // L2: a marker an earlier run left. L3: already carries its own lastTurnError. L4: no reason.
    const at = (ts: string) => saved.find((s) => s.threadTs === ts) as Record<string, unknown>;
    at('171.L2').pendingRetrySessionId = 'session-earlier';
    at('171.L3').lastTurnError = { text: 'error_max_turns: Reached maximum number of turns (8)', at: 5 };
    at('171.L4').pendingRetryDetail = { attempt: 1, maxAttempts: 3 };
    fs.writeFileSync(file, JSON.stringify(saved));

    const before = Date.now();
    const reader = new SessionRegistry();
    reader.loadSessions();
    const l1 = reader.getSession('C_LEGACY', '171.L1');
    expect(l1?.lastTurnError).toEqual({ text: 'API Error: 401 [REDACTED] rejected', at: expect.any(Number) });
    expect(l1?.lastTurnError?.at).toBeGreaterThanOrEqual(before);
    expect(reader.getSession('C_LEGACY', '171.L2')?.lastTurnError).toBeUndefined();
    expect(reader.getSession('C_LEGACY', '171.L3')?.lastTurnError).toEqual({
      text: 'error_max_turns: Reached maximum number of turns (8)',
      at: 5,
    });
    expect(reader.getSession('C_LEGACY', '171.L4')?.lastTurnError).toBeUndefined();
  });

  it('a session whose turn completed while its retry stays armed reloads with no lastTurnError — the outrun retry’s reason does not come back', () => {
    const writer = new SessionRegistry();
    const outran = writer.createSession('U123', 'Tester', 'C_OUTRAN', '171.U1');
    outran.sessionId = 'session-u1';
    // A person's turn ran during the backoff and completed: it cleared lastTurnError, the retry stays armed.
    const dueAt = Date.now() + 3 * 60 * 60_000;
    outran.pendingRetryAt = dueAt;
    outran.pendingRetrySessionId = 'session-u1';
    outran.pendingRetryDetail = { attempt: 1, maxAttempts: 3, reason: 'API Error: Request rejected (429) · example' };
    outran.lastTurnError = undefined;
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_OUTRAN', '171.U1');
    expect(restored?.pendingRetryAt).toBe(dueAt);
    expect(restored?.lastTurnError).toBeUndefined();
  });

  it('a legacy retry reason cut before it was masked (its credential’s closing quote cut off) loads masked — and the host stamps and tells it masked', () => {
    // What retryReasonLine kept before it masked: the first line, cut at 200 with an ellipsis.
    const oldCut = (line: string) => `${line.slice(0, 199)}…`;
    const SECRET = `q1w2e3r4${'Zx9'.repeat(80)}`;
    const cases: Record<string, { reason: string; masked: string }> = {
      '171.K1': {
        reason: oldCut(`upstream rejected the call: {"api_key": "${SECRET}"}`),
        masked: 'upstream rejected the call: {"api_key": "[REDACTED]"',
      },
      '171.K2': {
        reason: oldCut(`upstream rejected the call: {"password": "it's-${SECRET}"}`),
        masked: 'upstream rejected the call: {"password": "[REDACTED]"',
      },
    };
    for (const { reason } of Object.values(cases)) {
      expect(reason).toContain('q1w2e3r4');
      expect(reason).not.toContain('"}');
    }
    const writer = new SessionRegistry();
    for (const threadTs of Object.keys(cases)) {
      writer.createSession('U123', 'Tester', 'C_LEGACY_CUT', threadTs).sessionId = `session-${threadTs}`;
    }
    writer.saveSessions();
    const file = `${TEST_DATA_DIR}/sessions.json`;
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8')) as Array<Record<string, unknown>>;
    const dueAt = Date.now() + 3 * 60 * 60_000;
    for (const s of saved) {
      delete s.lastTurnError;
      s.activityState = 'idle';
      s.pendingRetryAt = dueAt;
      s.pendingRetrySessionId = s.sessionId;
      s.pendingRetryDetail = { attempt: 1, maxAttempts: 3, reason: cases[s.threadTs as string].reason };
    }
    fs.writeFileSync(file, JSON.stringify(saved));

    const reader = new SessionRegistry();
    reader.loadSessions();
    for (const [threadTs, { masked }] of Object.entries(cases)) {
      const session = reader.getSession('C_LEGACY_CUT', threadTs);
      expect(session?.lastTurnError?.text).toBe(masked);
      // The host reads it as src/index.ts does: stamped on the running entry, then the idle turn given back.
      const clock = { now: Date.now() };
      const start = clock.now;
      const store = new MemoryWorkQueueStore();
      const holder = { user: 'U123', channel: 'C_LEGACY_CUT', threadTs };
      store.mutate((l) => enterQueue(l, { queue: 'qa-staging', keys: ['ABC-1'], holder }, start));
      const posts: string[] = [];
      const host = new WorkQueueHost({
        store,
        probe: () => ({
          exists: true,
          activity: 'idle',
          activityChangedAt: start,
          lastError: holderErrorOf(session, clock.now),
        }),
        deliver: () => undefined,
        post: async (_holder, text) => {
          posts.push(text);
        },
        now: () => clock.now,
      });
      host.sweep();
      expect(store.read().entries[0].holderError?.text).toBe(masked);
      const stamped = JSON.stringify(store.read());
      clock.now += WORK_QUEUE_IDLE_GRACE_MS;
      host.sweep();
      expect(store.read().records.slice(-1)[0]).toMatchObject({ reason: 'holder-idle', detail: masked });
      expect(posts).toHaveLength(1);
      expect(posts[0]).toContain(`마지막 오류: \`${masked}\``);
      for (const text of [JSON.stringify(session?.lastTurnError), stamped, JSON.stringify(store.read()), ...posts]) {
        expect(text).not.toContain('q1w2e3r4');
        expect(text).not.toContain('Zx9Zx9');
      }
    }
  });

  it('an odd stored lastTurnError reads as none, and the session still loads', () => {
    const odd: Record<string, unknown> = {
      '171.O1': 'rate limit exceeded',
      '171.O2': { text: '   ', at: 1 },
      '171.O3': { text: 'rate limit exceeded', at: 'later' },
      '171.O4': { text: 42, at: 1 },
      '171.O5': { at: 1 },
      '171.O6': { text: 'rate limit exceeded', at: Number.POSITIVE_INFINITY },
    };
    const writer = new SessionRegistry();
    for (const threadTs of Object.keys(odd)) {
      writer.createSession('U123', 'Tester', 'C_TURN_ODD', threadTs).sessionId = `session-${threadTs}`;
    }
    writer.saveSessions();
    const file = `${TEST_DATA_DIR}/sessions.json`;
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8')) as Array<Record<string, unknown>>;
    for (const s of saved) s.lastTurnError = odd[s.threadTs as string];
    fs.writeFileSync(file, JSON.stringify(saved));

    const reader = new SessionRegistry();
    reader.loadSessions();
    for (const threadTs of Object.keys(odd)) {
      const restored = reader.getSession('C_TURN_ODD', threadTs);
      expect(restored?.sessionId).toBe(`session-${threadTs}`);
      expect(restored?.lastTurnError).toBeUndefined();
    }
  });

  // === Issue #391: Preserve activityState on restart ===

  it('preserves working activityState across save/load', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C391', '171.391a');
    session.sessionId = 'session-391a';
    session.activityState = 'working';
    session.state = 'MAIN';

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C391', '171.391a');

    expect(restored).toBeDefined();
    expect(restored!.activityState).toBe('working');
  });

  it('preserves waiting activityState across save/load', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C391', '171.391b');
    session.sessionId = 'session-391b';
    session.activityState = 'waiting';
    // Waiting on an open question (.prd/39 D3: the load keeps waiting only while the question is open).
    session.actionPanel = {
      waitingForChoice: true,
      pendingQuestion: { type: 'user_choice', question: 'q?', choices: [] },
    } as any;
    session.state = 'MAIN';

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C391', '171.391b');

    expect(restored).toBeDefined();
    expect(restored!.activityState).toBe('waiting');
  });

  it('defaults to idle when activityState is missing from serialized data', () => {
    const fs = require('fs');
    const path = require('path');
    const sessionsData = [
      {
        key: 'C391-171.391c',
        ownerId: 'U123',
        ownerName: 'Tester',
        channelId: 'C391',
        threadTs: '171.391c',
        sessionId: 'session-391c',
        isActive: true,
        lastActivity: new Date().toISOString(),
        state: 'MAIN',
        // NO activityState field — legacy format
      },
    ];
    fs.writeFileSync(path.join(TEST_DATA_DIR, 'sessions.json'), JSON.stringify(sessionsData));

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C391', '171.391c');

    expect(restored).toBeDefined();
    expect(restored!.activityState).toBe('idle');
  });

  it('crash recovery still detects working sessions after activityState preservation', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C391', '171.391d');
    session.sessionId = 'session-391d';
    session.activityState = 'working';
    session.state = 'MAIN';

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();

    const recovered = reader.getCrashRecoveredSessions();
    expect(recovered.length).toBe(1);
    expect(recovered[0].activityState).toBe('working');
    expect(recovered[0].sessionKey).toBe('work:C391:171.391d');
  });
});

describe('SessionRegistry session-scoped dangerous-rule overrides', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  it('records a single disabled rule per session', () => {
    const reg = new SessionRegistry();
    reg.createSession('U1', 'Tester', 'C1', '171.100');
    const key = reg.getSessionKey('C1', '171.100');

    expect(reg.isDangerousRuleDisabled(key, 'kill')).toBe(false);
    reg.disableDangerousRules(key, ['kill']);
    expect(reg.isDangerousRuleDisabled(key, 'kill')).toBe(true);
    expect(reg.isDangerousRuleDisabled(key, 'reboot')).toBe(false);
    expect(reg.listDisabledDangerousRules(key)).toEqual(['kill']);
  });

  it('batch-disables multiple rules atomically', () => {
    const reg = new SessionRegistry();
    reg.createSession('U1', 'Tester', 'C2', '171.101');
    const key = reg.getSessionKey('C2', '171.101');

    reg.disableDangerousRules(key, ['kill', 'rm-recursive', 'rm-force']);
    expect(reg.isDangerousRuleDisabled(key, 'kill')).toBe(true);
    expect(reg.isDangerousRuleDisabled(key, 'rm-recursive')).toBe(true);
    expect(reg.isDangerousRuleDisabled(key, 'rm-force')).toBe(true);
    expect(reg.listDisabledDangerousRules(key).sort()).toEqual(['kill', 'rm-force', 'rm-recursive']);
  });

  it('disable is idempotent (same rule twice = one entry)', () => {
    const reg = new SessionRegistry();
    reg.createSession('U1', 'Tester', 'C3', '171.102');
    const key = reg.getSessionKey('C3', '171.102');

    reg.disableDangerousRules(key, ['kill']);
    reg.disableDangerousRules(key, ['kill']);
    expect(reg.listDisabledDangerousRules(key)).toEqual(['kill']);
  });

  it('disables are isolated between sessions', () => {
    const reg = new SessionRegistry();
    reg.createSession('U1', 'Tester', 'C4', '171.103');
    reg.createSession('U1', 'Tester', 'C4', '171.104');
    const keyA = reg.getSessionKey('C4', '171.103');
    const keyB = reg.getSessionKey('C4', '171.104');

    reg.disableDangerousRules(keyA, ['kill']);
    expect(reg.isDangerousRuleDisabled(keyA, 'kill')).toBe(true);
    expect(reg.isDangerousRuleDisabled(keyB, 'kill')).toBe(false);
  });

  it('no-op on unknown session key (safe side — still returns false)', () => {
    const reg = new SessionRegistry();
    reg.disableDangerousRules('C-unknown-171.999', ['kill']);
    expect(reg.isDangerousRuleDisabled('C-unknown-171.999', 'kill')).toBe(false);
    expect(reg.listDisabledDangerousRules('C-unknown-171.999')).toEqual([]);
  });

  it('disabledDangerousRules is NOT persisted across save/load (in-memory only)', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U1', 'Tester', 'C5', '171.105');
    // saveSessions() only serialises sessions with a sessionId — set one so the
    // persistence path actually runs (otherwise we'd be testing nothing).
    session.sessionId = 'session-rule-disable-roundtrip';
    const key = writer.getSessionKey('C5', '171.105');
    writer.disableDangerousRules(key, ['kill']);
    writer.disableDangerousRules(key, ['reboot']);

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.isDangerousRuleDisabled(key, 'kill')).toBe(false);
    expect(reader.isDangerousRuleDisabled(key, 'reboot')).toBe(false);
    expect(reader.listDisabledDangerousRules(key)).toEqual([]);
  });
});

// --- Issue #656: coerceToAvailableModel on deserialize ---

describe('SessionRegistry deserialize — model coerce', () => {
  const SESSIONS_FILE = `${TEST_DATA_DIR}/sessions.json`;

  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  function writeSessionsFile(sessions: Array<Record<string, unknown>>): void {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2), 'utf8');
  }

  it('passes known [1m] model id through unchanged', () => {
    const now = new Date().toISOString();
    writeSessionsFile([
      {
        key: 'C1-t1',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C1',
        threadTs: 't1',
        sessionId: 's1',
        isActive: true,
        lastActivity: now,
        model: 'claude-opus-4-7[1m]',
        state: 'MAIN',
        workflow: 'default',
      },
    ]);

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C1', 't1');
    expect(restored?.model).toBe('claude-opus-4-7[1m]');
  });

  it('lowercases uppercase [1M] on restore', () => {
    const now = new Date().toISOString();
    writeSessionsFile([
      {
        key: 'C1-t2',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C1',
        threadTs: 't2',
        sessionId: 's2',
        isActive: true,
        lastActivity: now,
        model: 'claude-opus-4-7[1M]',
        state: 'MAIN',
        workflow: 'default',
      },
    ]);

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C1', 't2');
    expect(restored?.model).toBe('claude-opus-4-7[1m]');
  });

  it('preserves legacy sonnet-4-6 (not force-migrated to DEFAULT)', () => {
    // Regression guard for PR #652-style silent drop: sonnet users stay on sonnet.
    const now = new Date().toISOString();
    writeSessionsFile([
      {
        key: 'C1-t3',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C1',
        threadTs: 't3',
        sessionId: 's3',
        isActive: true,
        lastActivity: now,
        model: 'claude-sonnet-4-6',
        state: 'MAIN',
        workflow: 'default',
      },
    ]);

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C1', 't3');
    expect(restored?.model).toBe('claude-sonnet-4-6');
  });

  it('coerces unknown model ids to DEFAULT_MODEL', () => {
    const now = new Date().toISOString();
    writeSessionsFile([
      {
        key: 'C1-t4',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C1',
        threadTs: 't4',
        sessionId: 's4',
        isActive: true,
        lastActivity: now,
        model: 'gpt-99-turbo',
        state: 'MAIN',
        workflow: 'default',
      },
    ]);

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C1', 't4');
    expect(restored?.model).toBe(DEFAULT_MODEL);
    expect(restored?.model).toBe('claude-opus-5-6[1m]'); // opus since 2026-11-19 (Opus 5.6 since 2026-12-22)
  });

  it('coerces a session on the retired gpt-5.5 to DEFAULT_MODEL (opus, 2026-11-19)', () => {
    const now = new Date().toISOString();
    writeSessionsFile([
      {
        key: 'C1-t6',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C1',
        threadTs: 't6',
        sessionId: 's6',
        isActive: true,
        lastActivity: now,
        model: 'gpt-5.5',
        state: 'MAIN',
        workflow: 'default',
      },
    ]);

    const reader = new SessionRegistry();
    reader.loadSessions();
    expect(reader.getSession('C1', 't6')?.model).toBe(DEFAULT_MODEL);
  });

  it('coerces a session on a gemini model to DEFAULT_MODEL even while the catalog lists it (2026-11-21)', () => {
    // llmux refuses every Claude Code request routed to its gemini group, so a
    // restored gemini session could only fail its next turn.
    modelCatalog.__testSeed([
      { id: 'gemini-4-argon[1m]', aliases: ['argon'], name: 'Gemini 4 Argon', efforts: [], group: 'gemini' },
    ]);
    try {
      const now = new Date().toISOString();
      writeSessionsFile([
        {
          key: 'C1-t7',
          ownerId: 'U1',
          userId: 'U1',
          channelId: 'C1',
          threadTs: 't7',
          sessionId: 's7',
          isActive: true,
          lastActivity: now,
          model: 'gemini-4-argon[1m]',
          state: 'MAIN',
          workflow: 'default',
        },
      ]);

      const reader = new SessionRegistry();
      reader.loadSessions();
      expect(reader.getSession('C1', 't7')?.model).toBe(DEFAULT_MODEL);
    } finally {
      modelCatalog.__testReset();
    }
  });

  it('preserves undefined when session was saved without a model', () => {
    // Behavior parity guard: before coerce was added, undefined model stayed
    // undefined. We explicitly preserve that so the downstream "no model yet"
    // code paths are unchanged.
    const now = new Date().toISOString();
    writeSessionsFile([
      {
        key: 'C1-t5',
        ownerId: 'U1',
        userId: 'U1',
        channelId: 'C1',
        threadTs: 't5',
        sessionId: 's5',
        isActive: true,
        lastActivity: now,
        state: 'MAIN',
        workflow: 'default',
        // No model field.
      },
    ]);

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C1', 't5');
    expect(restored).toBeDefined();
    expect(restored?.model).toBeUndefined();
  });
});

describe('persistAndBroadcast', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  it('calls saveSessions + broadcast callback exactly once', () => {
    const registry = new SessionRegistry();
    const savesSpy = vi.spyOn(registry, 'saveSessions');
    const broadcasts: number[] = [];
    registry.setActivityStateChangeCallback(() => broadcasts.push(Date.now()));
    registry.persistAndBroadcast('chan:thr');
    expect(savesSpy).toHaveBeenCalledTimes(1);
    expect(broadcasts.length).toBe(1);
  });

  it('swallows broadcast callback errors and still saves', () => {
    const registry = new SessionRegistry();
    const savesSpy = vi.spyOn(registry, 'saveSessions');
    registry.setActivityStateChangeCallback(() => {
      throw new Error('broadcast boom');
    });
    expect(() => registry.persistAndBroadcast('chan:thr')).not.toThrow();
    expect(savesSpy).toHaveBeenCalledTimes(1);
  });
});

describe('setOnIdleAfterDrainHook — goal ralph-loop entry point', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  it('fires the installed hook AFTER cron drain on idle (drain order honored)', () => {
    const registry = new SessionRegistry();
    registry.createSession('U-z', 'Z', 'C-G', 't-G');
    const sessionKey = registry.getSessionKey('C-G', 't-G');
    const order: string[] = [];
    registry.registerOnIdle(sessionKey, () => order.push('cron-drain'));
    registry.setOnIdleAfterDrainHook((sk) => order.push(`goal-hook:${sk}`));
    registry.setActivityState('C-G', 't-G', 'working');
    registry.setActivityState('C-G', 't-G', 'idle');
    expect(order).toEqual(['cron-drain', `goal-hook:${sessionKey}`]);
  });

  it('does not fire the goal hook on non-idle transitions', () => {
    const registry = new SessionRegistry();
    registry.createSession('U-z', 'Z', 'C-G', 't-G');
    const hook = vi.fn();
    registry.setOnIdleAfterDrainHook(hook);
    registry.setActivityState('C-G', 't-G', 'working');
    registry.setActivityState('C-G', 't-G', 'waiting');
    expect(hook).not.toHaveBeenCalled();
  });

  // #1292 — a queued cron fire runs while the session waits on its user; the goal loop still waits for the answer.
  it('drains queued cron fires on waiting without firing the goal hook', () => {
    const registry = new SessionRegistry();
    registry.createSession('U-z', 'Z', 'C-G', 't-G');
    const sessionKey = registry.getSessionKey('C-G', 't-G');
    const order: string[] = [];
    registry.registerOnIdle(sessionKey, () => order.push('cron-drain'));
    registry.setOnIdleAfterDrainHook((sk) => order.push(`goal-hook:${sk}`));
    registry.setActivityState('C-G', 't-G', 'working');
    registry.setActivityState('C-G', 't-G', 'waiting');
    expect(order).toEqual(['cron-drain']);
  });

  it('swallows goal-hook errors without breaking the activity-state machine', () => {
    const registry = new SessionRegistry();
    registry.createSession('U-z', 'Z', 'C-G', 't-G');
    registry.setOnIdleAfterDrainHook(() => {
      throw new Error('goal-hook boom');
    });
    expect(() => {
      registry.setActivityState('C-G', 't-G', 'working');
      registry.setActivityState('C-G', 't-G', 'idle');
    }).not.toThrow();
    expect(registry.getSession('C-G', 't-G')?.activityState).toBe('idle');
  });

  it('uninstalling the hook (undefined) stops further fires', () => {
    const registry = new SessionRegistry();
    registry.createSession('U-z', 'Z', 'C-G', 't-G');
    const hook = vi.fn();
    registry.setOnIdleAfterDrainHook(hook);
    registry.setActivityState('C-G', 't-G', 'working');
    registry.setActivityState('C-G', 't-G', 'idle');
    expect(hook).toHaveBeenCalledTimes(1);
    registry.setOnIdleAfterDrainHook(undefined);
    registry.setActivityState('C-G', 't-G', 'working');
    registry.setActivityState('C-G', 't-G', 'idle');
    expect(hook).toHaveBeenCalledTimes(1);
  });
});

describe('migrateLegacyGoal on loadSessions', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  it('backfills continuationCount / maxContinuations on pre-followup persisted goals', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U_X', 'X', 'C_LEG', 't_LEG');
    // Cast — we intentionally write a legacy-shaped goal (no
    // continuationCount/maxContinuations) and assert the migrator
    // backfills them on reload.
    (session as any).goal = {
      objective: 'legacy objective',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U_X',
    };
    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_LEG', 't_LEG');
    expect(restored?.goal?.continuationCount).toBe(0);
    expect(restored?.goal?.maxContinuations).toBeGreaterThan(0);
  });
});

describe('invalidateSystemPromptForUser', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true });
    }
  });

  it('clears systemPrompt only on sessions owned by the target user', () => {
    const registry = new SessionRegistry();
    const mine1 = registry.createSession('U-alice', 'alice', 'C1', 't1');
    mine1.systemPrompt = 'cached-1';
    const mine2 = registry.createSession('U-alice', 'alice', 'C2', 't2');
    mine2.systemPrompt = 'cached-2';
    const theirs = registry.createSession('U-bob', 'bob', 'C3', 't3');
    theirs.systemPrompt = 'cached-bob';

    const count = registry.invalidateSystemPromptForUser('U-alice');
    expect(count).toBe(2);
    expect(mine1.systemPrompt).toBeUndefined();
    expect(mine2.systemPrompt).toBeUndefined();
    // Other-user sessions untouched.
    expect(theirs.systemPrompt).toBe('cached-bob');
  });

  it('returns 0 for an unknown userId or empty string (no-op)', () => {
    const registry = new SessionRegistry();
    const s = registry.createSession('U-alice', 'alice', 'C1', 't1');
    s.systemPrompt = 'cached';

    expect(registry.invalidateSystemPromptForUser('U-ghost')).toBe(0);
    expect(registry.invalidateSystemPromptForUser('')).toBe(0);
    expect(s.systemPrompt).toBe('cached');
  });
});

describe('invalidateSystemPromptWhere (SSOT 2026-10-23 T4)', () => {
  it('clears the cached prompt of the sessions the predicate picks (a project memory change)', () => {
    const registry = new SessionRegistry();
    const inRepoChannel = registry.createSession('U-a', 'a', 'C_REPO', 't1');
    inRepoChannel.systemPrompt = 'cached-1';
    const elsewhere = registry.createSession('U-b', 'b', 'C_OTHER', 't2');
    elsewhere.systemPrompt = 'cached-2';
    const count = registry.invalidateSystemPromptWhere((s) => s.channelId === 'C_REPO');
    expect(count).toBe(1);
    expect(inRepoChannel.systemPrompt).toBeUndefined();
    expect(elsewhere.systemPrompt).toBe('cached-2');
  });
});

describe('SessionRegistry per-goal time attribution (T3)', () => {
  it('credits the leg-owner goal, not a goal promoted mid-turn (codex blocking #2)', () => {
    const registry = new SessionRegistry();
    const session = registry.createSession('U1', 'Tester', 'C_LEG', 't1');
    session.goal = {
      goalId: 'g1',
      objective: 'first',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      createdBy: 'U1',
      continuationCount: 0,
      maxContinuations: 10,
    } as never;

    // Leg starts while g1 is active → owner captured.
    registry.beginTurn(session, 1000);
    expect(session.activeLegGoalId).toBe('g1');

    // Mid-turn the goal completes and the next queued goal is promoted.
    (session.goal as { status: string }).status = 'complete';
    session.goalHistory = [session.goal as never];
    session.goal = {
      goalId: 'g2',
      objective: 'second',
      status: 'active',
      createdAt: 2,
      updatedAt: 2,
      createdBy: 'U1',
      continuationCount: 0,
      maxContinuations: 10,
    } as never;

    // Leg closes — the 5s must credit g1 (the owner), NOT the promoted g2.
    registry.endTurn(session, 6000);

    const g1 = session.goalHistory.find((g) => g.goalId === 'g1') as { activeMsUsed?: number };
    expect(g1.activeMsUsed).toBe(5000);
    expect((session.goal as { activeMsUsed?: number }).activeMsUsed ?? 0).toBe(0);
  });

  it('persists the paused goals across a restart — even with no goal running and no SDK session yet (SSOT 2026-11-06)', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C_GP', '171.GP1');
    expect(session.sessionId).toBeUndefined();
    session.goalPaused = [
      {
        goalId: 'p1',
        objective: 'held',
        status: 'paused',
        createdAt: 1,
        updatedAt: 1,
        createdBy: 'U123',
        continuationCount: 3,
        maxContinuations: 10,
        evalAttemptCount: 0,
      },
    ];

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_GP', '171.GP1');
    expect(restored?.goal).toBeUndefined();
    expect(restored?.goalPaused).toEqual([
      expect.objectContaining({ goalId: 'p1', status: 'paused', continuationCount: 3 }),
    ]);
  });

  it('persists an autoCompactTokens override across a restart', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C_AC', '171.AC1');
    session.sessionId = 'session-ac-1';
    session.model = 'claude-opus-5[1m]';
    session.autoCompactTokens = 400_000;

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_AC', '171.AC1');

    expect(restored?.autoCompactTokens).toBe(400_000);
  });

  it('persists an override set BEFORE the first SDK sessionId exists', () => {
    // Save eligibility must not drop a pre-first-turn override — the user set
    // it, so it has to survive a crash the same way `goal` does.
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C_AC', '171.AC2');
    expect(session.sessionId).toBeUndefined();
    session.autoCompactTokens = 250_000;

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_AC', '171.AC2');

    expect(restored?.autoCompactTokens).toBe(250_000);
  });

  it('restores a cleared override as absent, not as a stale number', () => {
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C_AC', '171.AC3');
    session.sessionId = 'session-ac-3';
    session.autoCompactTokens = null;

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_AC', '171.AC3');

    expect(restored?.autoCompactTokens ?? null).toBeNull();
  });

  it('loads an active session model verbatim — the user-default Opus migration does not touch it', () => {
    // `migrateOpusDefaultModel` rewrites USER DEFAULTS only. An active session
    // pinned to an older Opus must resume on exactly that model.
    const writer = new SessionRegistry();
    const session = writer.createSession('U123', 'Tester', 'C_AC', '171.AC4');
    session.sessionId = 'session-ac-4';
    session.model = 'claude-opus-4-6';

    writer.saveSessions();

    const reader = new SessionRegistry();
    reader.loadSessions();
    const restored = reader.getSession('C_AC', '171.AC4');

    expect(restored?.model).toBe('claude-opus-4-6');
  });
});
