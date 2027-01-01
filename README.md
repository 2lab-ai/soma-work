<h1 align="center">soma-work</h1>

<p align="center"><strong>Ask in Slack. Watch it work.</strong></p>

<p align="center">A self-hosted Slack bot that runs Claude Code agents for your team. Every task is a card you can open.</p>

<p align="center">
  <a href="https://github.com/2lab-ai/soma-work/actions/workflows/ci.yml"><img src="https://github.com/2lab-ai/soma-work/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/2lab-ai/soma-work/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-ISC-blue.svg" alt="License: ISC" /></a>
</p>

<p align="center">
  <a href="#ask-in-slack">ask in Slack</a> · <a href="#pick-it-up-on-the-dashboard">pick it up</a> · <a href="#keep-going-from-the-card">keep going</a> · <a href="#watch-it-work">watch</a> · <a href="#or-start-on-the-dashboard">start on the dashboard</a> · <a href="#step-in">step in</a> · <a href="#projects-experimental">projects</a> · <a href="#run-it">run it</a> · <a href="#docs">docs</a> · <a href="./README.ko.md">한국어</a>
</p>

[![Demo film, 44 seconds: a request asked in Slack, the same request as a dashboard card, a follow-up from the card with its task list and work log, then a task given by voice](assets/readme/en/demo-poster.png)](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-v0.3-demo-en.mp4)

<p align="center"><sub>▶ <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-v0.3-demo-en.mp4">Demo film, 44 s</a>: ask in Slack, see it on the dashboard, keep going from the card, or just say it. One real session, recorded from Slack and the dashboard. (<a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-v0.3-demo-ko.mp4">Korean UI</a> · <a href="https://github.com/2lab-ai/soma-work/releases/tag/v0.3">v0.3 release</a>)</sub></p>

<p align="center">
  <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-llmux-demo-en.mp4"><img src="assets/readme/en/usage-poster.png" width="49%" alt="Real-use demo film, 76 seconds: a request asked in Slack and continued from its card, a task given by voice, a task split across several models, then each raw request and what it cost" /></a>
  <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-x-llmux-en.mp4"><img src="assets/readme/en/llmux-poster.png" width="49%" alt="soma-work × llmux film, 51 seconds: a request asked in Slack, its card, and every model call the agent made, opened down to the raw request in llmux" /></a>
</p>

