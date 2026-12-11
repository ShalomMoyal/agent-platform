// Stage-1 command: one engineer, one task, one worktree. Kept for quick single-agent runs.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { addEvent, createRun, finishRun, isStopRequested, type RunStatus } from './db.js';
import { runAgent, type AgentEngine } from './agent.js';
import { commitAll } from './git.js';

export interface RunOptions {
  repo: string; prompt: string; project?: string; budgetUsd?: number; maxTurns?: number;
  agent?: string; engine?: AgentEngine; onEvent?: (type: string, payload: unknown) => void;
}

const ENGINEER_PROMPT = `You are a senior software engineer on a team. Work ONLY inside the current directory.
Follow the conventions you find in the existing code (style, structure, tests). Make small, focused changes.
Run the project's tests when they exist. When done, reply with a short report: what changed, how you verified it, open issues.`;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

export async function runTask(o: RunOptions): Promise<{ runId: string; status: RunStatus; costUsd: number; branch: string; worktree: string }> {
  const repo = path.resolve(o.repo);
  const project = o.project ?? path.basename(repo);
  const agent = o.agent ?? 'engineer';
  const budget = o.budgetUsd ?? 2;
  const runId = randomUUID().slice(0, 8);
  const branch = `agent/${runId}`;
  const worktree = path.join(path.dirname(repo), '.platform-worktrees', `${path.basename(repo)}-${runId}`);

  git(repo, 'worktree', 'add', '-b', branch, worktree);
  createRun({ id: runId, project, repo, branch, worktree, prompt: o.prompt, budget });
  const emit = (type: string, payload: unknown) => { addEvent(runId, project, agent, type, payload); o.onEvent?.(type, payload); };
  emit('run.started', { prompt: o.prompt, branch, worktree, budgetUsd: budget });

  const res = await (o.engine ?? runAgent)({
    purpose: 'engineer', cwd: worktree, prompt: o.prompt, systemPrompt: ENGINEER_PROMPT,
    allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'], permissionMode: 'acceptEdits',
    budgetUsd: budget, maxTurns: o.maxTurns ?? 40, stopCheck: () => isStopRequested(runId), emit,
  });
  if (res.error) emit('run.error', { message: res.error });

  try {
    const sha = commitAll(worktree, `agent ${runId}: ${o.prompt.slice(0, 60)}`);
    if (sha) emit('git.commit', { branch, sha });
  } catch (err: any) { emit('git.commit_failed', { message: String(err?.message ?? err) }); }

  const status = res.status as RunStatus;
  finishRun(runId, status, res.costUsd);
  emit('run.finished', { status, costUsd: res.costUsd });
  return { runId, status, costUsd: res.costUsd, branch, worktree };
}
