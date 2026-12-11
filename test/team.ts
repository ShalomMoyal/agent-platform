// End-to-end test of the whole stage-2 flow with a FAKE engine (no API key, no network).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AgentEngine } from '../src/agent.js';
import { parsePersona, loadPersonas } from '../src/personas.js';
import { validatePlan, runProject, type Io } from '../src/orchestrator.js';
import { listTasks } from '../src/db.js';

const sh = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

// ---- persona parsing & validation
assert.throws(() => parsePersona('no frontmatter', 'builtin'));
assert.throws(() => parsePersona('---\nname: x\n---\nbody', 'builtin'), /description/);
const personas = loadPersonas();
assert.ok(personas.has('analyst') && personas.get('analyst')!.readonly && personas.has('backend'));

const t = (id: string, persona: string, deps: string[] = []) => ({ id, persona, title: id, instructions: 'x', depends_on: deps, reason: 'r' });
assert.deepEqual(validatePlan({ summary: '', tasks: [t('a', 'backend'), t('b', 'ui', ['a'])] }, personas, 10), []);
assert.match(validatePlan({ summary: '', tasks: [t('a', 'backend', ['b']), t('b', 'ui', ['a'])] }, personas, 10).join(), /cycle/);
assert.match(validatePlan({ summary: '', tasks: [t('a', 'nobody')] }, personas, 10).join(), /persona/);
assert.match(validatePlan({ summary: '', tasks: [t('a', 'analyst')] }, personas, 10).join(), /persona/);
assert.match(validatePlan({ summary: '', tasks: [t('a', 'backend', ['zzz'])] }, personas, 10).join(), /unknown task/);

// ---- full project run with a scripted engine
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plat-'));
const repo = path.join(root, 'app');
fs.mkdirSync(repo);
sh(repo, 'init', '-q', '-b', 'main'); sh(repo, 'config', 'user.email', 't@t'); sh(repo, 'config', 'user.name', 't');
fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'init');

const reviewsOfUi: string[] = [];
const engine: AgentEngine = async (o) => {
  const ok = (extra: object) => ({ status: 'success' as const, costUsd: 0.01, text: 'done', ...extra });
  switch (o.purpose) {
    case 'analyst': return ok({ text: 'Tiny repo. No tests.' });
    case 'clarify': return ok({ structured: { questions: ['Which database?'] } });
    case 'plan': return ok({ structured: { summary: 'API, UI, then QA', tasks: [t('api', 'backend'), t('screen', 'ui', ['api']), t('qa-run', 'qa', ['api', 'screen'])] } });
    case 'task': {
      const id = /# Task ([a-z0-9-]+):/.exec(o.prompt)![1];
      fs.writeFileSync(path.join(o.cwd, `${id}.txt`), `work for ${id}\n`);
      return ok({});
    }
    case 'review': {
      const isUi = /Task: screen/.test(o.prompt);
      if (isUi) reviewsOfUi.push('x');
      const approve = !(isUi && reviewsOfUi.length === 1);       // reject the UI task once
      return ok({ structured: { verdict: approve ? 'approve' : 'changes_requested', notes: approve ? 'ok' : 'add an empty state', new_tasks: [] } });
    }
    default: return ok({ structured: { answer: 'yes', needs_human: false } });
  }
};

const asked: string[] = [];
const io: Io = {
  say: () => {},
  ask: async q => { asked.push(q); return 'Postgres'; },
  confirm: async () => true,
};

const res = await runProject({ repo, idea: 'Build a thing', io, engine, budgetUsd: 5, parallel: 2 });
assert.equal(res.status, 'merged');
assert.deepEqual(asked, ['Which database?']);
const tasks = listTasks(res.projectId);
assert.deepEqual(tasks.map(x => x.status), ['done', 'done', 'done']);
assert.equal(tasks.find(x => x.id === 'screen')!.attempts, 2);          // rejected once, then approved
for (const f of ['api.txt', 'screen.txt', 'qa-run.txt']) assert.ok(fs.existsSync(path.join(repo, f)), `${f} should be on main`);
assert.match(sh(repo, 'log', '--oneline', '-1'), /Merge integration/);

// ---- human says no to merging into main: main stays untouched
const repo2 = path.join(root, 'app2');
fs.mkdirSync(repo2);
sh(repo2, 'init', '-q', '-b', 'main'); sh(repo2, 'config', 'user.email', 't@t'); sh(repo2, 'config', 'user.name', 't');
fs.writeFileSync(path.join(repo2, 'README.md'), 'hi\n'); sh(repo2, 'add', '-A'); sh(repo2, 'commit', '-qm', 'init');
let confirms = 0;
const res2 = await runProject({ repo: repo2, idea: 'Another', engine, io: { ...io, confirm: async () => ++confirms === 1 } });  // approve plan, refuse main
assert.equal(res2.status, 'ready_for_main');
assert.ok(!fs.existsSync(path.join(repo2, 'api.txt')));
assert.ok(sh(repo2, 'branch', '--list', 'integration/*').includes('integration/'));
console.log('team tests passed');
