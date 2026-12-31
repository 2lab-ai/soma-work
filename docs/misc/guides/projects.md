# Projects: one chat for one piece of work

**In short:** a project is one chat on the dashboard. You say what you want there. It starts the tasks, or continues the ones that already do that work, and reports the results in the same chat. Every task of a project starts from the same goal, instructions and memory, so a week later one line is enough.

It is experimental and off by default. Send `projects on` to the bot in Slack to switch it on for yourself.

[![Projects film, 52 seconds: one request becomes two tasks, both report back in one post, a fix goes to the task that found the problem, a build starts when its plan is ready, a permission waits for you in the task, and a colleague's request waits to be allowed](../../../assets/readme/en/projects-poster.png)](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-en.mp4)

<sub>▶ [Projects film, 52 s](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-en.mp4) ([Korean](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-ko.mp4)). Recorded on the real dashboard with example data. The replies are scripted and the tasks are stand-ins.</sub>

## What it is for

One mention in Slack is one task. That is right for one job. When a piece of work takes many tasks over days, you end up as the coordinator: you find the thread that knows, repeat the background, and open each card to see what came of it. A project does that part.

| You have | Use |
|---|---|
| One job | A mention in Slack, or **New task** |
| One goal that needs a plan with several child tasks, and then is over | An epic |
| Work that goes on, with things worth remembering | A project |

## What happens when you write

You don’t pick a task. The project reads the message and decides:

| You say | It does |
|---|---|
| "Review the web and the api repository" | Starts two tasks, one for each. They run side by side if you may run more than one task at a time; otherwise the second waits its turn |
| "Fix number 1 from the api review" | Continues the task that found it. A closed task is opened again; if that is not possible, a new task gets its record |
| "Plan gift wrap and then build it" | Starts the plan. When the plan is done, it starts the build by itself |
| "Merge 12, then 13, and deploy to dev" | Passes your approval to each task it is about, in that order. You do not have to say it again in the tasks |
| "What is going on?" | Answers from how the tasks stand now, and starts nothing |
| "From now on, propose first" | Keeps that in its memory. New work comes as a suggestion with a button |

A task gets your own words, and anything the project adds is shown separately. When tasks end, ask something or need a permission, the project says so in the chat. Several within a moment are one post.

## What you see

![A project: the chat in the middle, and beside it an open task that waits for a permission, with the command it would run](../../../assets/readme/en/projects-task.png)

<sub>Example data. The chat is in the middle. Beside it is the list of tasks, or the one you opened.</sub>

- **Tasks**, sorted by what you have to do: what needs your answer comes first. Press one to read it, answer it, stop it or approve something in it.
- **Context**: the goal, the instructions, and the memory of decisions and facts. A task reads the decisions in full and the facts by title, and opens a fact when it needs it. Tasks add to the memory by themselves. What you wrote or pinned they cannot change; they leave a proposal, which you accept or decline.
- **Cron jobs**: work that repeats, run as tasks of the project.
- **Usage**: tokens, cost, pull requests and changed lines, for each task.
- **Sharing**: who sees the project, and who may instruct it without asking you.

Each task is still a Slack thread with its own card. You can write there as before, and the project will know about it the next time you ask.

## What it will not do

- **It approves nothing by itself.** Only what you write in the chat approves, and only what you named or what it has just asked you. A permission that the bot's own check advises against is still answered in the task, where you see the command. [How approving in the chat works](features.md#-projects-experimental)
- **It changes no files itself.** It has no shell. Only tasks do the work.
- **It does not keep going on its own.** Between two messages of yours it gives at most 10 instructions by itself.

## With other people

Everyone signed in to the dashboard sees a project's name, goal, tasks, progress and cost. They do not see the instructions and the memory unless you share those too. You can also keep the project to yourself; then only admins and the people you allowed still see it. On the dashboard, a task in a private channel or a DM is seen only by the person who started it, you and admins.

The tasks are ordinary Slack threads as well. In a public channel, everyone there can read what you asked and what the task answered.

When a colleague you have not let in yet writes in your project, you are asked first: allow it this once, keep allowing them in this project, or refuse. What you allow runs with their account, their permissions and their cost. Admins who have admin mode on are not asked about.

## Try it

1. In Slack, send `projects on` to the bot. (Or switch on **Projects (experimental)** on the dashboard's settings page.)
2. On the dashboard, open **Projects**, press **New project** and give it a name. You can add a goal, a channel and a repository now or later.
3. Write what you want done.

`projects off` hides your projects again. Nothing is deleted, and tasks that already run go on in their threads.

## What to know before you rely on it

- The parts for a second person (asking to be allowed, hiding private work) are covered by automated tests, but have not been tried yet with two people in a live Slack workspace.
- If a task runs in the project's own private channel, the chat can refuse to instruct the project's public tasks in the same answer, so that private words do not leak. Write in the task itself then.
- Projects run on the bot's own machine, always in the sandbox. A task on a remote node, an epic or an incident cannot belong to one.
- A task can't be moved to another project.
- Not there yet: pausing a project, all its pull requests and files in one place, and searching its memory.

## More

- Every detail, limit and rule: [Projects in the feature guide](features.md#-projects-experimental)
- Requirements: [the chat](../../../.prd/50-project-chat-spec.md) · [memory, permissions and known limits](../../../.prd/49-projects.md)
- Why it is built this way: [ADR 0005](../../adr/0005-projects-own-memory.md) · [ADR 0006](../../adr/0006-project-chat.md)
