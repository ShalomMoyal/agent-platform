import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

export const TENANT_ID = process.env.TENANT_ID ?? 'local';
const DB_PATH = process.env.PLATFORM_DB ?? path.join(process.cwd(), 'platform.db');

export const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  branch TEXT,
  worktree TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,              -- running | success | error | stopped | budget_exceeded | max_turns
  budget_usd REAL NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  stop_requested INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, repo TEXT NOT NULL, idea TEXT NOT NULL,
  status TEXT NOT NULL,          -- planning | running | ready_for_main | merged | failed | stopped
  integration_branch TEXT, integration_worktree TEXT, repo_map TEXT, plan TEXT,
  budget_usd REAL NOT NULL, cost_usd REAL NOT NULL DEFAULT 0, stop_requested INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT NOT NULL, project_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
  persona TEXT NOT NULL, title TEXT NOT NULL, instructions TEXT NOT NULL, depends_on TEXT NOT NULL,
  status TEXT NOT NULL,          -- pending | running | done | failed | blocked
  branch TEXT, worktree TEXT, attempts INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
  report TEXT, PRIMARY KEY (project_id, id)
);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
CREATE INDEX IF NOT EXISTS idx_runs_tenant ON runs(tenant_id, created_at);
`);

export type RunStatus = 'running' | 'success' | 'error' | 'stopped' | 'budget_exceeded' | 'max_turns';

export function createRun(r: { id: string; project: string; repo: string; branch: string; worktree: string; prompt: string; budget: number }) {
  db.prepare(`INSERT INTO runs (id,tenant_id,project_id,repo,branch,worktree,prompt,status,budget_usd,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(r.id, TENANT_ID, r.project, r.repo, r.branch, r.worktree, r.prompt, 'running', r.budget, Date.now());
}

export function finishRun(id: string, status: RunStatus, cost: number) {
  db.prepare(`UPDATE runs SET status=?, cost_usd=?, finished_at=? WHERE id=? AND tenant_id=?`)
    .run(status, cost, Date.now(), id, TENANT_ID);
}

export function addEvent(runId: string, project: string, agent: string, type: string, payload: unknown) {
  db.prepare(`INSERT INTO events (tenant_id,project_id,run_id,agent,type,payload,ts) VALUES (?,?,?,?,?,?,?)`)
    .run(TENANT_ID, project, runId, agent, type, JSON.stringify(payload), Date.now());
}

export function requestStop(id: string): boolean {
  const a = db.prepare(`UPDATE runs SET stop_requested=1 WHERE id=? AND tenant_id=? AND status='running'`).run(id, TENANT_ID);
  const b = db.prepare(`UPDATE projects SET stop_requested=1 WHERE id=? AND tenant_id=? AND status IN ('planning','running')`).run(id, TENANT_ID);
  return Number(a.changes) + Number(b.changes) > 0;
}

export function isStopRequested(id: string): boolean {
  const r = db.prepare(`SELECT stop_requested FROM runs WHERE id=? AND tenant_id=?`).get(id, TENANT_ID) as { stop_requested: number } | undefined;
  const p = db.prepare(`SELECT stop_requested FROM projects WHERE id=? AND tenant_id=?`).get(id, TENANT_ID) as { stop_requested: number } | undefined;
  return !!(r?.stop_requested || p?.stop_requested);
}

// ---- projects & tasks (stage 2) ----
const PROJECT_COLS = new Set(['status','integration_branch','integration_worktree','repo_map','plan','cost_usd','finished_at']);
const TASK_COLS = new Set(['status','branch','worktree','attempts','cost_usd','report','title','instructions','persona','depends_on']);

export function createProject(p: { id: string; repo: string; idea: string; budget: number }) {
  db.prepare(`INSERT INTO projects (id,tenant_id,repo,idea,status,budget_usd,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(p.id, TENANT_ID, p.repo, p.idea, 'planning', p.budget, Date.now());
}
export function updateProject(id: string, patch: Record<string, string | number | null>) {
  for (const [k, v] of Object.entries(patch)) {
    if (!PROJECT_COLS.has(k)) throw new Error(`bad project column ${k}`);
    db.prepare(`UPDATE projects SET ${k}=? WHERE id=? AND tenant_id=?`).run(v, id, TENANT_ID);
  }
}
export function listProjects() {
  return db.prepare(`SELECT id,status,cost_usd,budget_usd,created_at,idea FROM projects WHERE tenant_id=? ORDER BY created_at DESC LIMIT 20`).all(TENANT_ID);
}
export function upsertTask(t: { id: string; project: string; persona: string; title: string; instructions: string; dependsOn: string[] }) {
  db.prepare(`INSERT OR REPLACE INTO tasks (id,project_id,tenant_id,persona,title,instructions,depends_on,status) VALUES (?,?,?,?,?,?,?,'pending')`)
    .run(t.id, t.project, TENANT_ID, t.persona, t.title, t.instructions, JSON.stringify(t.dependsOn));
}
export function updateTask(project: string, id: string, patch: Record<string, string | number | null>) {
  for (const [k, v] of Object.entries(patch)) {
    if (!TASK_COLS.has(k)) throw new Error(`bad task column ${k}`);
    db.prepare(`UPDATE tasks SET ${k}=? WHERE project_id=? AND id=? AND tenant_id=?`).run(v, project, id, TENANT_ID);
  }
}
export function listTasks(project: string) {
  return db.prepare(`SELECT id,persona,title,status,attempts,cost_usd,branch,depends_on FROM tasks WHERE project_id=? AND tenant_id=? ORDER BY rowid`).all(project, TENANT_ID) as
    { id: string; persona: string; title: string; status: string; attempts: number; cost_usd: number; branch: string | null; depends_on: string }[];
}

export function listRuns() {
  return db.prepare(`SELECT id,project_id,status,cost_usd,budget_usd,created_at,prompt FROM runs WHERE tenant_id=? ORDER BY created_at DESC LIMIT 20`).all(TENANT_ID);
}

export function eventsAfter(runId: string, afterId = 0) {
  return db.prepare(`SELECT id,agent,type,payload,ts FROM events WHERE tenant_id=? AND run_id=? AND id>? ORDER BY id`)
    .all(TENANT_ID, runId, afterId) as { id: number; agent: string; type: string; payload: string; ts: number }[];
}

export function runStatus(runId: string) {
  return db.prepare(`SELECT status,cost_usd FROM runs WHERE id=? AND tenant_id=?`).get(runId, TENANT_ID) as { status: RunStatus; cost_usd: number } | undefined;
}
