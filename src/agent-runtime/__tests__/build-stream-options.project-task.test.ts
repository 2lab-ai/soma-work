/**
 * What a project's task is started with, and what it is kept from: the project's goal, instructions and memory instead
 * of its owner's personal memory, in the prompt, the model commands, the file tools and the shell. Real vault, real
 * memory stores, real prompt builder and real model-command server over the test's own data directory.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { memoryFile, projectVaultDir } from '@soma/process-shared/projects/memory.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeHandler } from '../../claude-handler';
import { DATA_DIR } from '../../env-paths';
import { hierarchicalMemoryStore } from '../../hierarchical-memory';
import { createInternalMcpServer, internalServerSettings } from '../../internal-mcp-servers';
import { type McpConfig, McpConfigBuilder, type SlackContext } from '../../mcp-config-builder';
import { getProjectMemoryStore } from '../../project-memory-store';
import { ProjectTurnRefusedError } from '../../projects/turn';
import { type Project, type ProjectPatch, projectVault, setProjectVault } from '../../projects/vault';
import { PromptBuilder } from '../../prompt-builder';
import type { ConversationSession } from '../../types';
import { addMemory } from '../../user-memory-store';
import { userSettingsStore } from '../../user-settings-store';
import { type BuildStreamOptionsDeps, buildStreamOptions } from '../claude-code/build-stream-options';

const OWNER = 'U0PROJOWN1';
const OTHER = 'U0PROJOTH2';
const CHANNEL = 'C0PROJTASK';
const REPO = 'acme/rocket';

const WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'project-task-opts-'));
const promptBuilder = new PromptBuilder();
afterAll(() => fs.rmSync(WORK_DIR, { recursive: true, force: true }));

const own = (user: string, ...rest: string[]) => path.join(DATA_DIR, user, ...rest);

function wipe(): void {
  setProjectVault(undefined);
  fs.rmSync(projectVaultDir(DATA_DIR), { recursive: true, force: true });
  for (const user of [OWNER, OTHER]) fs.rmSync(own(user), { recursive: true, force: true });
}
beforeEach(wipe);
afterEach(() => {
  vi.restoreAllMocks();
  wipe();
});

function makeDeps(overrides: Partial<BuildStreamOptionsDeps> = {}): BuildStreamOptionsDeps {
  return {
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    claudeTmpRoot: path.join(WORK_DIR, 'soma-ct'),
    getEffectivePluginPaths: () => [],
    buildModelCommandContext: () => undefined,
    mcpConfigBuilder: {
      buildConfig: vi.fn(
        async () =>
          ({
            permissionMode: 'bypassPermissions',
            userBypass: true,
            somaPermissionMode: 'bypass',
            allowDangerouslySkipPermissions: true,
            mcpServers: {},
            allowedTools: [],
            disallowedTools: [],
          }) as unknown as McpConfig,
      ),
    },
    promptBuilder,
    sessionRegistry: {
      getSessionKey: vi.fn(() => `${CHANNEL}-1.1`),
      isDangerousRuleDisabled: vi.fn(() => false),
      getSession: vi.fn(() => undefined),
      getSessionByKey: vi.fn(() => undefined),
    } as unknown as BuildStreamOptionsDeps['sessionRegistry'],
    checkMcpToolPermission: vi.fn(() => null),
    ...overrides,
  };
}

function session(over: Partial<ConversationSession> = {}): ConversationSession {
  return {
    ownerId: OWNER,
    userId: OWNER,
    channelId: CHANNEL,
    threadTs: '1.1',
    isActive: true,
    lastActivity: new Date(),
    taskId: 'task_plain',
    ...over,
  } as ConversationSession;
}

const slackContext = (user = OWNER, over: Partial<SlackContext> = {}) =>
  ({ user, channel: CHANNEL, threadTs: '1.1', ...over }) as SlackContext;

async function build(target: ConversationSession, over: { user?: string; deps?: BuildStreamOptionsDeps } = {}) {
  const { options } = await buildStreamOptions(
    { queryEnv: {}, session: target, workingDirectory: WORK_DIR, slackContext: slackContext(over.user) },
    over.deps ?? makeDeps(),
  );
  return options;
}

type Hook = (input: Record<string, unknown>) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;

/** A project of OWNER's. */
function project(input: ProjectPatch = {}): Project {
  const made = projectVault().create(OWNER, { name: 'Rocket', ...input });
  if (!made.ok) throw new Error(made.message);
  return made.project;
}

/** A session that is the project's task. */
function taskOf(target: Project, taskId = 'task_a', over: Partial<ConversationSession> = {}): ConversationSession {
  const joined = projectVault().join(target.id, {
    taskId,
    sessionKey: `${CHANNEL}-1.1`,
    channelId: CHANNEL,
    title: '',
    request: '',
    result: '',
    lastActivityAt: 1,
    costUsd: 0,
    links: [],
  });
  if (!joined.ok) throw new Error(joined.message);
  return session({ taskId, ...over });
}

