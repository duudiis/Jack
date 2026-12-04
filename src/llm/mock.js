// A stand-in model for running the whole bot without an API key: tests, the simulator, wiring checks.
// Set a role's provider to "mock". Tests replace `handler` to script exact replies.

import { nameRegex } from '../config.js';

function blank(schema) {
  if (!schema) return null;
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case 'object':
      return Object.fromEntries(Object.entries(schema.properties || {}).map(([k, v]) => [k, blank(v)]));
    case 'array':
      return [];
    case 'number':
    case 'integer':
      return 0;
    case 'boolean':
      return false;
    default:
      return '';
  }
}

export class MockProvider {
  name = 'mock';

  constructor() {
    this.calls = [];
    this.handler = null; // async ({kind, role, system, user, conversation, tools, schema}) => reply | undefined
  }

  async json(req) {
    this.calls.push({ kind: 'json', ...req });
    const scripted = await this.handler?.({ kind: 'json', ...req });
    if (scripted !== undefined) return scripted;
    const out = blank(req.schema);
    if (req.role === 'gate') {
      const last = String(req.user || '').trim().split('\n').filter((l) => /^\[\d\d:\d\d:\d\d\] [^*]/.test(l)).pop() || '';
      const named = nameRegex().test(last);
      Object.assign(out, { decision: named ? 'respond' : 'quiet', kind: named ? 'addressed' : 'none', confidence: named ? 1 : 0, reason: 'mock' });
    }
    return out;
  }

  async chat(req) {
    this.calls.push({ kind: 'chat', ...req });
    const scripted = await this.handler?.({ kind: 'chat', ...req });
    let fallback = { text: 'Beleza. Tô aqui.' };
    if (req.role === 'gate') {
      // the gate answers one line: respond when the last spoken line contains the name
      const last = String(req.conversation.at(-1)?.text || '').trim().split('\n').filter((l) => /^\[\d\d:\d\d:\d\d\] [^*]/.test(l)).pop() || '';
      fallback = { text: nameRegex().test(last) ? 'respond addressed 1 name' : 'quiet none 0 mock' };
    }
    const reply = scripted !== undefined ? scripted : fallback;
    const res = typeof reply === 'string' ? { text: reply } : reply;
    const text = res.text || '';
    // stream in small pieces so sentence splitting and interruption are exercised
    for (const piece of text.match(/\S+\s*/g) || []) {
      if (req.signal?.aborted) return { aborted: true, text: '', toolCalls: [], stop: 'aborted' };
      req.onText?.(piece);
      await new Promise((r) => setTimeout(r, res.delay ?? 2));
    }
    const toolCalls = (res.toolCalls || []).map((c, i) => ({ id: c.id || `mock_${Date.now()}_${i}`, name: c.name, input: c.input || {} }));
    return { text, toolCalls, stop: toolCalls.length ? 'tool_use' : 'end_turn', usage: null, native: null };
  }

  async warm() {}

  describeError() {
    return null;
  }
}
