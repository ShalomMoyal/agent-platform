// Maps raw Agent SDK messages to the platform's own event vocabulary.
// This is the single place that knows the SDK's message shapes; the UI will only ever see these events.
export interface PlatformEvent { type: string; payload: Record<string, unknown> }

const clip = (s: unknown, n = 2000) => String(s ?? '').slice(0, n);

export function mapMessage(msg: any): PlatformEvent[] {
  const out: PlatformEvent[] = [];
  switch (msg?.type) {
    case 'system':
      if (msg.subtype === 'init') out.push({ type: 'session.init', payload: { sessionId: msg.session_id, model: msg.model } });
      break;
    case 'assistant':
      for (const b of msg.message?.content ?? []) {
        if (b.type === 'text' && b.text?.trim()) out.push({ type: 'assistant.text', payload: { text: clip(b.text) } });
        if (b.type === 'tool_use') out.push({ type: 'tool.use', payload: { id: b.id, name: b.name, input: b.input } });
      }
      break;
    case 'user':
      if (Array.isArray(msg.message?.content)) {
        for (const b of msg.message.content) {
          if (b.type === 'tool_result') {
            const c = Array.isArray(b.content) ? b.content.map((x: any) => x.text ?? '').join('') : b.content;
            out.push({ type: 'tool.result', payload: { toolUseId: b.tool_use_id, isError: !!b.is_error, output: clip(c, 1000) } });
          }
        }
      }
      break;
    case 'result':
      out.push({
        type: 'agent.result',
        payload: { subtype: msg.subtype, costUsd: msg.total_cost_usd, turns: msg.num_turns, result: clip(msg.result) }
      });
      break;
  }
  return out;
}

export function statusFromResult(subtype: string): 'success' | 'error' | 'budget_exceeded' | 'max_turns' {
  if (subtype === 'success') return 'success';
  if (subtype === 'error_max_budget_usd') return 'budget_exceeded';
  if (subtype === 'error_max_turns') return 'max_turns';
  return 'error';
}