function saveItem(target: Project, by: 'owner' | string, kind: 'decision' | 'fact', title: string, body = '') {
  const author = by === 'owner' ? { type: 'user' as const, userId: OWNER } : { type: 'task' as const, taskId: by };
  const saved = projectVault().memory(target.id).add(author, { kind, title, body });
  if (!saved.ok) throw new Error(saved.message);
  return saved.item;
}

const promptOf = (options: { systemPrompt?: unknown }): string => {
  const sent = options.systemPrompt;
  return typeof sent === 'string' ? sent : (sent as { prompt: string }).prompt;
};

describe("a project's task: its prompt", () => {
  function fillPersonalMemory(): void {
    expect(addMemory(OWNER, 'memory', 'personal-note-heron').ok).toBe(true);
    expect(addMemory(OWNER, 'user', 'profile-line-swift').ok).toBe(true);
    hierarchicalMemoryStore.upsertPage(
      OWNER,
      { type: 'concepts', slug: 'page-id-crane' },
      { title: 'page-title-crane' },
    );
  }

  it('the project, the owner’s profile and the shared memory of its repository; no personal note, page or how-to', async () => {
    fillPersonalMemory();
    const shared = getProjectMemoryStore();
    shared.edit(REPO, shared.get(REPO).revision, { kind: 'add', text: 'repo-note-magpie' }, 'U0ADMIN');
    const rocket = project({ goal: 'goal-otter', instructions: 'instructions-badger', repo: REPO });
    saveItem(rocket, 'owner', 'decision', 'decision-title-lynx', 'decision-body-lynx');
    const fact = saveItem(rocket, 'task_before', 'fact', 'fact-title-mole', 'fact-body-mole');

    const options = await build(taskOf(rocket));
    const prompt = promptOf(options);

    for (const word of ['goal-otter', 'instructions-badger', 'decision-title-lynx', 'decision-body-lynx']) {
      expect(prompt).toContain(word);
    }
    // Of a fact the title and the id to open it with, not its text.
    expect(prompt).toContain(`[${fact.id}] fact-title-mole`);
    expect(prompt).not.toContain('fact-body-mole');
    // Who the owner is, and the notes of the project's repository, though its channel maps none.
    expect(prompt).toContain('profile-line-swift');
    expect(prompt).toContain('repo-note-magpie');
    expect(prompt).toContain(`<channel-repository>`);
    // Nothing else of the personal memory, nor how to write to it.
    for (const word of ['personal-note-heron', 'page-id-crane', 'page-title-crane', 'MEMORY INDEX', 'SAVE_MEMORY']) {
      expect(prompt, word).not.toContain(word);
    }
    expect(prompt.endsWith('</project-context>')).toBe(true);
  });

  it('is sent as it is now on every turn: the CLI keeps no copy of the first one', async () => {
    const options = await build(taskOf(project({ goal: 'goal-otter' })));
    expect(options.systemPrompt).toEqual({ type: 'custom', prompt: expect.any(String), snapshot: false });
  });

  it('an ordinary task of the same owner reads its personal memory, and nothing of the project', async () => {
    fillPersonalMemory();
    const rocket = project({ goal: 'goal-otter', instructions: 'instructions-badger' });
    saveItem(rocket, 'owner', 'decision', 'decision-title-lynx');
    taskOf(rocket);
    const options = await build(session({ taskId: 'task_plain' }));
    expect(typeof options.systemPrompt).toBe('string');
    const prompt = promptOf(options);
    for (const word of ['personal-note-heron', 'profile-line-swift', 'page-id-crane', 'SAVE_MEMORY']) {
      expect(prompt, word).toContain(word);
    }
    for (const word of ['goal-otter', 'instructions-badger', 'decision-title-lynx', '<project-context>']) {
      expect(prompt, word).not.toContain(word);
    }
  });

  it('the owner’s instructions reach the task as they wrote them, and without a base prompt too', async () => {
    const rocket = project({ instructions: 'Keep {{user.email}} and \\{{ as they are.' });
    const deps = makeDeps({ promptBuilder: { buildSystemPrompt: vi.fn(() => undefined) } });
    const prompt = promptOf(await build(taskOf(rocket), { deps }));
    expect(prompt.startsWith('<project-context>')).toBe(true);
    expect(prompt).toContain('Keep {{user.email}} and \\{{ as they are.');
  });
});

