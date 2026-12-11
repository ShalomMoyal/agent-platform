import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { z } from 'zod';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { addEvent, createProject, isStopRequested, listTasks, updateProject, updateTask, upsertTask } from './db.js';
import { runAgent, type AgentEngine } from './agent.js';
import { Lead, personaCatalog, type Plan, type PlanTask } from './lead.js';
import { loadPersonas, type Persona } from './personas.js';
import { commitAll, diffForReview, git, mergeIntoIntegration, mergeToMain, syncWithIntegration, tryGit } from './git.js';

/** How the orchestrator talks to the human. The CLI implements it now; the desktop app will later. */
export interface Io {
  say(msg: string): void;
  ask(question: string): Promise<string>;       // free-text answer
  confirm(question: string): Promise<boolean>;  // yes / no
}

export interface ProjectOptions {
  repo: string; idea: string; io: Io;
  budgetUsd?: number; perTaskUsd?: number; parallel?: number; maxAttempts?: number; maxTasks?: number;
  testCmd?: string; engine?: AgentEngine; onEvent?: (agent: string, type: string, payload: any) => void;
}

interface Task extends PlanTask { status: 'pending' | 'running' | 'done' | 'failed' | 'blocked'; attempts: number; branch?: string; worktree?: string }

const TEAM_RULES = `You are part of an AI software team coordinated by a team lead. Rules:
- Work ONLY inside the current directory (your own git worktree). Follow the repository's existing conventions.
- Do not change shared contracts (API spec, DB schema docs) unless your task explicitly says so.
- Only call ask_lead when you are truly blocked or a decision is outside your task; otherwise decide and note your assumption.
- You do not need to commit; the platform commits your work. Run the relevant tests before finishing.
- When finished, call report_done exactly once with an honest summary (including anything you could not verify), then stop.`;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '\n...[truncated]' : s);

export function validatePlan(plan: Plan, personas: Map<string, Persona>, maxTasks: number, existing: string[] = []): string[] {
  const errs: string[] = [];
  const ids = new Set<string>();
  if (!plan.tasks.length) errs.push('plan has no tasks');
  if (plan.tasks.length > maxTasks) errs.push(`plan has more than ${maxTasks} tasks`);
  for (const t of plan.tasks) {
    if (!/^[a-z0-9-]+$/.test(t.id)) errs.push(`bad task id "${t.id}"`);
    if (ids.has(t.id) || existing.includes(t.id)) errs.push(`duplicate task id "${t.id}"`);
    ids.add(t.id);
    const p = personas.get(t.persona);
    if (!p || p.readonly) errs.push(`task ${t.id}: unknown or unusable persona "${t.persona}"`);
  }
  const all = new Set([...ids, ...existing]);
  for (const t of plan.tasks) for (const d of t.depends_on) if (!all.has(d)) errs.push(`task ${t.id}: depends on unknown task "${d}"`);
  // cycle check (only among the plan's own tasks)
  const state = new Map<string, number>();
  const byId = new Map(plan.tasks.map(t => [t.id, t]));
  const visit = (id: string): boolean => {
    if (state.get(id) === 1) return true;
    if (state.get(id) === 2 || !byId.has(id)) return false;
    state.set(id, 1);
    for (const d of byId.get(id)!.depends_on) if (visit(d)) return true;
    state.set(id, 2);
    return false;
  };
  if (plan.tasks.some(t => visit(t.id))) errs.push('plan has a dependency cycle');
  return errs;
}

