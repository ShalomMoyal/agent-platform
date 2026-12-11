import readline from 'node:readline/promises';
import { runTask } from './runner.js';
import { runProject, type Io } from './orchestrator.js';
import { eventsAfter, listProjects, listRuns, listTasks, requestStop, runStatus } from './db.js';
import { loadPersonas } from './personas.js';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string, def?: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : def; };
const positional = rest.filter((a, i) => !a.startsWith('--') && !(rest[i - 1] ?? '').startsWith('--'));
const oneLine = (v: unknown, n = 110) => String(v ?? '').replace(/\s+/g, ' ').slice(0, n);

const fmt = (e: { ts: number; agent: string; type: string; payload: string }) => {
  const p = JSON.parse(e.payload);
  const detail = p.text ?? p.question ?? p.answer ?? p.name ?? p.title ?? p.verdict ?? p.summary ?? p.output ?? p.status ?? p.message ?? p.prompt ?? p.result ?? '';
  return `${new Date(e.ts).toLocaleTimeString()}  ${e.agent.padEnd(9)} ${e.type.padEnd(15)} ${oneLine(detail)}`;
};

async function follow(runId: string) {
  let last = 0;
  for (;;) {
    for (const e of eventsAfter(runId, last)) { console.log(fmt(e)); last = e.id; }
    const s = runStatus(runId);
    if (s && s.status !== 'running') break;
    await new Promise(r => setTimeout(r, 1000));
  }
}

function terminalIo(): Io {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let queue: Promise<unknown> = Promise.resolve();            // one prompt at a time, even with parallel agents
  const prompt = <T>(fn: () => Promise<T>) => { const r = queue.then(fn); queue = r.catch(() => {}); return r; };
  return {
    say: m => console.log(m),
    ask: q => prompt(() => rl.question(`\n? ${q}\n> `)),
    confirm: q => prompt(async () => /^(y|yes|כן)/i.test((await rl.question(`\n? ${q} [y/N] `)).trim())),
  };
}

switch (cmd) {
  case 'project': {
    const [repo, ...p] = positional;
    const idea = p.join(' ');
    if (!repo || !idea) { console.error('usage: project <repo> "<what to build>" [--budget 10] [--per-task 2] [--parallel 3] [--test "npm test"]'); process.exit(1); }
    const io = terminalIo();
    const res = await runProject({
      repo, idea, io, budgetUsd: Number(flag('budget', '10')), perTaskUsd: Number(flag('per-task', '2')),
      parallel: Number(flag('parallel', '3')), testCmd: flag('test'),
      onEvent: (agent, type, payload) => {
        if (type === 'assistant.text' || type === 'tool.use' || type === 'tool.result') return;   // keep the console readable; full detail via `events`
        console.log(`  [${agent}] ${type} ${oneLine(payload.title ?? payload.task ?? payload.verdict ?? payload.question ?? payload.sha ?? '', 70)}`);
      },
    });
    console.log(`\nproject ${res.projectId}: ${res.status}`);
    process.exit(0);
  }
  case 'team': for (const p of loadPersonas(positional[0]).values()) console.log(`${p.name.padEnd(10)} ${p.source.padEnd(8)} ${p.description}`); break;
  case 'projects': for (const r of listProjects() as any[]) console.log(`${r.id}  ${r.status.padEnd(15)} $${r.cost_usd.toFixed(2)}/$${r.budget_usd}  ${oneLine(r.idea, 60)}`); break;
  case 'tasks': for (const t of listTasks(positional[0])) console.log(`${t.id.padEnd(16)} ${t.persona.padEnd(9)} ${t.status.padEnd(8)} tries=${t.attempts} $${t.cost_usd.toFixed(2)}  ${t.title}`); break;
  case 'run': {
    const [repo, ...p] = positional;
    const prompt = p.join(' ');
    if (!repo || !prompt) { console.error('usage: run <repo> "<task>" [--budget 2] [--turns 40]'); process.exit(1); }
    const res = await runTask({
      repo, prompt, budgetUsd: Number(flag('budget', '2')), maxTurns: Number(flag('turns', '40')),
      onEvent: (type, payload: any) => console.log(`${type.padEnd(15)} ${oneLine(payload?.text ?? payload?.name ?? payload?.status ?? '')}`),
    });
    console.log(`\nrun ${res.runId}: ${res.status}  cost $${res.costUsd.toFixed(4)}\nbranch ${res.branch}\nworktree ${res.worktree}`);
    break;
  }
  case 'runs': for (const r of listRuns() as any[]) console.log(`${r.id}  ${r.status.padEnd(16)} $${r.cost_usd.toFixed(3)}/$${r.budget_usd}  ${oneLine(r.prompt, 60)}`); break;
  case 'events': {
    const id = positional[0];
    if (rest.includes('--follow')) await follow(id);
    else for (const e of eventsAfter(id)) console.log(fmt(e));
    break;
  }
  case 'stop': console.log(requestStop(positional[0]) ? 'stop requested' : 'no running run or project with that id'); break;
  default: console.log('commands:\n  project <repo> "<idea>"   plan with the team lead and build it\n  team [repo]               list personas\n  projects | tasks <id> | events <id> [--follow] | stop <id>\n  run <repo> "<task>"       single engineer, no team (stage 1)');
}