describe("a project's task: when a change of the project reaches it", () => {
  /** One turn of a task that goes on: it has a conversation, so a cached prompt is used while it holds. */
  const turnOf = async (task: ConversationSession, deps: BuildStreamOptionsDeps) =>
    promptOf(await build(task, { deps }));

  function counted() {
    const buildSystemPrompt = vi.fn((...args: Parameters<PromptBuilder['buildSystemPrompt']>) =>
      promptBuilder.buildSystemPrompt(...args),
    );
    return { deps: makeDeps({ promptBuilder: { buildSystemPrompt } }), buildSystemPrompt };
  }

  it('the owner’s edits at the next turn, a task’s own save not', async () => {
    const rocket = project({ instructions: 'instructions-first' });
    const task = taskOf(rocket);
    const { deps, buildSystemPrompt } = counted();
    const first = await turnOf(task, deps);
    task.sessionId = 'conversation-1';
    const revision = task.projectPrompt?.userRevision;

    saveItem(rocket, 'task_a', 'decision', 'saved-by-the-task');
    expect(await turnOf(task, deps)).toBe(first);
    expect(task.projectPrompt?.userRevision).toBe(revision);
    expect(buildSystemPrompt).toHaveBeenCalledTimes(1);

    // A rebuild for another reason (a changed goal, a skill) brings the same project text.
    task.systemPrompt = undefined;
    expect(await turnOf(task, deps)).not.toContain('saved-by-the-task');
    expect(buildSystemPrompt).toHaveBeenCalledTimes(2);

    const changed = projectVault().update(rocket.id, rocket.rev, { instructions: 'instructions-second' });
    expect(changed.ok).toBe(true);
    const next = await turnOf(task, deps);
    expect(next).toContain('instructions-second');
    expect(next).not.toContain('instructions-first');
    expect(next).toContain('saved-by-the-task');
    expect(task.projectPrompt?.userRevision).not.toBe(revision);
  });

  it('the owner’s changes of the memory: an item added, corrected, pinned and removed', async () => {
    const rocket = project();
    const item = saveItem(rocket, 'task_before', 'decision', 'decision-wrong');
    const task = taskOf(rocket);
    const { deps } = counted();
    expect(await turnOf(task, deps)).toContain('decision-wrong');
    task.sessionId = 'conversation-1';

    const memory = projectVault().memory(rocket.id);
    const by = { type: 'user' as const, userId: OWNER };
    const corrected = memory.edit(by, item.id, item.rev, { title: 'decision-right' });
    expect(corrected.ok && (await turnOf(task, deps))).toContain('decision-right');
    expect(await turnOf(task, deps)).not.toContain('decision-wrong');

    const pinned = memory.pin(item.id, corrected.ok ? corrected.item.rev : 0, true);
    expect(pinned.ok && (await turnOf(task, deps))).toContain('(pinned) decision-right');

    const removed = memory.remove(by, item.id, pinned.ok ? pinned.item.rev : 0);
    expect(removed.ok).toBe(true);
    expect(await turnOf(task, deps)).not.toContain('decision-right');

    saveItem(rocket, 'owner', 'fact', 'fact-of-the-owner');
    expect(await turnOf(task, deps)).toContain('fact-of-the-owner');
  });

  it('a task put into a project mid-conversation drops the prompt with the personal memory', async () => {
    addMemory(OWNER, 'memory', 'personal-note-heron');
    const target = session({ taskId: 'task_late' });
    expect(promptOf(await build(target))).toContain('personal-note-heron');
    target.sessionId = 'conversation-1';
    taskOf(project({ goal: 'goal-otter' }), 'task_late');
    const prompt = promptOf(await build(target));
    expect(prompt).toContain('goal-otter');
    expect(prompt).not.toContain('personal-note-heron');
  });

  it('an older prompt put back on the session (a goal’s undo) is not used once the project changed', async () => {
    const rocket = project({ goal: 'goal-first' });
    const task = taskOf(rocket);
    await build(task);
    task.sessionId = 'conversation-1';
    const before = task.systemPrompt;
    projectVault().update(rocket.id, rocket.rev, { goal: 'goal-second' });
    await build(task);
    task.systemPrompt = before;
    expect(promptOf(await build(task))).toContain('goal-second');
  });
});

