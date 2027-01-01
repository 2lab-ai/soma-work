# ADR 0006: The project chat — a conversation in the vault, and a model that only orders

Status: Accepted
Date: 2026-12-28

## In short

A project has one chat. People write there, and a model answers, goes on in a task the project has, or starts a new one,
and writes there again when tasks end or wait. The chat is a file in the project's vault and not a Slack thread. The model
that speaks in it has a handful of host tools and nothing else. What was said, what tasks reported and what was ordered
are one file, so a bot that is killed at any moment neither loses a report nor tells it twice.

Requirements: [`.prd/50-project-chat-spec.md`](../../.prd/50-project-chat-spec.md). Structure, limits and the outside
reviews: [`.prd/51-project-chat-architecture.md`](../../.prd/51-project-chat-architecture.md). It stands on
[ADR 0005](0005-projects-own-memory.md), which stays as it is.

## Context

- A project was a set of tasks that read one memory. The person chose which task a command went to, and without a choice
  every message made a new task. What the owner had asked for was one place to speak, with something behind it that hands
  out the work and gathers what comes of it.
- The first draft made the chat a session in a Slack thread of the project's channel, as an epic is. The code says no to
  that in four places. A session sleeps after a day and is removed after a week, and the rules and lists that would each
  need an exception are more than twenty. It takes a place in the person's work queue, so with a limit of one it could not
  answer while a task runs. A session comes with a shell and files. And a thread is read by everyone in its channel, or,
  in a private one, by nobody but its owner, while the posts of one chat are for different readers.
- The bot is restarted often, and is sometimes killed. A task's end is a moment in the bot's memory.

## Decision

1. **The chat is a conversation in the vault** (`chat.json`), one per project by its file name. It has no session, so it
   does not sleep, close, wait in a queue or have a shell, by construction and not by exception. Each turn makes its
   context anew from the file: the last posts, the project's memory, the message. The list of tasks is not put in; it is
   read with a tool, so that it is true when it is said.
2. **Posts, events, orders, the running turn and its cost are one file and one write.** A report and the mark "told" cannot
   come apart. The page reads the same file, so there is no separate step of delivery that could fail after the mark.
3. **The model orders and does not work.** It runs through the Agent SDK with no built-in tool: only the host's `project`
   server, through the same policy function as every tool call. Who speaks and which project it is come from the turn,
   never from an argument.
4. **The host writes the person's words, the model only what it adds.** A task gets both, told apart. An answer to a
   task's question is the person's text alone; the tool that sends it takes no text.
5. **The project's word is no approval; a person's is, wherever they say it.** The model never approves. It may name
   what the message it answers approves. The host looks up who wrote that message and that each thing is that task's. Then
   another turn, which gets no task's result, reads whether the words tell to do that, which sentences, and on what
   condition. A later word on the same thing takes the place of the earlier one.
   What passes both is written into the task as the person's approval, with those words.
   A permission is given by the same function as a press on the task's card, as that person. An ordinary answer still
   tells the task that it is no leave for a merge or a deploy. (Changed on 2026-12-31, see below.)
6. **An order is written down before it is sent, and carries its number into the task.** After a restart the host looks for
   the number: in the person's line, in the task's record (`took`, the numbers its turns were opened with), in its queue, in
   its conversation. Found, it is settled; not found, it is sent. The model is never asked to remember. Nothing starts in a
   chat before this is done, and an order that goes nowhere is said in the chat by the host itself.
7. **The end of a task's turn has a name before anyone hears of it.** Closing the turn leaves that name in the task's record
   (`unheard`); the chat's having the event takes it away. A turn that was cut has the same name. So the same end that is
   told twice is one event, and one nobody lived to tell is found at the next start. An event is told only once the task is
   really at rest, so the steps of a goal, a retry and a restart are not ends.
8. **What a turn has read limits where it may speak.** A private task that a tool returns marks the turn. Its post is shown
   to those who may see that task. What the turn orders goes only into that same Slack conversation, or into the DM of
   someone who sees the task: who is in a private channel is not known, so one private channel is not as good as another.
   Every way an order can go (the model, a press on a suggestion, a new task in place of a closed one, a restart) is asked
   this at one place, `OrderDesk`, with the channel the task will really be in. What it saves in the memory is a proposal
   for the owner, unless all it has read is the owner's own work in the project's channel, which may save by itself too.
   So that one private task does not silence a whole project, the list of tasks leaves out those in other private
   conversations until the person asks about them.
   One thing goes on into a task others read: what the person wrote in this very turn, in whole sentences and checked
   against their message by the host. They know who reads that task, and nothing the model has read is in it. A report has
   no such words, and a new task has none either: the model writes its title. Of an approval (decision 5) go the sentences
   that the second reading went by, and no others of the message.
9. **A task is on the account of whoever's words it comes from**, also when the project gives the next step by itself. An
   answer to a task's question is no such words: the work stays that of the person who asked for it. A suggestion is on the
   account of the person who presses it. The turns that write reports are the project owner's.
10. **The epic stays, and shares its parts.** What both need to hand work to a thread is one module
    (`src/task-turn/thread-handover.ts`): taken or not, how the work ended, the last answer.