export async function runProject(o: ProjectOptions) {
  const repo = path.resolve(o.repo);
  const engine = o.engine ?? runAgent;
  const pid = randomUUID().slice(0, 8);
  const budget = o.budgetUsd ?? 10;
  const perTask = o.perTaskUsd ?? 2;
  const maxAttempts = o.maxAttempts ?? 3;
  const maxTasks = o.maxTasks ?? 15;
  const parallel = o.parallel ?? 3;
  const { io } = o;

  const base = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  const integration = `integration/${pid}`;
  const wtRoot = path.join(path.dirname(repo), '.platform-worktrees');
  const integrationWt = path.join(wtRoot, `${path.basename(repo)}-${pid}-integration`);
  git(repo, 'worktree', 'add', '-b', integration, integrationWt);
  createProject({ id: pid, repo, idea: o.idea, budget });
  updateProject(pid, { integration_branch: integration, integration_worktree: integrationWt });

  const stop = () => isStopRequested(pid);
  const log = (agent: string, type: string, payload: Record<string, unknown> = {}) => { addEvent(pid, pid, agent, type, payload); o.onEvent?.(agent, type, payload); };
  const personas = loadPersonas(repo);
  const lead = new Lead(integrationWt, engine, stop);
  let spent = 0;
  const spend = (n: number) => { spent += n; updateProject(pid, { cost_usd: spent }); };
  const finish = (status: string) => { updateProject(pid, { status, finished_at: Date.now() }); log('lead', 'project.' + status, { costUsd: spent }); };

  log('lead', 'project.started', { idea: o.idea, integration, base, budgetUsd: budget });

  // ---- 1. analyst maps the repo ----
  io.say('Analyst is mapping the repository...');
  const analyst = personas.get('analyst')!;
  const mapRes = await engine({
    purpose: 'analyst', cwd: integrationWt, prompt: 'Map this repository now.', systemPrompt: analyst.prompt,
    allowedTools: analyst.tools, permissionMode: 'dontAsk', budgetUsd: 1, maxTurns: 25, stopCheck: stop,
    emit: (type, payload) => log('analyst', type, payload),
  });
  spend(mapRes.costUsd);
  if (mapRes.status !== 'success') { io.say(`Analyst failed (${mapRes.status}). Continuing without a repo map.`); }
  const repoMap = mapRes.status === 'success' ? mapRes.text : '(no map available)';
  updateProject(pid, { repo_map: repoMap });

  // ---- 2. clarify + plan, with human approval ----
  let qa = '';
  try {
    const { questions } = await lead.clarify(o.idea, repoMap);
    for (const q of questions.slice(0, 3)) {
      log('lead', 'lead.question', { question: q });
      const a = await io.ask(q);
      qa += `Q: ${q}\nA: ${a}\n`;
    }
  } catch (e: any) { io.say(`(skipping clarification: ${e.message})`); }

  let plan: Plan | null = null;
  let feedback = '';
  for (let round = 0; round < 4 && !plan; round++) {
    let candidate: Plan | null = null;
    let errors: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      candidate = await lead.plan(o.idea, repoMap, qa, personaCatalog(personas), feedback, errors);
      errors = validatePlan(candidate, personas, maxTasks);
      if (!errors.length) break;
    }
    if (errors.length) { spend(lead.cost); updateProject(pid, { status: 'failed' }); throw new Error('lead could not produce a valid plan: ' + errors.join('; ')); }
    log('lead', 'lead.plan', { summary: candidate!.summary, tasks: candidate!.tasks });
    io.say(`\nPLAN: ${candidate!.summary}\n` + candidate!.tasks.map(t => `  [${t.id}] ${t.persona}: ${t.title}${t.depends_on.length ? '  (after ' + t.depends_on.join(', ') + ')' : ''}\n      why: ${t.reason}`).join('\n'));
    if (await io.confirm('Approve this plan?')) { plan = candidate; break; }
    feedback = (await io.ask('What should change? (empty = cancel)')).trim();
    if (!feedback) { spend(lead.cost); finish('stopped'); return { projectId: pid, status: 'stopped' as const, integration, tasks: [] }; }
  }
  spend(lead.cost); lead.cost = 0;
  if (!plan) { finish('stopped'); return { projectId: pid, status: 'stopped' as const, integration, tasks: [] }; }
  updateProject(pid, { plan: JSON.stringify(plan), status: 'running' });

  // ---- 3. schedule and execute ----
  const tasks = new Map<string, Task>();
  const addTasks = (ts: PlanTask[]) => ts.forEach(t => {
    tasks.set(t.id, { ...t, status: 'pending', attempts: 0 });
    upsertTask({ project: pid, id: t.id, persona: t.persona, title: t.title, instructions: t.instructions, dependsOn: t.depends_on });
  });
  addTasks(plan.tasks);

  let chain: Promise<unknown> = Promise.resolve();                       // serializes git writes and human prompts
  const serial = <T>(fn: () => Promise<T> | T): Promise<T> => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };
  const budgetLeft = () => budget - spent - lead.cost;

  const planOverview = () => [...tasks.values()].map(t => `${t.id} (${t.persona}): ${t.title} [${t.status}]`).join('\n');

  function teamServer(t: Task, reports: Map<string, any>) {
    return createSdkMcpServer({
      name: 'team',
      tools: [
        tool('ask_lead', 'Ask the team lead a question when you are blocked or a decision is outside your task.', { question: z.string() }, async ({ question }) => {
          log(t.persona, 'agent.question', { task: t.id, question });
          let answer: string;
          try {
            const r = await lead.answer({ idea: o.idea, planSummary: plan!.summary, task: t.title, persona: t.persona, question });
            answer = r.answer;
            if (r.needs_human) { answer = await serial(() => io.ask(`[${t.persona}/${t.id}] ${question}\n(lead: ${r.answer})`)); }
          } catch (e: any) { answer = 'The lead is unavailable. Make the most reasonable assumption, state it in your report, and continue.'; }
          log('lead', 'lead.answer', { task: t.id, answer });
          return { content: [{ type: 'text' as const, text: answer }] };
        }),
        tool('report_done', 'Call exactly once when you are finished.',
          { summary: z.string(), files_changed: z.array(z.string()), verification: z.string(), issues: z.array(z.string()) },
          async (a) => { reports.set(t.id, a); log(t.persona, 'agent.report', { task: t.id, ...a }); return { content: [{ type: 'text' as const, text: 'Report received. Stop now.' }] }; }),
      ],
    });
  }

  function runTests(wt: string): { ran: boolean; ok: boolean; output: string } {
    if (!o.testCmd) return { ran: false, ok: true, output: '(no test command configured)' };
    try { return { ran: true, ok: true, output: clip(execSync(o.testCmd, { cwd: wt, encoding: 'utf8', timeout: 600000, stdio: 'pipe' }), 3000) }; }
    catch (e: any) { return { ran: true, ok: false, output: clip(String(e.stdout ?? '') + String(e.stderr ?? e.message), 3000) }; }
  }

  async function execute(t: Task) {
    const persona = personas.get(t.persona)!;
    t.branch = `task/${pid}-${t.id}`;
    t.worktree = path.join(wtRoot, `${path.basename(repo)}-${pid}-${t.id}`);
    await serial(() => git(repo, 'worktree', 'add', '-b', t.branch!, t.worktree!, integration));
    updateTask(pid, t.id, { status: 'running', branch: t.branch!, worktree: t.worktree! });
    log('lead', 'task.assigned', { task: t.id, persona: t.persona, title: t.title, branch: t.branch });

    const reports = new Map<string, any>();
    let feedback = '';
    let taskCost = 0;
    while (t.attempts < maxAttempts && !stop()) {
      t.attempts++;
      updateTask(pid, t.id, { attempts: t.attempts });
      const prompt = `# Task ${t.id}: ${t.title}\n\n${t.instructions}\n\n## Project\n${o.idea}\n\n## Repository map\n${clip(repoMap, 5000)}\n\n## Team plan\n${planOverview()}\n` +
        (feedback ? `\n## Feedback from the team lead (attempt ${t.attempts})\n${feedback}\nAddress it fully.\n` : '');
      const res = await engine({
        purpose: 'task', cwd: t.worktree!, prompt, systemPrompt: `${TEAM_RULES}\n\n${persona.prompt}`,
        allowedTools: [...persona.tools, 'mcp__team__ask_lead', 'mcp__team__report_done'], permissionMode: 'acceptEdits',
        mcpServers: { team: teamServer(t, reports) }, budgetUsd: Math.max(0.1, Math.min(perTask, budgetLeft())), maxTurns: 60, stopCheck: stop,
        emit: (type, payload) => log(t.persona, type, { task: t.id, ...payload }),
      });
      taskCost += res.costUsd; spend(res.costUsd); updateTask(pid, t.id, { cost_usd: taskCost });
      if (res.status === 'stopped') break;
      if (res.status !== 'success') { log('lead', 'task.agent_failed', { task: t.id, status: res.status, error: res.error }); feedback = `Your previous run ended with "${res.status}". Continue from the current state of the files and finish the task.`; if (res.status === 'budget_exceeded') break; continue; }

      const sha = commitAll(t.worktree!, `${t.persona}: ${t.title} (attempt ${t.attempts})`);
      if (sha) log(t.persona, 'git.commit', { task: t.id, branch: t.branch, sha });

      const sync = syncWithIntegration(t.worktree!, integration);
      if (!sync.ok) { feedback = `Merge conflict with the integration branch in: ${sync.files.join(', ')}. Resolve the conflicts (keep both sides' intent), run tests, and finish.`; log('lead', 'task.conflict', { task: t.id, files: sync.files }); continue; }

      const tests = runTests(t.worktree!);
      if (tests.ran) log('lead', 'task.tests', { task: t.id, ok: tests.ok, output: tests.output });
      const report = reports.get(t.id);
      const review = await lead.review({
        idea: o.idea, task: t.title, instructions: t.instructions, persona: t.persona, attempt: t.attempts,
        report: report ? JSON.stringify(report, null, 1) : res.text || '(no report)',
        diff: diffForReview(t.worktree!, integration), tests: `${tests.ran ? (tests.ok ? 'PASS' : 'FAIL') : 'not run'}\n${tests.output}`,
      }).catch((e: Error) => ({ verdict: 'changes_requested' as const, notes: `review failed: ${e.message}`, new_tasks: [] as PlanTask[] }));
      spend(lead.cost); lead.cost = 0;
      if (tests.ran && !tests.ok) { review.verdict = 'changes_requested'; review.notes = `Tests are failing:\n${tests.output}\n${review.notes}`; }
      log('lead', 'lead.review', { task: t.id, verdict: review.verdict, notes: review.notes });

      if (review.new_tasks.length) {
        const errs = validatePlan({ summary: '', tasks: review.new_tasks }, personas, maxTasks, [...tasks.keys()]);
        if (!errs.length && tasks.size + review.new_tasks.length <= maxTasks) { addTasks(review.new_tasks); log('lead', 'tasks.added', { tasks: review.new_tasks.map(x => x.id) }); }
        else log('lead', 'tasks.rejected', { errors: errs });
      }
      if (review.verdict === 'approve') {
        const m = await serial(() => mergeIntoIntegration(integrationWt, t.branch!, `Merge ${t.id}: ${t.title}`));
        if (m.ok) { t.status = 'done'; updateTask(pid, t.id, { status: 'done', report: JSON.stringify(report ?? { summary: res.text }) }); log('lead', 'task.merged', { task: t.id, into: integration }); return; }
        feedback = `Merging into the integration branch failed: ${m.out}. Sync with the integration branch and fix.`; continue;
      }
      feedback = review.notes;
    }
    t.status = 'failed'; updateTask(pid, t.id, { status: 'failed' });
    log('lead', 'task.failed', { task: t.id, attempts: t.attempts });
    io.say(`Task ${t.id} (${t.title}) failed after ${t.attempts} attempt(s).`);
  }

  const running = new Set<Promise<void>>();
  for (;;) {
    if (stop()) break;
    if (budgetLeft() < 0.25) { log('lead', 'budget.exhausted', { spent }); io.say('Project budget exhausted; not starting new tasks.'); break; }
    const ready = [...tasks.values()].filter(t => t.status === 'pending' && t.depends_on.every(d => tasks.get(d)?.status === 'done'));
    for (const t of ready) {
      if (running.size >= parallel) break;
      t.status = 'running';
      const p: Promise<void> = execute(t).catch((e: Error) => { t.status = 'failed'; updateTask(pid, t.id, { status: 'failed' }); log('lead', 'task.error', { task: t.id, message: e.message }); })
        .finally(() => { running.delete(p); });
      running.add(p);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  await Promise.allSettled(running);
  for (const t of tasks.values()) if (t.status === 'pending') { t.status = 'blocked'; updateTask(pid, t.id, { status: 'blocked' }); }

  // ---- 4. hand over ----
  const summary = [...tasks.values()].map(t => `  ${t.status.padEnd(8)} ${t.id}: ${t.title}`).join('\n');
  if (stop()) { finish('stopped'); return { projectId: pid, status: 'stopped' as const, integration, tasks: listTasks(pid) }; }
  if ([...tasks.values()].some(t => t.status !== 'done')) {
    finish('failed');
    io.say(`\nProject incomplete. Integration branch ${integration} holds the finished work.\n${summary}`);
    return { projectId: pid, status: 'failed' as const, integration, tasks: listTasks(pid) };
  }
  updateProject(pid, { status: 'ready_for_main' });
  log('lead', 'project.ready_for_main', { integration, costUsd: spent });
  io.say(`\nAll tasks done and merged into ${integration} (cost $${spent.toFixed(2)}).\n${summary}\nReview: git diff ${base}...${integration}`);
  if (await serial(() => io.confirm(`Merge ${integration} into ${base}?`))) {
    const r = mergeToMain(repo, integration, base, `Merge ${integration}: ${o.idea.slice(0, 60)}`);
    io.say(r.message);
    if (r.ok) { finish('merged'); return { projectId: pid, status: 'merged' as const, integration, tasks: listTasks(pid) }; }
  }
  return { projectId: pid, status: 'ready_for_main' as const, integration, tasks: listTasks(pid) };
}