describe("a project's task: the folders closed to it", () => {
  type Filesystem = { denyRead?: string[]; denyWrite?: string[]; allowRead?: string[]; allowWrite?: string[] };
  type Settings = {
    autoMemoryEnabled?: boolean;
    permissions?: { deny?: string[]; blockReadsOutsideWorkingDirectories?: boolean; blockReadsExemptPaths?: string[] };
  };
  const within = (p: string, root: string) => p === root || p.startsWith(`${root}${path.sep}`);

  function makeOwnersFolders(): void {
    addMemory(OWNER, 'memory', 'personal-note-heron');
    for (const dir of ['skills', 'uploads']) fs.mkdirSync(own(OWNER, dir), { recursive: true });
  }

  it('its shell reads neither the personal memory nor any project; the uploads and the own skills stay open', async () => {
    makeOwnersFolders();
    const options = await build(taskOf(project()));
    const filesystem = options.sandbox?.filesystem as Filesystem;
    const vault = projectVaultDir(DATA_DIR);
    expect(filesystem.denyRead).toEqual(
      expect.arrayContaining([vault, own(OWNER, 'memory'), own(OWNER, 'MEMORY.md'), own(OWNER, 'USER.md')]),
    );
    expect(filesystem.denyWrite).toContain(vault);
    const real = fs.realpathSync(DATA_DIR);
    expect(filesystem.allowRead).toEqual(
      expect.arrayContaining([path.join(real, OWNER, 'uploads'), path.join(real, OWNER, 'skills')]),
    );
    // Nothing opens a closed folder again, by itself or by a folder it lies in.
    for (const opened of [...(filesystem.allowRead ?? []), ...(filesystem.allowWrite ?? [])]) {
      for (const closed of [vault, own(OWNER, 'memory'), own(OWNER, 'MEMORY.md')]) {
        expect(within(closed, opened) || within(closed.replace(DATA_DIR, real), opened), opened).toBe(false);
      }
    }
    expect(options.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
  });

  it('a turn has the sandbox of its beginning, also when its task is put into a project and an admin allows less meanwhile', async () => {
    vi.stubEnv('ADMIN_USERS', OWNER);
    vi.spyOn(userSettingsStore, 'getUserSandboxDisabled').mockReturnValue(true);
    const { resetAdminUsersCache } = await import('../../admin-utils');
    resetAdminUsersCache();
    const target = project();
    const deps = makeDeps();
    const servers = vi.mocked(deps.mcpConfigBuilder.buildConfig);
    const ready = servers.getMockImplementation() as NonNullable<ReturnType<typeof servers.getMockImplementation>>;
    servers.mockImplementation(async (...args) => {
      taskOf(target, 'task_moved');
      vi.stubEnv('SOMA_SANDBOX_ALLOW_UNAVAILABLE', 'true');
      vi.stubEnv('SOMA_SANDBOX_OFF_ALLOWED', 'true');
      return ready(...args);
    });
    try {
      const { sandbox } = await build(session({ taskId: 'task_moved' }), { deps });
      expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
      expect(servers.mock.calls[0][0]).toMatchObject({ sandboxOff: false });
    } finally {
      vi.unstubAllEnvs();
      resetAdminUsersCache();
    }
  });

  it('and the network of its beginning', async () => {
    const deps = makeDeps();
    const servers = vi.mocked(deps.mcpConfigBuilder.buildConfig);
    const ready = servers.getMockImplementation() as NonNullable<ReturnType<typeof servers.getMockImplementation>>;
    const off = vi.spyOn(userSettingsStore, 'getUserNetworkDisabled').mockReturnValue(false);
    servers.mockImplementation(async (...args) => {
      off.mockReturnValue(true);
      vi.stubEnv('SOMA_SANDBOX_WEAKER_NETWORK_ISOLATION', 'true');
      return ready(...args);
    });
    try {
      const { sandbox } = await build(taskOf(project()), { deps });
      expect(sandbox?.network?.allowedDomains).not.toContain('*');
      expect(sandbox).not.toHaveProperty('enableWeakerNetworkIsolation');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('its file tools neither: refused by rule, and by the read block with no way around it', async () => {
    makeOwnersFolders();
    const settings = (await build(taskOf(project()))).settings as Settings;
    const vault = projectVaultDir(DATA_DIR);
    expect(settings.permissions?.deny).toEqual(
      expect.arrayContaining([
        `Read(/${vault}/**)`,
        `Edit(/${vault}/**)`,
        `Read(/${own(OWNER, 'memory')}/**)`,
        `Read(/${own(OWNER, 'MEMORY.md')})`,
        `Read(/${own(OWNER, 'USER.md')})`,
      ]),
    );
    expect(settings.permissions?.blockReadsOutsideWorkingDirectories).toBe(true);
    const exempt = settings.permissions?.blockReadsExemptPaths ?? [];
    expect(exempt).toEqual(expect.arrayContaining([own(OWNER, 'uploads'), own(OWNER, 'skills')]));
    for (const opened of exempt) {
      for (const closed of [vault, own(OWNER, 'memory'), own(OWNER, 'MEMORY.md')]) {
        expect(within(closed, opened), opened).toBe(false);
      }
    }
    // The CLI's own memory folder is per working directory: a project's task keeps none.
    expect(settings.autoMemoryEnabled).toBe(false);
  });

  it('an ordinary task keeps its own part of the data directory, and no project', async () => {
    makeOwnersFolders();
    taskOf(project());
    const options = await build(session());
    const filesystem = options.sandbox?.filesystem as Filesystem;
    expect(filesystem.allowRead).toContain(fs.realpathSync(own(OWNER)));
    expect(filesystem.denyRead).toContain(projectVaultDir(DATA_DIR));
    expect(filesystem.denyRead).not.toContain(own(OWNER, 'memory'));
    expect((options.settings as Settings).autoMemoryEnabled).toBeUndefined();
  });

  it('an ordinary task is started with the same options whether or not its owner has projects', async () => {
    makeOwnersFolders();
    const plain = async () => {
      const options = await build(session());
      // Functions are made per call; everything the CLI is told is compared.
      const told = JSON.parse(JSON.stringify({ ...options, hooks: Object.keys(options.hooks ?? {}) }));
      // A grant file is write-denied in every folder of the data directory, and the vault is one more of them.
      const { filesystem } = told.sandbox;
      filesystem.denyWrite = filesystem.denyWrite.filter((p: string) => !p.startsWith(`${projectVaultDir(DATA_DIR)}/`));
      return told;
    };
    const before = await plain();
    expect(fs.existsSync(projectVaultDir(DATA_DIR))).toBe(false);
    const rocket = project({ goal: 'goal-otter', repo: REPO });
    saveItem(rocket, 'owner', 'decision', 'decision-title-lynx');
    taskOf(rocket);
    expect(await plain()).toEqual(before);
  });
});

describe("a project's task: a turn that may not run", () => {
  async function refusal(target: ConversationSession, user = OWNER): Promise<ProjectTurnRefusedError> {
    const deps = makeDeps({
      promptBuilder: { buildSystemPrompt: vi.fn(() => 'P') },
      buildModelCommandContext: vi.fn(),
    });
    const queryEnv = {};
    const error = await buildStreamOptions(
      {
        queryEnv,
        session: target,
        workingDirectory: path.join(WORK_DIR, 'never-made'),
        slackContext: slackContext(user),
      },
      deps,
    ).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ProjectTurnRefusedError);
    // Before anything of the turn was prepared.
    expect(deps.mcpConfigBuilder.buildConfig).not.toHaveBeenCalled();
    expect(deps.buildModelCommandContext).not.toHaveBeenCalled();
    expect(deps.promptBuilder.buildSystemPrompt).not.toHaveBeenCalled();
    expect(queryEnv).toEqual({});
    expect(fs.existsSync(path.join(WORK_DIR, 'never-made'))).toBe(false);
    return error as ProjectTurnRefusedError;
  }

  it('another speaker, and an owner the session does not have', async () => {
    const rocket = project();
    const byOther = await refusal(taskOf(rocket), OTHER);
    expect(byOther.refusal.refused).toBe('not-allowed');
    expect(byOther.message).toContain('허락');
    expect((await refusal(session({ taskId: 'task_a', ownerId: OTHER, userId: OTHER }), OTHER)).refusal.refused).toBe(
      'not-allowed',
    );
  });

  it('an archived project, a deleted one, and one that cannot be read', async () => {
    const archived = project();
    const task = taskOf(archived);
    projectVault().setArchived(archived.id, true);
    expect((await refusal(task)).refusal.refused).toBe('archived');
    projectVault().setArchived(archived.id, false);
    await expect(build(task)).resolves.toBeDefined();
    projectVault().delete(archived.id);
    expect((await refusal(task)).refusal.refused).toBe('deleted');

    const damaged = project();
    const other = taskOf(damaged, 'task_b');
    const dir = path.join(projectVaultDir(DATA_DIR), damaged.id);
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('project.json')) fs.writeFileSync(path.join(dir, name), '{ not json');
    }
    setProjectVault(undefined);
    expect((await refusal(other)).refusal.refused).toBe('unreadable');
  });

  it('a card on a remote node, and no sandbox that is sure to be on', async () => {
    const rocket = project();
    const placed = taskOf(rocket, 'task_node', { nodePlacement: { nodeId: 'node_1', workDir: '/w/s' } as never });
    expect((await refusal(placed)).refusal.refused).toBe('on-node');

    vi.stubEnv('SOMA_SANDBOX_ALLOW_UNAVAILABLE', 'true');
    try {
      const notSure = await refusal(taskOf(rocket, 'task_c'));
      expect(notSure.refusal.refused).toBe('no-sandbox');
      expect(notSure.message).toContain('SOMA_SANDBOX_ALLOW_UNAVAILABLE');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a memory that cannot be read stops the turn: it is never taken for an empty one', async () => {
    const rocket = project();
    saveItem(rocket, 'owner', 'decision', 'decision-title-lynx');
    const task = taskOf(rocket);
    const file = path.join(projectVaultDir(DATA_DIR), rocket.id, 'memory.json');
    fs.writeFileSync(file, '{ not json');
    fs.rmSync(`${file}.bak`, { force: true });
    await expect(build(task)).rejects.toMatchObject({
      code: 'PROJECT_TURN_REFUSED',
      refusal: { refused: 'unreadable' },
    });
  });

  it('a vault that cannot be listed stops every turn: no task may pass for an ordinary one', async () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(projectVaultDir(DATA_DIR), 'a file in its place');
    expect((await refusal(session())).refusal.refused).toBe('unreadable');
  });
});

describe('a phrase that only project A holds', () => {
  const PHRASE = 'zebra-quartz-41';

  /** The model-command server a turn of `target` gets, asked every way there is to read something. */
  async function askEveryCommand(target: ConversationSession, user: string, itemIds: string[]): Promise<string> {
    const registry = {
      writeModelCommandReceipt: vi.fn(),
      modelCommandReceiptFile: vi.fn(() => ''),
      getSessionResourceSnapshot: vi.fn(() => ({ issues: [], prs: [], docs: [], active: {}, sequence: 0 })),
    };
    const context = (
      ClaudeHandler.prototype as unknown as {
        buildModelCommandContext(this: unknown, ...args: unknown[]): Record<string, unknown>;
      }
    ).buildModelCommandContext.call({ sessionRegistry: registry }, target, slackContext(user));
    const server = createInternalMcpServer('model-command', {
      SOMA_COMMAND_CONTEXT: JSON.stringify(context),
      SOMA_DATA_DIR: DATA_DIR,
    }).instance;
    const asked: Record<string, unknown>[] = [
      { commandId: 'GET_MEMORY', params: {} },
      { commandId: 'MEMORY', params: { op: 'index' } },
      { commandId: 'MEMORY', params: { op: 'search', query: PHRASE } },
      { commandId: 'MEMORY', params: { op: 'episodic_get' } },
      { commandId: 'PROJECT_MEMORY', params: { op: 'list' } },
      ...itemIds.map((id) => ({ commandId: 'PROJECT_MEMORY', params: { op: 'get', id } })),
    ];
    const call = { signal: new AbortController().signal } as never;
    const answers = [await server.handleTool('list', {}, call)];
    for (const args of asked) answers.push(await server.handleTool('run', args, call));
    // What was asked is not an answer: a refused search may name its own word.
    return JSON.stringify(answers).split(`"query":"${PHRASE}"`).join('');
  }

  function filesWith(phrase: string, dir = DATA_DIR): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const at = path.join(dir, entry.name);
      if (entry.isDirectory()) return filesWith(phrase, at);
      return entry.isFile() && fs.readFileSync(at, 'utf8').includes(phrase) ? [at] : [];
    });
  }

  async function decisionOf(target: ConversationSession, user: string) {
    const options = await build(target, { user });
    const entries = (options.hooks?.PreToolUse ?? []) as unknown as { hooks: Hook[] }[];
    return async (tool_name: string, tool_input: Record<string, unknown>) =>
      (await entries[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: WORK_DIR }))
        .hookSpecificOutput?.permissionDecision;
  }

  function setUp() {
    const a = project({ name: 'A', goal: `goal ${PHRASE}`, instructions: `instructions ${PHRASE}` });
    const decision = saveItem(a, 'task_a', 'decision', `decision ${PHRASE}`, `why ${PHRASE}`);
    const fact = saveItem(a, 'task_a', 'fact', `fact ${PHRASE}`, `text ${PHRASE}`);
    const inA = taskOf(a, 'task_a');
    projectVault().record('task_a', { title: `title ${PHRASE}`, result: `result ${PHRASE}` });
    const b = project({ name: 'B' });
    return {
      ids: [decision.id, fact.id],
      inA,
      others: [
        { label: 'a task of project B', target: taskOf(b, 'task_b'), user: OWNER },
        { label: 'an ordinary task of its owner', target: session(), user: OWNER },
        {
          label: 'an ordinary task of another person',
          target: session({ ownerId: OTHER, userId: OTHER, taskId: 'task_other' }),
          user: OTHER,
        },
      ],
    };
  }

  it('is found by A’s own tasks, and by no other in the prompt or with any memory command', async () => {
    const { ids, inA, others } = setUp();
    expect(promptOf(await build(inA))).toContain(PHRASE);
    expect(await askEveryCommand(inA, OWNER, ids)).toContain(PHRASE);
    for (const { label, target, user } of others) {
      expect(promptOf(await build(target, { user })), label).not.toContain(PHRASE);
      expect(await askEveryCommand(target, user, ids), label).not.toContain(PHRASE);
    }
  });

  it('is refused to every task, A’s own too, by the file tools and in shell strings', async () => {
    const { inA, others } = setUp();
    const vault = projectVaultDir(DATA_DIR);
    const files = filesWith(PHRASE);
    expect(files.length).toBeGreaterThan(1);
    // Nowhere but in the vault: not in the owner's folder, not beside it.
    for (const file of files) expect(within(file, vault), file).toBe(true);

    for (const { label, target, user } of [{ label: 'a task of A', target: inA, user: OWNER }, ...others]) {
      const decide = await decisionOf(target, user);
      const calls: [string, Record<string, unknown>][] = [
        ...files.flatMap((file): [string, Record<string, unknown>][] => [
          ['Read', { file_path: file }],
          ['Edit', { file_path: file, old_string: 'a', new_string: 'b' }],
          ['Write', { file_path: file, content: '' }],
          ['Bash', { command: `cat ${file}` }],
          ['Bash', { command: `cd ${DATA_DIR} && cat ${path.relative(DATA_DIR, file)}` }],
        ]),
        ['Grep', { pattern: PHRASE, path: vault }],
        ['Grep', { pattern: PHRASE, path: DATA_DIR }],
        ['Glob', { pattern: `${vault}/**` }],
        ['Bash', { command: `grep -r ${PHRASE} ${vault}` }],
        ['Bash', { command: `cd ${vault} && grep -r ${PHRASE} .` }],
        ['Bash', { command: `tar czf /tmp/${user}/x.tgz ${vault}` }],
      ];
      for (const [tool, input] of calls) {
        expect(await decide(tool, input), `${label}: ${tool} ${JSON.stringify(input)}`).toBe('deny');
      }
    }
  });

  it('is not in a new project’s memory after A is deleted, and A’s folder no longer holds it', async () => {
    const { inA, ids } = setUp();
    const a = projectVault()
      .ofOwner(OWNER)
      .find((it) => it.name === 'A') as Project;
    projectVault().delete(a.id);
    expect(filesWith(PHRASE)).toEqual([]);
    expect(await askEveryCommand(inA, OWNER, ids)).not.toContain(PHRASE);
    expect(fs.existsSync(memoryFile(DATA_DIR, a.id))).toBe(false);
  });

  function within(p: string, root: string): boolean {
    return p.startsWith(`${root}${path.sep}`);
  }
});

