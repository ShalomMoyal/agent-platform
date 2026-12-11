# agent-platform — Stage 2 (team lead, personas, team workflow)

A team lead plans with you, picks specialist agents from a persona library, hands out work on separate git branches,
answers their questions, reviews every result, merges into an integration branch, and asks YOU before anything reaches main.

## Setup
    npm install                              # Node >= 22.13
    export ANTHROPIC_API_KEY=sk-ant-...      # or be logged in to Claude Code

## Build something with the team
    npm run cli -- project <path-to-git-repo> "add user login with email + password" --test "npm test" --budget 10

Flow:
1. **Analyst** maps the repo (read-only).
2. **Team lead** asks up to 3 clarifying questions, then proposes a plan: tasks, chosen personas (with the reason), dependencies.
   You approve, or give feedback and it re-plans.
3. **Agents** each get a branch + worktree (`task/<project>-<task>`), run in parallel when independent, and can use
   `ask_lead` (the lead answers, or escalates to you) and `report_done`.
4. **Lead reviews** each result (diff + your test command). Failing tests can never be approved. Changes are sent back
   (max 3 attempts); approved work merges into `integration/<project>`. Conflicts go back to the agent to resolve.
5. When everything is done you are asked: **merge integration into main?** Nothing reaches main without your yes.

Other commands: `team [repo]` (list personas) · `projects` · `tasks <id>` · `events <id> [--follow]` · `stop <id>` · `run <repo> "<task>"` (single engineer, stage 1)

## Personas
Built-in: `personas/*.md` (analyst, backend, ui, data, qa, debugger, security, devops).
Add or override per project: `<repo>/.platform/personas/<name>.md`:

    ---
    name: rails-backend
    description: When to use me (the lead reads this to choose the team)
    tools: Read, Edit, Write, Bash, Glob, Grep      # optional
    ---
    Your instructions...

## Guard rails
- Hard budget per project (`--budget`) and per task (`--per-task`), plus turn caps; the project stops scheduling when money runs out.
- Stop anytime: `stop <projectId>` from another terminal.
- Plan validation (unknown personas, cycles, size limit) and a cap on tasks the lead can add.
- Everything is an event in SQLite (`tenant_id` on every table) — this is what the desktop UI will render.

## Checks
    npm run typecheck
    npm test       # persona parsing, plan validation, and a full multi-agent project run with a scripted fake engine

## Not yet verified (be honest with yourself)
- The full flow against the REAL API has not been run (no key was available). The plumbing is tested end to end with a fake engine;
  the real model behaviour (plan quality, review strictness, `ask_lead` / `report_done` tool use) is the first thing to try.
  Start with a small repo and a small task, `--budget 3`.
- Agents run on your machine with Bash allowed, no container isolation yet (stage 5). Use repos you trust.
- Merge into main requires main checked out and clean in the repo folder.
