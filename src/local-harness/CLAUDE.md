# local — soma-work harness plugin (CLAUDE.md)

`src/local-harness/` is a Claude Code plugin named **`local`**. soma-work bundles it and loads it by default
(`src/plugin/bundled.ts`, `src/plugin/defaults.ts`); the build copies it to `dist/local-harness`.
It is **not** in `.claude-plugin/marketplace.json` — nobody outside soma-work installs it.

## What goes here, what goes to zworkflow

- **Here**: a skill that needs the soma-work harness — the session task card through the model-command MCP
  (`GET_SESSION`, `UPDATE_SESSION`), the dashboard, the host's turn-end summary (`auto-es`); the bot's cron MCP
  (`cron`); its memory (`learn`); its personal-skill store (`using-user-skills`).
- **zworkflow (`src/local`)**: everything that works in plain Claude Code. It must not teach a harness call
  (`src/plugin/__tests__/harness-plugin.test.ts` fails on `GET_SESSION` / `UPDATE_SESSION` in a zworkflow `.md`).
- A harness skill wraps the portable one instead of copying it: `local:auto-es` runs `zworkflow:es`, then adds the
  harness rules.
- One name, one owner: a skill name here never repeats a zworkflow skill name (the `local:` key resolves both).

## Names

Write a skill, agent or command by the plugin it lives in: `zworkflow:<name>` for `src/local`, `local:<name>` for this
folder. These are the names the Skill and Agent tools use, and `src/__tests__/skill-refs.test.ts` checks them. In a Slack
message `$zworkflow:<skill>` reads `src/local/skills`; `$local:<skill>` also works for both plugins (`src/local/skills`
first, then here).

## ⚠️ Bump the version

Change anything under `src/local-harness/` → bump `.claude-plugin/plugin.json` `version` in the same commit
(patch: wording/fix · minor: a new skill or rule · major: a breaking change).
