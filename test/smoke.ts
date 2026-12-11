import assert from 'node:assert/strict';
import { mapMessage, statusFromResult } from '../src/events.js';
import { addEvent, createRun, eventsAfter, finishRun, isStopRequested, requestStop, runStatus } from '../src/db.js';

// 1. SDK message -> platform events
const evs = mapMessage({ type: 'assistant', message: { content: [
  { type: 'text', text: 'working' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } });
assert.deepEqual(evs.map(e => e.type), ['assistant.text', 'tool.use']);
assert.equal(mapMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } })[0].type, 'tool.result');
const res = mapMessage({ type: 'result', subtype: 'error_max_budget_usd', total_cost_usd: 2.01, num_turns: 9 })[0];
assert.equal(statusFromResult(String(res.payload.subtype)), 'budget_exceeded');

// 2. persistence, tenant scoping, stop flag
createRun({ id: 'smoke01', project: 'p', repo: '/x', branch: 'b', worktree: '/w', prompt: 'hi', budget: 1 });
addEvent('smoke01', 'p', 'engineer', 'tool.use', { name: 'Bash' });
assert.equal(eventsAfter('smoke01').length, 1);
assert.equal(isStopRequested('smoke01'), false);
assert.equal(requestStop('smoke01'), true);
assert.equal(isStopRequested('smoke01'), true);
finishRun('smoke01', 'stopped', 0.5);
assert.equal(runStatus('smoke01')?.status, 'stopped');
assert.equal(requestStop('smoke01'), false); // already finished
console.log('smoke tests passed');
