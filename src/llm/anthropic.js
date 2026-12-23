// Claude through the official Anthropic SDK.
//
// The conversation is append-only and replayed with the model's own content blocks unchanged
// (thinking blocks included), which is what keeps the prompt cache warm and what current Claude
// models require of a history that carries thinking.

import Anthropic from '@anthropic-ai/sdk';
import { logger, parseJson } from '../util.js';
import { GONE, keptImages } from './images.js';

const log = logger('claude');
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// Out-of-sight tools: they are sent marked defer_loading, which keeps them out of the prompt, and when
// his own find_tools returns their names as tool references the API adds their definitions in place,
// without touching the cached prefix. (Claude's server-side tool search is not used: its results live
// in blocks of their own, and one that came back incomplete made every later request fail.)
const supportsFallback = (model) => /opus-5|sonnet-5-[56]|fable|mythos/.test(model);

function parseStrict(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export class AnthropicProvider {
  name = 'anthropic';

  constructor({ refusalFallback = true } = {}) {
    // Credentials come from the environment (ANTHROPIC_API_KEY in .env).
    this.client = new Anthropic();
    this.refusalFallback = refusalFallback;
    this.lookup = true; // rarely used tools are looked up on demand instead of sent with every request
    this.thinkingOffRejected = new Set();
    this.fastRejected = new Set();
    this.fastPausedUntil = 0;
  }

  toTools(tools) {
    const list = [...tools].sort((a, b) => a.name.localeCompare(b.name));
    // something must stay in plain sight, and there must be something to look up
    const hidden = this.lookup ? list.filter((t) => t.defer).length : 0;
    const lookup = hidden > 0 && hidden < list.length;
    return list.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, eager_input_streaming: true, ...(lookup && t.defer ? { defer_loading: true } : {}) }));
  }

  /** Whether tools marked as rarely used are looked up on demand (and so need pointing out in the prompt). */
  looksUpTools() {
    return this.lookup;
  }

  /** @param deferred names of the tools sent as out of sight: a result naming them loads them */
  toMessages(conversation, deferred = new Set()) {
    const out = [];
    const kept = keptImages(conversation);
    const pictures = (images) => (images || []).map((img) => (kept.has(img) ? { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } } : { type: 'text', text: GONE }));
    for (const item of conversation) {
      if (item.role === 'user') {
        const content = [{ type: 'text', text: item.text }, ...pictures(item.images)];
        // A message marked `cache` is a stable boundary (the call's briefing): it gets its own cache
        // point, so it is still read from cache after everything following it has been replaced.
        if (item.cache) content[content.length - 1] = { ...content.at(-1), cache_control: { type: 'ephemeral' } };
        out.push({ role: 'user', content });
      } else if (item.role === 'tool') {
        out.push({
          role: 'user',
          content: item.results.map((r) => ({
            type: 'tool_result',
            tool_use_id: r.id,
            content: r.tools?.length && r.tools.every((n) => deferred.has(n))
              ? r.tools.map((n) => ({ type: 'tool_reference', tool_name: n })) // find_tools: these definitions are loaded here
              : r.images?.length ? [{ type: 'text', text: String(r.content ?? '') }, ...pictures(r.images)] : String(r.content ?? ''),
            ...(r.isError ? { is_error: true } : {}),
          })),
        });
        // what was said to him while the tools ran follows the results, in the same turn
        if (item.text) out.at(-1).content.push({ type: 'text', text: item.text });
      } else if (item.native?.provider === 'anthropic') {
        // After the past was edited (old pictures let go), the reasoning saved in earlier messages no
        // longer matches it and is left out; the words and tool calls are sent as they were.
        const content = item.noThinking ? item.native.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking') : item.native.content;
        if (content.length) out.push({ role: 'assistant', content });
      } else {
        const content = [];
        if (item.text?.trim()) content.push({ type: 'text', text: item.text });
        for (const c of item.toolCalls || []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input ?? {} });
        if (content.length) out.push({ role: 'assistant', content });
      }
    }
    return out;
  }

  params({ model, system, conversation, tools, effort, maxTokens }) {
    const p = {
      model,
      max_tokens: maxTokens ?? 4000,
      messages: this.toMessages(conversation, new Set(tools?.length ? this.toTools(tools).filter((t) => t.defer_loading).map((t) => t.name) : [])),
      cache_control: { type: 'ephemeral' }, // cache the growing conversation
    };
    // The system prompt never changes within a session, so it gets its own guaranteed cache point.
    if (system) p.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    if (tools?.length) p.tools = this.toTools(tools);
    if (effort) p.output_config = { effort };
    return p;
  }

  /** Optional speed-ups a role may ask for. Each is dropped for good if the model rejects it. */
  extras({ model, thinking, speed }) {
    const x = {};
    if (thinking === 'off' && !this.thinkingOffRejected.has(model)) {
      // each model family switches thinking off in its own way; Opus cannot
      if (/sonnet-5-5/.test(model)) x.thinking = { type: 'between_tools' };
      else if (/haiku/.test(model)) x.thinking = { type: 'disabled' };
    }
    if (speed === 'fast' && !this.fastRejected.has(model) && Date.now() > (this.fastPausedUntil || 0)) x.speed = 'fast';
    return x;
  }

  useFallback(model) {
    return this.refusalFallback && supportsFallback(model);
  }

  /** One streamed model turn. Returns text, tool calls and the raw content to replay next time. */
  async chat(req) {
    // Optional parts of the request are dropped one at a time if the API refuses them.
    for (let attempt = 0; ; attempt++) {
      const extras = this.extras(req);
      const fallback = this.useFallback(req.model);
      try {
        return await this.stream(req, fallback, extras);
      } catch (e) {
        if (attempt >= 3) throw e;
        if (e instanceof Anthropic.RateLimitError && extras.speed) {
          // fast mode has its own rate limit: carry on at standard speed for a while
          log.warn('fast mode is rate limited; using standard speed for the next minute');
          this.fastPausedUntil = Date.now() + 60000;
        } else if (e instanceof Anthropic.BadRequestError && extras.speed) {
          log.warn(`fast mode was rejected for ${req.model} (${e.message}); using standard speed`);
          this.fastRejected.add(req.model);
        } else if (e instanceof Anthropic.BadRequestError && extras.thinking) {
          this.thinkingOffRejected.add(req.model);
        } else if (e instanceof Anthropic.BadRequestError && this.lookup && req.tools?.some((t) => t.defer) && /defer_loading|tool_reference|tool reference/i.test(e.message)) {
          log.warn(`tool lookup was rejected (${e.message}); sending every tool with each request instead`);
          this.lookup = false;
        } else if (e instanceof Anthropic.BadRequestError && fallback) {
          log.warn(`request rejected with refusal fallback on (${e.message}); retrying without it`);
          this.refusalFallback = false;
        } else {
          throw e;
        }
      }
    }
  }

  async stream(req, fallback, extras = {}) {
    const p = { ...this.params(req), ...extras };
    const options = req.signal ? { signal: req.signal } : undefined;
    const stream = fallback
      ? this.client.beta.messages.stream({ ...p, betas: [FALLBACK_BETA], fallbacks: 'default' }, options)
      : this.client.messages.stream(p, options);
    let text = '';
    stream.on('text', (delta) => {
      text += delta;
      req.onText?.(delta);
    });
    // A tool call is written field by field. Its "say" line comes first and is handed over the moment
    // it is complete, so it is spoken while the rest of the call (a whole document, say) is still being written.
    let tool = null;
    let json = '';
    let handed = false;
    // Arguments arrive as the model writes them, so nobody has checked that they are valid JSON.
    // A call that is not is kept, unread, and goes back to the model as an error to correct.
    let partial = null;
    const broken = new Map(); // call id -> what the model wrote
    stream.on('streamEvent', (ev, snapshot) => {
      partial = snapshot;
      // the SDK's own reader forgives some mistakes by dropping what follows them, so check strictly
      if (ev.type === 'content_block_stop' && tool && json && parseStrict(json) === undefined) broken.set(snapshot.content[ev.index].id, json);
      if (ev.type === 'content_block_start') {
        tool = ev.content_block?.type === 'tool_use' ? ev.content_block.name : null;
        json = '';
        handed = false;
        if (tool) req.onToolStart?.(tool);
      } else if (tool && ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') {
        json += ev.delta.partial_json || ''; // all of it, also after the line was handed over: it is checked at the end
        if (handed) return;
        const m = json.match(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (m) {
          handed = true;
          try {
            req.onToolSay?.(tool, JSON.parse(`"${m[1]}"`));
          } catch {
            /* spoken when the call is complete instead */
          }
        } else if (json.length > 400 && !/^\s*\{\s*"say"/.test(json)) handed = true; // this call did not start with its line
      }
    });
    let message;
    try {
      message = await stream.finalMessage();
    } catch (e) {
      if (e instanceof Anthropic.APIUserAbortError || req.signal?.aborted) return { aborted: true, text, toolCalls: [], stop: 'aborted' };
      // what the SDK cannot read at all ends its stream: carry on with the message as far as it got
      const last = partial?.content.at(-1);
      if (!((e instanceof SyntaxError || e?.cause instanceof SyntaxError) && last?.type === 'tool_use' && json)) throw e;
      const { input: _unreadable, ...block } = Object.getOwnPropertyDescriptors(last);
      const kept = { ...Object.fromEntries(Object.entries(block).filter(([, d]) => d.enumerable).map(([k, d]) => [k, d.value])), input: {} };
      broken.set(kept.id, json);
      message = { ...partial, content: [...partial.content.slice(0, -1), kept], stop_reason: 'tool_use' };
    }
    if (broken.size) log.warn(`${broken.size} tool call(s) with invalid JSON, sent back to be corrected: ${[...broken.values()].map((j) => j.slice(0, 160)).join(' | ')}`);
    return {
      text: message.content.filter((b) => b.type === 'text').map((b) => b.text).join(''),
      toolCalls: message.content.filter((b) => b.type === 'tool_use').map((b) => (broken.has(b.id) ? { id: b.id, name: b.name, input: null, rawInput: broken.get(b.id) } : { id: b.id, name: b.name, input: b.input })),
      stop: message.stop_reason,
      usage: message.usage,
      native: { provider: 'anthropic', model: message.model, content: message.content },
    };
  }

  /** One request whose reply must match a JSON schema. */
  async json({ model, system, user, schema, maxTokens, effort, thinking, signal }) {
    const p = {
      model,
      max_tokens: maxTokens ?? 2000,
      messages: [{ role: 'user', content: user }],
      output_config: { format: { type: 'json_schema', schema }, ...(effort ? { effort } : {}) },
    };
    if (system) p.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    if (thinking === 'off' && !this.thinkingOffRejected.has(model)) p.thinking = { type: 'disabled' };
    const options = signal ? { signal } : undefined;
    let message;
    try {
      message = await this.client.messages.create(p, options);
    } catch (e) {
      if (!(e instanceof Anthropic.BadRequestError) || !p.thinking) throw e;
      // Some models do not allow thinking to be switched off; remember that and carry on.
      this.thinkingOffRejected.add(model);
      delete p.thinking;
      message = await this.client.messages.create(p, options);
    }
    // Newer models can stop without having matched the schema; what they wrote is not to be used. Asking again usually works.
    if (message.stop_reason === 'schema_enforcement_failed') message = await this.client.messages.create(p, options);
    if (message.stop_reason === 'schema_enforcement_failed') throw new Error('the model could not produce a reply matching the schema');
    if (message.stop_reason === 'refusal') throw new Error('the model declined this request');
    const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const parsed = parseJson(text);
    if (parsed == null) throw new Error(`model did not return JSON (stop: ${message.stop_reason})`);
    return parsed;
  }

  /** Refreshes the prompt cache for this exact prefix without generating anything. */
  async warm(req) {
    // same speed and thinking settings as the real requests, or the warmed cache would not be the one they read
    const p = { ...this.params(req), ...this.extras(req), max_tokens: 0 };
    if (this.useFallback(req.model)) await this.client.beta.messages.create({ ...p, betas: [FALLBACK_BETA], fallbacks: 'default' });
    else await this.client.messages.create(p);
  }

  describeError(e) {
    if (e instanceof Anthropic.AuthenticationError) return 'Claude rejected the API key. Check ANTHROPIC_API_KEY in .env.';
    if (e instanceof Anthropic.PermissionDeniedError) return `Claude denied access to this model: ${e.message}`;
    if (e instanceof Anthropic.NotFoundError) return `Claude does not know this model: ${e.message}`;
    if (e instanceof Anthropic.RateLimitError) return 'Claude rate limit reached; try again shortly.';
    if (e instanceof Anthropic.BadRequestError) return `Claude rejected the request: ${e.message}`;
    if (e instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API (network).';
    if (e instanceof Anthropic.APIError) return `Claude API error ${e.status}: ${e.message}`;
    return null;
  }
}
