# ADR 0005: Projects — a memory of their own, and a task that never leaves

Status: Accepted
Date: 2026-12-25

## In short

A project groups one person's tasks and gives them a memory that nothing else reads or writes. Which project a task
belongs to is the name of a file in a vault only the bot opens. That answer never changes, and when it cannot be read
the task does not run. A project's task runs with the project's memory instead of its owner's, only inside the sandbox,
only on the main host, and only on its owner's words.

Requirements and limits: [`.prd/49-projects.md`](../../.prd/49-projects.md). Wiring:
the 프로젝트 entry of [architecture.md](../misc/reference/architecture.md) §Major Subsystems.

## Context

- Memory was kept per person (`DATA_DIR/{uid}/memory`, `MEMORY.md`, `USER.md`) or per repository (the shared notes
  admins write). Two unrelated pieces of work by one person wrote into the same notes, and every task's turns were
  captured there.
- The owner wants each project to have a strong memory: read by every task, filled without being asked, traceable, and
  the person's to correct. A strong memory spreads a wrong or foreign entry as strongly as a right one, so the separation
  must hold against the model too, not only against its instructions.
- A session may read its speaker's own data folder and write `/tmp/{uid}` ([permission spec
  §6a-2](../current/spec/07-permission-system.md)). A file in either place is readable by every task of that person.
- `sessions.json` holds the running sessions. A closed one leaves it.
- The dashboard has an admin mode that lets an admin instruct and answer in anyone's session.

## Decision

1. **Membership is the name of a record file, and it is never removed.** `tasks/<taskId>.json` in a project's folder says
   that the task is the project's. The content may be damaged: that costs the record's text, not the membership. A task is
   put into one project once, and cannot be moved or taken out. A new task id for the same work (`carryProjectTask`: a
   session restored from the archive or from disk) gets a record in the same project before it may run. A deleted project
   keeps its folder with a mark and empty records, so its tasks stay a deleted project's and do not come loose as ordinary
   ones.
2. **The vault is outside every user's folder and outside `sessions.json`.** It is `DATA_DIR/project-vault/<projectId>/`.
   No model reaches it with any tool: the policy guard refuses the paths in every mode, and the sandbox denies reading and
   writing them. No path holds a user's name; a project has an id and an owner. A closed session, or a lost sessions file,
   does not take the project's memory or its list of tasks with it.
3. **The host decides the project, never the model.** It comes from the new-task request, from 프로젝트에 넣기, or from
   the thread the task goes on in. The model's one way in is the `PROJECT_MEMORY` command, which takes no project: the
   host puts the turn's project into the command's context. `projectId` on an event is a host-only field.
4. **What cannot be read stops the turn.** `projectTurnOf` (`src/projects/turn.ts`) answers three ways: an ordinary task, a
   project's turn, or a refusal. An unreadable vault, project or memory is a refusal, never "no project" and never an empty
   memory. The message pipeline asks before a turn, so that the person reads a sentence. The options builder asks again,
   and nothing starts without it.
5. **A project's task reads its project instead of its owner's personal memory.** The goal, the instructions and the
   decisions go into the system prompt in full, the facts by title. Of the personal memory only the profile stays. The rest
   is closed in the prompt, in the memory commands and in the sandbox, because leaving it out of the prompt alone would
   leave the files readable. The turn's capture goes to the project's task record.
6. **The sandbox must surely be on.** A task whose owner has the sandbox off, or whose host may run commands without one
   (`SOMA_SANDBOX_ALLOW_UNAVAILABLE`), is refused. So is a card on a remote node: its files are held by another machine's
   rules. A lexical check of a shell command is not a boundary.
7. **The owner alone.** A project is shown to the person who made it, signed in with Slack. Everyone else gets the same 404
   as for an id that never was. That holds for an admin, admin mode, the viewer token and a dashboard without a login. Its
   tasks take their owner's words only. Someone else's message is refused instead of held for the owner's approval, and
   neither an earlier approval nor admin mode opens it. What is posted in a thread never names the project, because others
   read the thread.
