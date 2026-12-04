// Model access by role. Each role (gate, brain, scribe, consolidator, recall) names its own
// provider and model in config.llm.roles, so Claude and ChatGPT can be mixed or swapped freely.
//
// Neutral conversation format shared by every provider:
//   { role: 'user', text }
//   { role: 'assistant', text, toolCalls: [{id, name, input}], native }   (native = provider's own blocks)
//   { role: 'tool', results: [{id, name, content, isError}] }
// Tools: { name, description, schema } with a JSON Schema for the input.

import { cfg, saveConfig } from '../config.js';
import { logger } from '../util.js';
import { AnthropicProvider } from './anthropic.js';
import { MockProvider } from './mock.js';
import { OpenAIProvider } from './openai.js';

const log = logger('llm');

export class LLM {
  constructor() {
    this.providers = new Map();
    this.mock = new MockProvider();
    this.warned = new Set();
  }

  provider(name) {
    if (name === 'mock') return this.mock;
    if (!this.providers.has(name)) {
      if (name === 'anthropic') this.providers.set(name, new AnthropicProvider({ refusalFallback: cfg.llm.refusalFallback }));
      else if (name === 'openai') this.providers.set(name, new OpenAIProvider(cfg.llm.openai));
      else throw new Error(`unknown model provider "${name}" (use anthropic, openai or mock)`);
    }
    return this.providers.get(name);
  }

  role(name) {
    const r = cfg.llm.roles[name];
    if (!r) throw new Error(`no model configured for role "${name}"`);
    return r;
  }

  describe(name) {
    const r = this.role(name);
    return `${r.provider}:${r.model}`;
  }

  explain(roleName, e) {
    try {
      return this.provider(this.role(roleName).provider).describeError?.(e) || e.message || String(e);
    } catch {
      return e.message || String(e);
    }
  }

  /** Whether this role's model looks rarely used tools up on demand instead of seeing them all. */
  looksUpTools(roleName) {
    return Boolean(cfg.tools?.lookup && this.provider(this.role(roleName).provider).looksUpTools?.());
  }

  /** One streamed turn of a conversation. See the provider files for the result shape. */
  async chat(roleName, { system, conversation, tools = [], loaded = null, onText, onToolStart, onToolSay, signal }) {
    const r = this.role(roleName);
    if (r.fallback) {
      // a role with a fallback tries its main model, and switches for that request if it fails
      try {
        return await this.provider(r.provider).chat({ role: roleName, model: r.model, effort: r.effort, thinking: r.thinking, speed: r.speed, maxTokens: r.maxTokens, system, conversation, tools, loaded, onText, onToolStart, onToolSay, signal });
      } catch (e) {
        if (signal?.aborted) throw e;
        const f = r.fallback;
        if (!this.warned.has(roleName)) log.warn(`${roleName}: ${r.provider}:${r.model} failed (${this.explain(roleName, e)}); using ${f.provider}:${f.model} instead`);
        this.warned.add(roleName);
        return this.provider(f.provider).chat({ role: roleName, model: f.model, effort: f.effort, thinking: f.thinking, speed: f.speed, maxTokens: f.maxTokens ?? r.maxTokens, system, conversation, tools, loaded, onText, onToolStart, onToolSay, signal });
      }
    }
    return this.provider(r.provider).chat({ role: roleName, model: r.model, effort: r.effort, thinking: r.thinking, speed: r.speed, maxTokens: r.maxTokens, system, conversation, tools, loaded, onText, onToolStart, onToolSay, signal });
  }

  /** A single request answered as JSON matching `schema`. */
  async json(roleName, { system, user, schema, signal, maxTokens }) {
    const r = this.role(roleName);
    return this.provider(r.provider).json({ role: roleName, model: r.model, effort: r.effort, thinking: r.thinking, maxTokens: maxTokens ?? r.maxTokens, system, user, schema, signal });
  }

  /** A single request answered as plain text. */
  async text(roleName, { system, user, signal }) {
    const res = await this.chat(roleName, { system, conversation: [{ role: 'user', text: user }], signal });
    return res.text.trim();
  }

  async warm(roleName, { system, conversation, tools = [] }) {
    const r = this.role(roleName);
    try {
      await this.provider(r.provider).warm({ role: roleName, model: r.model, effort: r.effort, thinking: r.thinking, speed: r.speed, maxTokens: r.maxTokens, system, conversation, tools });
      return true;
    } catch (e) {
      log.debug('cache warm-up skipped:', e.message);
      return false;
    }
  }

  /** Points a role at another provider/model, now and after restarts. */
  switchRole(roleName, { provider, model, effort }) {
    const next = { ...this.role(roleName), ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    if (provider && provider !== this.role(roleName).provider) delete next.thinking;
    this.provider(next.provider); // throws on an unknown provider before anything is saved
    saveConfig({ llm: { roles: { [roleName]: next } } });
    return next;
  }
}

/** Builds a strict JSON Schema object: every listed property is required, nothing extra allowed. */
export function obj(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
export const str = (description) => ({ type: 'string', ...(description ? { description } : {}) });
export const num = (description) => ({ type: 'number', ...(description ? { description } : {}) });
export const bool = (description) => ({ type: 'boolean', ...(description ? { description } : {}) });
export const arr = (items, description) => ({ type: 'array', items, ...(description ? { description } : {}) });
export const oneOf = (values, description) => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