describe('a phrase of the owner’s personal memory', () => {
  it('no memory command of a project’s task tells it, and none writes to it', async () => {
    addMemory(OWNER, 'memory', 'personal-note-heron');
    hierarchicalMemoryStore.appendEpisodic(OWNER, 'personal-episode-heron');
    const target = taskOf(project());
    const server = createInternalMcpServer('model-command', {
      SOMA_COMMAND_CONTEXT: JSON.stringify({
        user: OWNER,
        project: { id: projectVault().ofOwner(OWNER)[0].id, taskId: target.taskId },
      }),
      SOMA_DATA_DIR: DATA_DIR,
    }).instance;
    const call = { signal: new AbortController().signal } as never;
    const memory = own(OWNER, 'memory');
    const files = () =>
      fs
        .readdirSync(memory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
    const before = files();
    for (const args of [
      { commandId: 'GET_MEMORY', params: {} },
      { commandId: 'SAVE_MEMORY', params: { action: 'add', target: 'memory', content: 'from the task' } },
      { commandId: 'MEMORY', params: { op: 'search', query: 'heron' } },
      { commandId: 'MEMORY', params: { op: 'episodic_append', content: 'from the task' } },
    ]) {
      const { content } = await server.handleTool('run', args, call);
      expect(JSON.stringify(content), args.commandId).not.toMatch(/personal-(note|episode)/);
    }
    expect(files()).toEqual(before);
  });

  it('is shown by no settings switch: an admin with the sandbox off starts the task as one who has it on', async () => {
    const target = taskOf(project());
    const off = vi.spyOn(userSettingsStore, 'getUserSandboxDisabled');
    vi.stubEnv('SOMA_SANDBOX_OFF_ALLOWED', 'true');
    vi.stubEnv('ADMIN_USERS', `${OWNER},${OTHER}`);
    const { resetAdminUsersCache } = await import('../../admin-utils');
    resetAdminUsersCache();
    /** All the CLI is told, what its file tools may write, and whether its uploads are held to the sandbox's roots. */
    const start = async (task: ConversationSession, user = OWNER) => {
      const deps = makeDeps();
      const options = await build(task, { deps, user });
      const [{ hooks }] = options.hooks?.PreToolUse as unknown as { hooks: Hook[] }[];
      const file_path = path.join(os.homedir(), 'outside.txt');
      const wrote = await hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path } });
      return {
        told: JSON.parse(JSON.stringify(options)),
        write: wrote.hookSpecificOutput?.permissionDecision,
        projectTask: vi.mocked(deps.mcpConfigBuilder.buildConfig).mock.calls[0][0]?.projectTask,
      };
    };
    try {
      // The first start makes folders, and grant files in them are closed from then on.
      await start(target);
      off.mockReturnValue(false);
      const on = await start(target);
      expect(on).toMatchObject({ told: { sandbox: { enabled: true } }, write: 'deny', projectTask: true });
      off.mockReturnValue(true);
      expect(await start(target)).toEqual(on);
      // Their ordinary tasks go on as the switch says.
      const late = session({ taskId: 'task_late' });
      const plain = await start(late);
      expect(plain.told.sandbox).toBeUndefined();
      expect(plain).not.toMatchObject({ write: 'deny' });
      expect(plain.projectTask).toBeUndefined();
      // Put into the project, the same conversation goes on in the sandbox.
      late.sessionId = 'conversation-1';
      taskOf(projectVault().ofOwner(OWNER)[0], 'task_late');
      const next = await start(late);
      expect(next).toMatchObject({ told: { resume: 'conversation-1' }, write: 'deny', projectTask: true });
      expect(next.told.sandbox).toEqual(on.told.sandbox);
      // Someone let into this one task alone, too: an admin whose own is off.
      projectVault().allow(projectVault().ofOwner(OWNER)[0].id, { userId: OTHER, by: OWNER }, 'task_a');
      expect(await start(target, OTHER)).toMatchObject({
        told: { sandbox: { enabled: true, failIfUnavailable: true } },
        write: 'deny',
        projectTask: true,
      });
      expect((await start(session(), OTHER)).told.sandbox).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      resetAdminUsersCache();
    }
  });
});