8. **The owner's edits reach running tasks at their next turn, a task's saves do not.** The memory counts the owner's writes
   apart (`userRev`). A running task's block is made again when the project or that count moved. A task's own save is for the
   tasks started after it: rebuilding every running prompt at each save would break the prompt cache for little.
9. **What the owner wrote or pinned is theirs.** A task's change to such an item, to the goal or to the instructions is
   refused and kept as a proposal the owner answers. Every item names its author and its source task and keeps its earlier
   versions, so that a wrong entry can be traced and put back. Two writers never overwrite each other silently: a write names
   the revision it read.
10. **Close first, then stop.** Archiving and deleting first change the project's state, from which moment no turn of its
    tasks starts, and then stop what runs and take what waits out of its owner's line. Bringing a project back starts
    nothing.

## Not chosen

- **A `projectId` on the session.** It would live in `sessions.json`, go with a closed session, and turn a project's task
  into an ordinary one the day the field is lost. A missing field cannot be told from "never had one".
- **Reusing the hierarchical memory store** (`somalib/model-commands`, pages under `DATA_DIR/{uid}/memory`). It is laid out
  by person, inside the folder that person's sessions may read. It has no author, source, pin or earlier version, which are
  what makes a strong memory safe to have. The two would have shared little more than a lock, and the project's writer needs
  none: every write is one synchronous step in the bot's process.
- **`node:sqlite`,** as the work queue uses. It needs Node 22.5, and without it the feature would be off. One JSON file per
  project and task (`atomicWriteJson`, with a `.bak`) damages one project or one task at worst, can be read by an operator,
  and lets membership rest on a file's name.
- **Closing personal memory in the prompt only.** A shell or a file tool would still read the files.

## Consequences

- Every turn asks the vault. While the vault's folder cannot be listed, no turn starts for anyone, also for tasks of
  people who have no project. A single damaged project stops only its own tasks.
- A task that was put into a project after it started keeps what it had read before in its conversation.
- Files are not separated by project: all tasks of a person share `/tmp/{uid}`.
- The conversation and the work log of a project's task follow the rules of any task. The work log names a
  `PROJECT_MEMORY` call and its operation, without its words or its answer; what a task repeats in its conversation stays
  there. Neither is deleted with the project.
- An ordinary task with the sandbox off (an admin, on a host that allows it) is kept from the vault by the lexical guard
  only.
- An operator who can read the server's files can read every project.
- Epics, incidents, scheduled jobs and remote nodes are outside projects until they can keep these rules.
- New code has to ask. Anything that starts a turn, instructs or answers a task, reads personal memory, or posts in a thread
  has a rule here. They are listed in the project entry of `CLAUDE.md`.
- Sharing a project later needs a list of people beside the owner. The stored records already say who wrote what.

## Evidence

- Vault, membership, deletion: `src/projects/vault.ts`; the turn's question: `src/projects/turn.ts`; putting in and carrying
  over: `src/projects/task.ts`; closing: `src/projects/lifecycle.ts`; the prompt block: `src/projects/prompt.ts`.
- Memory: `packages/process-shared/src/projects/memory.ts`; the model command:
  `somalib/model-commands/project-memory-command.ts`.
- Closing the files: `src/agent-runtime/policy/devops-secret-guard.ts` (`PROTECTED_DATA_DIRNAMES`),
  `src/sandbox/tenant-read-boundary.ts` (`projectTaskOwnData`), `src/agent-runtime/claude-code/build-stream-options.ts`.
- The owner alone: `src/projects/access.ts`, `src/instruction-approval.ts` (`allows`), `src/conversation/task-visibility.ts`
  (`cardForViewer`).
- Tests: `src/projects/__tests__/`, `packages/process-shared/src/projects/`,
  `src/agent-runtime/__tests__/build-stream-options.project-task.test.ts`.