<p align="center"><sub>▶ <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-llmux-demo-en.mp4">Real-use demo, 76 s</a>: ask in Slack, keep going from the card, say a task, split one across several models, then open every request and what it cost. ▶ <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-x-llmux-en.mp4">soma-work × llmux, 51 s</a>: every call the agent makes goes through <a href="https://github.com/2lab-ai/llmux">llmux</a>, and you can open each one. (Korean versions: <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-llmux-demo-ko.mp4">demo</a> · <a href="https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-x-llmux-ko.mp4">soma-work × llmux</a>. The multi-model part is the same Korean session in both.)</sub></p>

![The soma-work dashboard: a row of projects, then three columns (needs response, running, done) of task cards, each with its status, Slack channel and cost; one asks a question with buttons to answer, one shows its pull request and TL;DR](assets/readme/en/board.png)

<sub>The dashboard with example data. It starts in Korean: press **KO** at the top right to switch to English, or send the bot `lang en`. The recordings below are real sessions from November 2026, so some titles are in Korean and small details of the screen have changed since.</sub>

## Ask in Slack

Mention the bot in a channel. It starts a thread for the task and answers there.

![In Slack: a one-line request to the bot; it starts a thread for the task and answers there](assets/readme/en/slack.gif)

## Pick it up on the dashboard

The same request is a card on the board. Open it: in **Conversations**, your Slack message comes first, the agent's reply under it.

![On the dashboard: the card the Slack request made; opened, it shows the Slack message and the reply](assets/readme/en/pickup.gif)

## Keep going from the card

Write your next instruction in the card's message box. It goes into the same Slack thread (marked "via Dashboard"), so the agent carries on where it was.

![A follow-up typed into the opened card and sent; the agent picks it up](assets/readme/en/continue.gif)

## Watch it work

- **Conversations:** your instructions and the agent's answers.
- **Tasks:** the agent's plan. Each step is done, running or waiting.
- **Work log:** every tool call as it runs, grouped by task (your own tasks; admins see all).
- **Changes:** what the task changed in the code.

![The opened card: the conversation, then the task list, then the live work log](assets/readme/en/work.gif)

## Or start on the dashboard

- **New task:** type, **Start task**. It starts a Slack thread in the channel you pick.
- **Plan:** switch it on in New task, and the agent writes a plan first. Nothing starts until you start the plan.
- **Dictation:** press it in New task or a card's message box and speak; the words appear as you talk.

![Typing an instruction into New task and sending it; the card lands on the board in the same words](assets/readme/en/ask.gif)

![Dictation: the spoken request is written into New task as it is heard](assets/readme/en/voice.gif)

## Step in

- **When it asks:** a permission prompt or a question moves the card to **Needs response**. Answer on the card or in Slack.
- **Steer:** while it runs, ↵ queues your note as the next step; ⌘↵ (Ctrl+↵) steers it now. The chat shows the note at once with what is happening to it — waiting, processing, applied.
- **Stop or roll back:** stop it, or roll its context back to an earlier point.

## What comes back

- The PRs, issues and docs of the work, on the card. PRs and issues show their state.
- A TL;DR when the work ends.
- Cost, tokens and model, per card.

## Projects (experimental)

For work that takes many tasks over days: one chat that hands it out and reports back.

[![A project: one request in the chat becomes two tasks, and one post tells when both are finished](assets/readme/en/projects.gif)](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-en.mp4)

- **Say it once.** The project starts the tasks, or continues the one that already has the background.
- **Hear back in one place.** When tasks finish or need you, it tells you in the same chat.
- **It remembers.** Every task starts from the project's goal, instructions and memory.
- **You stay in charge.** It approves nothing by itself. Say "merge it" in the chat, and your approval goes to the task. A colleague's request waits until you allow it.

▶ [Projects film, 52 s](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-en.mp4) ([Korean UI](https://github.com/2lab-ai/soma-work/releases/download/v0.3/soma-work-projects-demo-ko.mp4)), on example data: the replies are scripted and the tasks are stand-ins. **[What projects are and how to try them](docs/misc/guides/projects.md)**. Off by default: send the bot `projects on`.

## Run it

You run it on your own machine. From source, today (Node.js 20+):

1. Create a Slack app from [`infra/slack/slack-app-manifest.json`](infra/slack/slack-app-manifest.json) and install it. Copy the bot token (`xoxb-`) and an app-level token with `connections:write` (`xapp-`).
2. Give it models: run [llmux](https://github.com/2lab-ai/llmux) on the same machine and log in to your accounts there (▶ [what llmux shows, 48 s](https://github.com/2lab-ai/llmux/releases/download/v0.2.26/llmux-intro-en.mp4)). soma-work uses it at `http://localhost:3456`; for another address set `ANTHROPIC_BASE_URL` in `.env`.
3. Build and start:

```bash
git clone https://github.com/2lab-ai/soma-work.git && cd soma-work
npm install && npm run build
cp .env.example .env    # SLACK_BOT_TOKEN, SLACK_APP_TOKEN, BASE_DIRECTORY, ADMIN_USERS (your Slack user id)
npm run dev
```

The dashboard is at `http://127.0.0.1:3000/dashboard` (port 33000 off `main`). To sign in, type `dashboard` to the bot in Slack and open the link it sends. Full guide: [Running soma-work](docs/misc/guides/setup.md).

## Only the workflow

soma-work's agent workflow, `zworkflow`, is a Claude Code plugin. Use it without Slack:

```text
/plugin marketplace add 2lab-ai/soma-work
/plugin install zworkflow@soma-work
```

Details: [zworkflow plugin README](./src/local/README.md).

## Docs

- [Running soma-work](docs/misc/guides/setup.md): install, configuration, deployment, GitHub, troubleshooting
- [Projects](docs/misc/guides/projects.md): one chat for one piece of work (experimental)
- [Commands](docs/misc/guides/commands.md): `/z`, `%`, `$` and bare commands
- [Features and architecture](docs/misc/guides/features.md): every feature in detail
- [Working on soma-work](docs/misc/guides/contributing.md): project structure, design principles, tests
- [Docs map](docs/README.md) and [ADRs](docs/adr/README.md)

If you are an AI agent working on this repository, read [`CLAUDE.md`](CLAUDE.md) and [`AGENTS.md`](AGENTS.md) first.

## License

[ISC](./LICENSE)
