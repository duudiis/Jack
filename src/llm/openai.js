// ChatGPT API (Chat Completions), spoken to directly over HTTPS so there is no extra package.
// Any server that implements the same API works too: point llm.openai.baseUrl at it.

import { parseJson } from '../util.js';
import { GONE, keptImages } from './images.js';

const EFFORT = { none: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };

export class OpenAIProvider {
  name = 'openai';

  constructor({ baseUrl = 'https://api.openai.com/v1' } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  headers() {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error('OPENAI_API_KEY is not set in .env');
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
  }

  toMessages(system, conversation) {
    const out = system ? [{ role: 'system', content: system }] : [];
    const kept = keptImages(conversation);
    const pictures = (images) => (images || []).map((img) => (kept.has(img) ? { type: 'image_url', image_url: { url: `data:${img.mediaType};base64,${img.data}` } } : { type: 'text', text: GONE }));
    for (const item of conversation) {
      if (item.role === 'user') out.push({ role: 'user', content: item.images?.length ? [{ type: 'text', text: item.text }, ...pictures(item.images)] : item.text });
      else if (item.role === 'tool') {
        for (const r of item.results) out.push({ role: 'tool', tool_call_id: r.id, content: String(r.content ?? '') });
        // this API takes pictures only in user messages, so the ones a tool returned follow it there
        const shown = item.results.flatMap((r) => r.images || []);
        if (shown.length) out.push({ role: 'user', content: [{ type: 'text', text: '[the pictures returned by the tool above]' }, ...pictures(shown)] });
        if (item.text) out.push({ role: 'user', content: item.text }); // what was said to him while the tools ran
      } else {
        const calls = (item.toolCalls || []).map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } }));
        if (!item.text?.trim() && !calls.length) continue;
        out.push({ role: 'assistant', content: item.text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      }
    }
    return out;
  }

  async post(body, signal) {
    const r = await fetch(`${this.baseUrl}/chat/completions`, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), signal });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      const err = new Error(`ChatGPT API error ${r.status}: ${parseJson(detail)?.error?.message || detail.slice(0, 300)}`);
      err.status = r.status;
      throw err;
    }
    return r;
  }

  /** Out-of-sight tools are left out of the request until find_tools has brought them into reach (`loaded`). */
  looksUpTools() {
    return true;
  }

  async chat({ model, system, conversation, tools, loaded = null, effort, maxTokens, onText, signal }) {
    const body = {
      model,
      messages: this.toMessages(system, conversation),
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: maxTokens ?? 4000,
    };
    const offered = (tools || []).filter((t) => !t.defer || !loaded || loaded.has(t.name));
    if (offered.length) body.tools = [...offered].sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
    if (effort && EFFORT[effort]) body.reasoning_effort = EFFORT[effort];

    let text = '';
    const calls = [];
    let stop = null;
    let usage = null;
    try {
      const r = await this.post(body, signal);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of r.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          const ev = parseJson(data);
          if (!ev) continue;
          if (ev.usage) usage = ev.usage;
          const choice = ev.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) stop = choice.finish_reason;
          const d = choice.delta || {};
          if (d.content) {
            text += d.content;
            onText?.(d.content);
          }
          for (const tc of d.tool_calls || []) {
            const slot = (calls[tc.index ?? 0] ||= { id: '', name: '', args: '' });
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name += tc.function.name;
            if (tc.function?.arguments) slot.args += tc.function.arguments;
          }
        }
      }
    } catch (e) {
      if (signal?.aborted || e.name === 'AbortError') return { aborted: true, text, toolCalls: [], stop: 'aborted' };
      throw e;
    }
    const toolCalls = calls.filter(Boolean).map((c) => ({ id: c.id, name: c.name, input: parseJson(c.args, null), rawInput: c.args }));
    return {
      text,
      toolCalls,
      stop: toolCalls.length ? 'tool_use' : stop === 'length' ? 'max_tokens' : stop === 'content_filter' ? 'refusal' : 'end_turn',
      usage,
      native: null,
    };
  }

  async json({ model, system, user, schema, maxTokens, effort, signal }) {
    const body = {
      model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }],
      response_format: { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } },
      max_completion_tokens: maxTokens ?? 2000,
    };
    if (effort && EFFORT[effort]) body.reasoning_effort = EFFORT[effort];
    const data = await (await this.post(body, signal)).json();
    const parsed = parseJson(data.choices?.[0]?.message?.content);
    if (parsed == null) throw new Error('model did not return JSON');
    return parsed;
  }

  async warm() {
    /* ChatGPT caches prompt prefixes on its own; nothing to do */
  }

  describeError(e) {
    if (e.status === 401) return 'ChatGPT rejected the API key. Check OPENAI_API_KEY in .env.';
    if (e.status === 404) return `ChatGPT does not know this model: ${e.message}`;
    if (e.status === 429) return 'ChatGPT rate limit or quota reached.';
    return e.status ? e.message : null;
  }
}