describe('what a project’s task may upload to Slack', () => {
  it('its speaker’s own folders and the turn’s two, also for a guest who has the sandbox off', async () => {
    vi.spyOn(userSettingsStore, 'getUserSandboxDisabled').mockReturnValue(true);
    vi.stubEnv('SOMA_SANDBOX_OFF_ALLOWED', 'true');
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
    vi.stubEnv('ADMIN_USERS', `${OWNER},${OTHER}`);
    const { resetAdminUsersCache } = await import('../../admin-utils');
    resetAdminUsersCache();
    const servers = { getServerConfiguration: async () => ({}), getDefaultAllowedTools: () => [] };
    /** The two lists slack-mcp starts with, as the turn’s options have them at the end. */
    const roots = async (task: ConversationSession, user: string) => {
      const mcpConfigBuilder = new McpConfigBuilder(servers as never);
      const options = await build(task, { user, deps: makeDeps({ mcpConfigBuilder }) });
      const env = internalServerSettings(options.mcpServers?.['slack-mcp']) ?? {};
      const listed = (list?: string) => list && (JSON.parse(list) as string[]);
      return {
        only: listed(env.SOMA_UPLOAD_ROOTS),
        extra: listed(env.SOMA_UPLOAD_EXTRA_ROOTS),
        tmp: options.env?.CLAUDE_CODE_TMPDIR,
      };
    };
    try {
      const target = project();
      const task = taskOf(target);
      projectVault().allow(target.id, { userId: OTHER, by: OWNER }, 'task_a');
      for (const user of [OWNER, OTHER]) {
        const { only, extra, tmp } = await roots(task, user);
        expect(only).toEqual([path.join('/tmp', user), own(user, 'uploads'), WORK_DIR, tmp]);
        expect(extra).toBeUndefined();
        // Their ordinary task is held to no list: all of /tmp is open to it.
        expect(await roots(session(), user)).toMatchObject({ only: undefined, extra: [own(user, 'uploads')] });
      }
    } finally {
      vi.unstubAllEnvs();
      resetAdminUsersCache();
    }
  });
});

describe('a cron job made in a project’s task', () => {
  const cronProjectOf = async (target: ConversationSession, user: string) => {
    const deps = makeDeps();
    await build(target, { user, deps });
    return vi.mocked(deps.mcpConfigBuilder.buildConfig).mock.calls[0][0]?.cronProjectId;
  };

  it('is the project’s for its owner and whoever may instruct all of it; not for someone let into this task alone', async () => {
    const target = project();
    const task = taskOf(target);
    expect(await cronProjectOf(task, OWNER)).toBe(target.id);
    projectVault().allow(target.id, { userId: OTHER, by: OWNER }, 'task_a');
    expect(await cronProjectOf(task, OTHER)).toBeUndefined();
    // Their turn is a project's task all the same: it is held to the sandbox's upload roots.
    const deps = makeDeps();
    await build(task, { user: OTHER, deps });
    expect(vi.mocked(deps.mcpConfigBuilder.buildConfig).mock.calls[0][0]?.projectTask).toBe(true);
    projectVault().allow(target.id, { userId: OTHER, by: OWNER });
    expect(await cronProjectOf(task, OTHER)).toBe(target.id);
    expect(await cronProjectOf(session(), OWNER)).toBeUndefined();
  });
});
