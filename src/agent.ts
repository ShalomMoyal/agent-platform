import { query } from '@anthropic-ai/claude-agent-sdk';
import { mapMessage, statusFromResult } from './events.js';

export type Purpose = 'engineer' | 'analyst' | 'clarify' | 'plan' | 'answer' | 'review' | 'task';

export interface AgentRunOpts {
  purpose: Purpose;
  cwd: string;
  prompt: string;
  systemPrompt: string;
  allowedTools: string[];
  permissionMode: 'acceptEdits' | 'dontAsk';
  mcpServers?: Record<string, any>;
  budgetUsd: number;
  maxTurns: number;
  schema?: Record<string, unknown>;          // ask for structured JSON output
  stopCheck?: () => boolean;                 // polled; true aborts the run
  emit?: (type: string, payload: Record<string, unknown>) => void;
}

export interface AgentRunResult {
  status: 'success' | 'error' | 'budget_exceeded' | 'max_turns' | 'stopped';
  costUsd: number;
  text: string;
  structured?: any;
  error?: string;
}

/** An engine runs one agent session. Tests inject a fake one; production uses runAgent. */
export type AgentEngine = (o: AgentRunOpts) => Promise<AgentRunResult>;

export const runAgent: AgentEngine = async (o) => {
  const ac = new AbortController();
  const poll = setInterval(() => { if (o.stopCheck?.()) ac.abort(); }, 1000);
  const res: AgentRunResult = { status: 'error', costUsd: 0, text: '' };
  try {
    const q = query({
      prompt: o.prompt,
      options: {
        cwd: o.cwd,
        systemPrompt: o.systemPrompt,
        settingSources: ['project'],          // the target repo's own CLAUDE.md / conventions
        allowedTools: o.allowedTools,
        permissionMode: o.permissionMode,
        mcpServers: o.mcpServers,
        maxBudgetUsd: o.budgetUsd,            // hard cost cap
        maxTurns: o.maxTurns,                 // hard turn cap
        abortController: ac,
        ...(o.schema ? { outputFormat: { type: 'json_schema' as const, schema: o.schema } } : {}),
      },
    });
    for await (const msg of q) {
      for (const ev of mapMessage(msg)) {
        o.emit?.(ev.type, ev.payload);
        if (ev.type === 'agent.result') {
          res.costUsd = Number(ev.payload.costUsd ?? 0);
          res.status = statusFromResult(String(ev.payload.subtype));
          res.text = String(ev.payload.result ?? '');
        }
      }
      if ((msg as any).type === 'result' && (msg as any).structured_output !== undefined) res.structured = (msg as any).structured_output;
    }
  } catch (err: any) {
    if (ac.signal.aborted || o.stopCheck?.()) res.status = 'stopped';
    else { res.status = 'error'; res.error = String(err?.message ?? err); }
  } finally { clearInterval(poll); }
  if (res.status === 'success' && o.schema && res.structured === undefined) { res.status = 'error'; res.error = 'no structured output returned'; }
  return res;
};
