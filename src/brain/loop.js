// One model turn with tools: stream text, run any tools it asks for, feed results back, repeat.
// Used by the voice session, text replies and the recall agent.

import { logger } from '../util.js';

const log = logger('brain');

export const newUsage = () => ({ requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

/** Adds one response's token usage (in Claude's or ChatGPT's shape) to a running total. */
export function addUsage(total, u) {
  if (!u) return total;
  total.requests++;
  if (u.input_tokens != null) {
    total.input += u.input_tokens;
    total.cacheRead += u.cache_read_input_tokens || 0;
    total.cacheWrite += u.cache_creation_input_tokens || 0;
    total.output += u.output_tokens || 0;
  } else {
    // ChatGPT counts cached tokens inside prompt_tokens
    const cached = u.prompt_tokens_details?.cached_tokens || 0;
    total.input += (u.prompt_tokens || 0) - cached;
    total.cacheRead += cached;
    total.output += u.completion_tokens || 0;
  }
  return total;
}

// US dollars per million tokens: input, output, cache read, cache write (5-minute cache)
const PRICES = { 'claude-sonnet-5-5': [2, 10, 0.1, 2.5], 'claude-sonnet-5-6': [2, 10, 0.1, 2.5], 'claude-opus-5-5': [4, 20, 0.2, 5], 'claude-opus-5-6': [4, 20, 0.2, 5] };

/** "412 requests: 3.1M tokens read from cache, 96k written, 12k new input, 31k output (about $1.02)" */
export function describeUsage(u, role = null) {
  const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const p = role && PRICES[role.model];
  const cost = p ? ((u.input * p[0] + u.output * p[1] + u.cacheRead * p[2] + u.cacheWrite * p[3]) / 1e6) * (role.speed === 'fast' ? 2 : 1) : null;
  return `${u.requests} requests: ${k(u.cacheRead)} tokens read from cache, ${k(u.cacheWrite)} written to it, ${k(u.input)} uncached input, ${k(u.output)} output${cost != null ? ` (about $${cost.toFixed(2)} on ${role.model}${role.speed === 'fast' ? ' fast' : ''})` : ''}`;
}

/**
 * Appends to `conversation` in place (append-only: nothing already sent is ever changed).
 * @param usage a running total to add this turn's token usage to (see newUsage)
 * @returns {text, aborted, refused, iterations, usage}
 */
export async function runLoop({ llm, role = 'brain', system, conversation, registry, toolNames = null, ctx = {}, onText, onTools, onResults, onToolStart, onToolSay, between, loaded = new Set(), signal, maxIterations = 16, usage = newUsage() }) {
  let text = '';
  const tools = registry ? registry.defs(toolNames) : [];
  for (let i = 1; i <= maxIterations; i++) {
    const res = await llm.chat(role, { system, conversation, tools, loaded, onText, onToolStart, onToolSay, signal });
    addUsage(usage, res.usage);
    if (res.aborted) {
      // the stream was cut (someone talked over the bot): keep what had been written so far
      if (res.text?.trim()) conversation.push({ role: 'assistant', text: res.text });
      return { text: text + (res.text || ''), aborted: true, iterations: i, usage };
    }
    conversation.push({ role: 'assistant', text: res.text, toolCalls: res.toolCalls, native: res.native });
    text += res.text || '';
    if (res.stop === 'refusal') {
      log.warn('the model declined this turn');
      return { text, refused: true, iterations: i, usage };
    }
    if (res.stop === 'pause_turn' && !res.toolCalls?.length) continue; // a server-side step (a tool lookup) is still running: ask again
    if (!res.toolCalls?.length) return { text, iterations: i, usage };

    let results;
    if (res.stop === 'max_tokens') {
      // inputs may be cut off mid-JSON; never run a tool on a truncated input
      results = res.toolCalls.map((c) => ({ id: c.id, name: c.name, content: 'The request was cut off before it finished. Try again, shorter.', isError: true }));
    } else {
      onTools?.(res.toolCalls);
      results = await Promise.all(res.toolCalls.map((c) => registry.run(c, { ...ctx, loaded })));
      for (const r of results) for (const n of r.tools || []) loaded.add(n); // tools find_tools brought into reach
    }
    conversation.push({ role: 'tool', results });
    // what people said to him meanwhile reaches him here, between two steps, so he can change course
    const meanwhile = between?.();
    if (meanwhile) conversation.at(-1).text = meanwhile;
    onResults?.(res.toolCalls, results);
    if (signal?.aborted) return { text, aborted: true, iterations: i, usage };
  }
  log.warn(`paused after ${maxIterations} tool steps`);
  return { text, iterations: maxIterations, usage, capped: true };
}