## Not chosen

- **A Slack session for the chat.** See Context. What is lost: the chat can be used on the dashboard only.
- **Growing the epic into it.** An epic has a plan with nodes, children it made itself, a cost limit for its tree, and an
  end. A project has none of these, and tasks that were there before.
- **A model process that stays up for each project.** It would save the start of a turn (about a second), and would need a
  process for each person who speaks, since the account and what may be read are theirs.
- **Reading and web tools for the chat.** Work that reads repositories is work, and tasks do it.
- **An outbox file for reports.** The page reads the chat's own file.
- **Summing up the old conversation.** The last posts are read as they are, older ones are found by their words, and what
  should last goes to the project's memory. A summary is one more text that can be wrong.

## Consequences

- The chat's model does not know what happened in a task until it reads it. "How does it stand" costs a tool call.
- One file is written whole at each change. Posts beyond 200 go to numbered files, and settled events and orders beyond 500
  are dropped.
- What a reply cost is counted when it ends, and for one that is stopped by its calls to the model so far. Of one the bot
  was killed in only the second try is counted.
- A new way for a task to end must go through `tellProjectChat`, and a new way for a task to wait must be known to
  `waitsOf` (`src/projects/chat/host.ts`). What is known to neither is not told.
- A field added to what a page shows of the chat needs the question whose task it is about (`about`).
- Which messages go to which task is a model's judgement. It is measured with a real model
  (`scripts/verification/probe-project-chat.ts`), not proven by the tests.

## Evidence

- What tasks ask, and what is done with them: `src/projects/chat/{requests,grades,ground,acts,act-desk}.ts`.

- Code: `src/projects/chat/`, `src/agent-runtime/host-tool-turn.ts`, `src/task-turn/thread-handover.ts`,
  `src/projects/cut-turns.ts`, `src/conversation/project-chat.ts`, `src/conversation/projects-chat-client.ts`.
- Tests: `src/projects/chat/__tests__/`, `src/conversation/__tests__/project-chat.test.ts`,
  `src/agent-runtime/__tests__/host-tool-turn.test.ts`.
- Killed at random moments: `scripts/verification/probe-project-chat-kill.ts`.

> **2026-12-31. Decision 5 was “the project's word is no approval”, and nothing more.** A person who said “merge them” in
> the chat was told to go to each task and say it again. The owner asked for the approval to go on by itself. What was kept
> is why the rule was there: a task's result, a memory or an earlier post can say “approved”, and the chat's model reads all
> of them. So that model still cannot approve. It points, the host looks up what can be looked up
> (`src/projects/chat/approvals.ts`, `tools.ts`), and what the words mean is read once more by a turn that is given only
> those words, what was said in the chat before them, and each thing that would be done (`reader.ts`, `.prd/51` D9). Only
> what both find is an approval; when the second reading cannot be had, nothing is. A merge approved on a condition goes
> into the task with it, and its permission is asked for, since the host cannot see whether the condition holds. An
> approval ends in the same write that puts down what its task has to hear, and that is delivered like any other order: a
> bot that dies in between leaves no task acting on a yes that was taken back.
>
> Tried and dropped: telling a yes from a no with patterns in the host. It let “merge 83 after 81” through without the order
> and turned “걍 해” away, and every fix for one made the other worse. Not chosen: letting the chat's model decide alone; an
> approval for everything a task does afterwards (a yes to a merge is none to what else comes up); reading deploy commands
> as merges are read (they have no common form). The price is one short model call for each task an approval goes to, about
> five seconds. How often it is wrong is measured (`probe-approval-reader.ts`), and so is what the chat makes of it
> (`probe-project-chat.ts`, S17–S21).

> **2026-12-31, later. The project answers what tasks ask, and does with them what their person can.** Until then every
> question and permission went to a person, also what they had ordered hours before. The owner asked for grades: only what
> matters most goes to them, always, and what they have ordered is done.
> The host grades (`grades.ts`), because a model that has read a task can be talked into a lower grade. Ordinary questions
> and calls the bot's own look finds right are the project's. Everything that cannot be undone needs the person's word: from
> this message, from a post of theirs of the last day, or from the instructions, found by the host and read by the second
> reading with all they wrote since (`ground.ts`). Nothing else is a word: no task's result, no other person's post.
> What is done with a task goes through the route its page uses, as that person (`acts.ts`, `requestAs`), so there is one
> place that says what they may do. What ends work or loses something needs their word too, or is offered with a yes and a
> no. A call the bot advises against is allowed by the person's explicit word, since the card with the advice was before
> them; the project alone never allows one.
> Not chosen: a tool for each act (forty tools are read at every turn; one with a table is not); a list of words in the host
> for what counts as an order (tried, and wrong in both directions, as with approvals).

> **2026-12-30.** The task beside the chat is no longer the dashboard’s card in a frame: the project page draws the conversation itself (`src/conversation/project-task.ts`, `projects-sheet-client.ts`). The frame loaded the whole dashboard at every press (0.8 s and 88 requests on an idle machine). It stays behind **자세히** for the plan, the goal, the work log and the code changes.
