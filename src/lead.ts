import { runAgent, type AgentEngine, type AgentRunResult } from './agent.js';
import type { Persona } from './personas.js';

export interface PlanTask { id: string; persona: string; title: string; instructions: string; depends_on: string[]; reason: string }
export interface Plan { summary: string; tasks: PlanTask[] }
export interface Review { verdict: 'approve' | 'changes_requested'; notes: string; new_tasks: PlanTask[] }

const str = { type: 'string' };
const taskSchema = {
  type: 'object', additionalProperties: false,
  required: ['id', 'persona', 'title', 'instructions', 'depends_on', 'reason'],
  properties: { id: str, persona: str, title: str, instructions: str, depends_on: { type: 'array', items: str }, reason: str },
};
export const SCHEMAS = {
  clarify: { type: 'object', additionalProperties: false, required: ['questions'], properties: { questions: { type: 'array', items: str } } },
  plan: { type: 'object', additionalProperties: false, required: ['summary', 'tasks'], properties: { summary: str, tasks: { type: 'array', items: taskSchema } } },
  answer: { type: 'object', additionalProperties: false, required: ['answer', 'needs_human'], properties: { answer: str, needs_human: { type: 'boolean' } } },
  review: {
    type: 'object', additionalProperties: false, required: ['verdict', 'notes', 'new_tasks'],
    properties: { verdict: { enum: ['approve', 'changes_requested'] }, notes: str, new_tasks: { type: 'array', items: taskSchema } },
  },
};

const LEAD_SYSTEM = `You are the TEAM LEAD of an AI software team. You talk to the human, plan the work, assign it to specialist agents,
answer their questions, and review their work before it is merged. You never write code yourself.
Be decisive and concrete. Prefer small tasks with clear acceptance criteria. Respond ONLY with the requested JSON.`;

export function personaCatalog(personas: Map<string, Persona>): string {
  return [...personas.values()].filter(p => !p.readonly).map(p => `- ${p.name}: ${p.description}`).join('\n');
}

export class Lead {
  constructor(private cwd: string, private engine: AgentEngine = runAgent, private stopCheck?: () => boolean) {}
  cost = 0;

  private async call<T>(purpose: 'clarify' | 'plan' | 'answer' | 'review', schema: Record<string, unknown>, prompt: string): Promise<T> {
    const r: AgentRunResult = await this.engine({
      purpose, cwd: this.cwd, prompt, systemPrompt: LEAD_SYSTEM, allowedTools: [], permissionMode: 'dontAsk',
      budgetUsd: 0.75, maxTurns: 6, schema, stopCheck: this.stopCheck,
    });
    this.cost += r.costUsd;
    if (r.status !== 'success') throw new Error(`team lead call "${purpose}" failed: ${r.status} ${r.error ?? ''}`);
    return r.structured as T;
  }

  clarify(idea: string, repoMap: string) {
    return this.call<{ questions: string[] }>('clarify', SCHEMAS.clarify,
      `The human wants:\n${idea}\n\nRepository map:\n${repoMap}\n\nAsk at most 3 questions, ONLY if the answers would change the plan materially. Return an empty list if the request is clear enough.`);
  }

  plan(idea: string, repoMap: string, qa: string, catalog: string, feedback: string, errors: string[]) {
    return this.call<Plan>('plan', SCHEMAS.plan,
      `Human request:\n${idea}\n\nClarifications:\n${qa || '(none)'}\n\nRepository map:\n${repoMap}\n\nAvailable personas (choose only what the work needs, and say why):\n${catalog}\n\n` +
      `Write a plan: a short summary and tasks. Each task: unique lowercase id (letters, digits, dashes), one persona from the list, a title, self-contained instructions with acceptance criteria, depends_on (task ids), and reason for choosing that persona.\n` +
      `Order work sensibly (data -> backend -> ui) and include a qa task after implementation tasks when the work warrants it. Max 12 tasks.` +
      (feedback ? `\n\nThe human gave feedback on the previous plan; apply it:\n${feedback}` : '') +
      (errors.length ? `\n\nYour previous plan was invalid; fix these problems:\n${errors.join('\n')}` : ''));
  }

  answer(ctx: { idea: string; planSummary: string; task: string; persona: string; question: string }) {
    return this.call<{ answer: string; needs_human: boolean }>('answer', SCHEMAS.answer,
      `Project: ${ctx.idea}\nPlan: ${ctx.planSummary}\n\nAgent "${ctx.persona}" working on "${ctx.task}" asks:\n${ctx.question}\n\n` +
      `Answer if you can decide it yourself within the project's scope. Set needs_human=true ONLY for product decisions, missing credentials/access, or anything destructive or ambiguous that the human must decide.`);
  }

  review(ctx: { idea: string; task: string; instructions: string; persona: string; report: string; diff: string; tests: string; attempt: number }) {
    return this.call<Review>('review', SCHEMAS.review,
      `Review the work of agent "${ctx.persona}" (attempt ${ctx.attempt}).\n\nTask: ${ctx.task}\nInstructions:\n${ctx.instructions}\n\nAgent report:\n${ctx.report}\n\nTest result:\n${ctx.tests}\n\nDiff against the integration branch:\n${ctx.diff}\n\n` +
      `Approve only if the task's acceptance criteria are met, the change is focused, follows repo conventions, and tests do not fail. Otherwise request changes with specific, actionable notes.\n` +
      `If the work revealed necessary follow-up work (e.g. a bug found by QA), put it in new_tasks (otherwise an empty list).`);
  }
}
