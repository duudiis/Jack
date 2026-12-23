// Tool registry with permissions enforced in code, by who actually spoke.
//
// Tiers:  free     anyone
//         confirm  the person who asked must say yes out loud (or in text) before it runs
//         owner    only the owner
// The model cannot grant itself permission: `requester` comes from the voice/text pipeline.

import { logger, truncate } from '../util.js';

const log = logger('tools');
const CONFIRM_TTL_MS = 3 * 60 * 1000;

/** Minimal JSON Schema check: required keys, primitive types, enums. Returns an error string or null. */
export function validate(schema, input) {
  if (!schema || schema.type !== 'object') return null;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return 'input must be a JSON object';
  for (const key of schema.required || []) if (input[key] === undefined || input[key] === null) return `missing "${key}"`;
  for (const [key, value] of Object.entries(input)) {
    const rule = schema.properties?.[key];
    if (!rule || value === null || value === undefined) continue;
    const type = Array.isArray(value) ? 'array' : typeof value;
    const want = rule.type === 'integer' ? 'number' : rule.type;
    if (want && type !== want) return `"${key}" must be a ${rule.type}`;
    if (rule.enum && !rule.enum.includes(value)) return `"${key}" must be one of: ${rule.enum.join(', ')}`;
  }
  return null;
}

// What the model says out loud while a slow tool runs. It writes this itself, per call.
// These two descriptions are repeated on every tool, so they are kept to a line: how to use the
// field is explained once, in the system prompt ("Doing things").
const SAY = { type: 'string', description: 'The few words you say out loud while this runs (a natural filler, in the language being spoken). Write this field first: it is spoken while you are still writing the rest of the call. Empty if you spoke a moment ago.' };

// What the model says out loud when a quick action is done. Spoken only if the action worked.
const CONFIRM = { type: 'string', description: 'Optional: your short spoken confirmation, said the moment this succeeds. Leave out when your answer depends on the result.' };

export class ToolRegistry {
  /** @param narrate add the "say" fields to tools (off for agents nobody is listening to) */
  constructor({ narrate = true } = {}) {
    this.narrate = narrate;
    this.tools = new Map();
    this.pending = new Map(); // confirmation id -> {tool, input, requester, at}
    this.nextId = 1;
    this.add({
      name: 'confirm_action',
      description: 'Run an action that was waiting for a spoken yes. Call this only after the person who asked has clearly confirmed in a new message.',
      schema: { type: 'object', properties: { id: { type: 'number', description: 'the confirmation id you were given' } }, required: ['id'], additionalProperties: false },
      run: async ({ id }, ctx) => {
        const p = this.pending.get(id);
        if (!p || Date.now() - p.at > CONFIRM_TTL_MS) return 'That confirmation expired or does not exist. Ask again if it is still wanted.';
        if (ctx.requester !== p.requester && ctx.requester !== ctx.ownerId) return `Only ${p.requesterName || 'the person who asked'} can confirm this.`;
        if (!(ctx.triggerTs > p.at)) return 'They have not answered since you asked. Wait for their yes.';
        this.pending.delete(id);
        return p.tool.run(p.input, { ...ctx, confirmed: true });
      },
    });
  }

  add(...tools) {
    for (const t of tools.flat()) {
      if (this.tools.has(t.name)) throw new Error(`duplicate tool ${t.name}`);
      this.tools.set(t.name, { tier: 'free', ...t });
    }
    return this;
  }

  /** Definitions to send to the model, optionally limited to some names. */
  defs(names = null) {
    return [...this.tools.values()]
      .filter((t) => !names || names.includes(t.name))
      .map((t) => {
        let schema = t.schema;
        // slow tools must say something while they run; quick actions may carry their own confirmation
        if (this.narrate && t.narrate) schema = { ...schema, properties: { say: SAY, ...schema.properties }, required: ['say', ...(schema.required || [])] };
        else if (this.narrate && t.name !== 'confirm_action' && !t.silent) schema = { ...schema, properties: { ...schema.properties, say: CONFIRM } };
        return { name: t.name, description: t.description, schema, ...(this.hiddenNames?.has(t.name) ? { defer: true } : {}) };
      });
  }

  /**
   * Keeps rarely used tools out of the model's sight until it looks one up (see config tools.hidden).
   * `groups` is {label: [tool names]}; names that do not exist are ignored.
   */
  hide(groups) {
    this.hidden = Object.entries(groups || {})
      .map(([label, names]) => ({ label, names: (names || []).filter((n) => this.tools.has(n)) }))
      .filter((g) => g.names.length);
    this.hiddenNames = new Set(this.hidden.flatMap((g) => g.names));
    if (this.hiddenNames.size && !this.tools.has('find_tools')) this.add(this.finder());
    return this;
  }

  /**
   * The tool that brings out-of-sight tools into reach. It is an ordinary tool of his own, so it
   * works the same whichever model is thinking; each model adapter then makes the found tools
   * callable in its own way (see toTools in src/llm).
   */
  finder() {
    const flat = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return {
      name: 'find_tools',
      silent: true,
      description:
        'Bring tools that are kept out of sight into reach (your instructions list them by group). Give their names, or a few words about what you need to do. Right after this call they can be used like any other tool, and they stay in reach.',
      schema: input({ names: A({ type: 'string' }, 'the tools to bring into reach, by name: ["read_audit_log", "manage_roles"]'), about: S('instead of names: what you need to do, in a few words') }),
      run: async ({ names, about }, ctx) => {
        const hidden = [...this.hiddenNames].map((n) => this.tools.get(n)).filter(Boolean);
        const found = new Set();
        for (const raw of [].concat(names || [])) {
          const want = flat(raw).replace(/ /g, '_');
          const hit = hidden.find((t) => t.name === want) || hidden.find((t) => t.name.includes(want) || want.includes(t.name));
          if (hit) found.add(hit.name);
        }
        const words = flat([about, ...(found.size ? [] : [].concat(names || []))].filter(Boolean).join(' ')).split(' ').filter((w) => w.length >= 3);
        if (words.length) {
          const scored = hidden
            .map((t) => ({ t, score: words.reduce((n, w) => n + (flat(t.name).includes(w) ? 3 : 0) + (flat(t.description).includes(w) ? 1 : 0), 0) }))
            .filter((x) => x.score > 0)
            .sort((x, y) => y.score - x.score);
          for (const x of scored.slice(0, 5)) found.add(x.t.name);
        }
        if (!found.size) return `No out-of-sight tool matches that. They are: ${this.hidden.map((g) => g.names.join(', ')).join(', ')}.`;
        for (const n of found) ctx.loaded?.add(n);
        return { text: `In reach now: ${[...found].join(', ')}. Use ${found.size > 1 ? 'them' : 'it'} right away.`, tools: [...found] };
      },
    };
  }

  hiddenGroups() {
    return this.hidden || [];
  }

  get(name) {
    return this.tools.get(name);
  }

  async run(call, ctx) {
    const done = (content, isError = false, images = null) => ({ id: call.id, name: call.name, content: truncate(typeof content === 'string' ? content : JSON.stringify(content), this.tools.get(call.name)?.maxChars || 7000), isError, ...(images?.length ? { images } : {}) });
    const tool = this.tools.get(call.name);
    if (!tool) return done(`There is no tool called ${call.name}.`, true);
    if (call.input === null || call.input === undefined) return done(`Not run: the arguments were not valid JSON. Make the call again, corrected. If it had a "say" line, that was already heard: leave it empty.\n${JSON.stringify({ INVALID_JSON: call.rawInput ?? null })}`, true);
    const { say: _spoken, ...args } = call.input; // "say" was for the listeners, not for the tool
    const problem = validate(tool.schema, args);
    if (problem) return done(`Invalid input: ${problem}.`, true);

    const who = ctx.requesterName || 'nobody in particular';
    if (tool.tier === 'owner' && ctx.requester !== ctx.ownerId) {
      return done(`Not allowed: only ${ctx.ownerName || 'the owner'} can do this, and it was ${who} asking.`, true);
    }
    if (tool.tier === 'confirm' && !ctx.confirmed) {
      if (!ctx.requester) return done('Not allowed: nobody asked for this, so there is nobody to confirm it.', true);
      const id = this.nextId++;
      this.pending.set(id, { tool, input: args, requester: ctx.requester, requesterName: ctx.requesterName, at: Date.now() });
      return done(`Not done yet. This needs a clear yes from ${who}. Ask them in one short sentence; once they say yes, call confirm_action with id ${id}.`);
    }
    const t0 = Date.now();
    try {
      const out = await tool.run(args, ctx);
      log.info(`${call.name} (${who}) ${Date.now() - t0} ms`);
      ctx.onToolDone?.(call, out);
      // a tool that shows pictures returns {text, images: [{mediaType, data}]}
      if (out && typeof out === 'object' && Array.isArray(out.images)) return done(out.text ?? 'done', false, out.images);
      // find_tools answers with the tools it brought into reach: {text, tools: [names]}
      if (out && typeof out === 'object' && Array.isArray(out.tools)) return { ...done(out.text ?? 'done'), tools: out.tools };
      return done(out ?? 'done');
    } catch (e) {
      log.warn(`${call.name} failed:`, e.message);
      return done(`Failed: ${e.message}`, true);
    }
  }
}

// small helpers for writing tool schemas
export const input = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const S = (description) => ({ type: 'string', description });
export const N = (description) => ({ type: 'number', description });
export const B = (description) => ({ type: 'boolean', description });
export const E = (values, description) => ({ type: 'string', enum: values, description });
export const A = (items, description) => ({ type: 'array', items, description });

/** A person's user id from a name, nickname, mention or id: people Jack already knows first, then the whole server. */
export async function findUser(app, ref, ctx = {}) {
  const known = app.memory.entity(ref)?.user_id;
  if (known) return known;
  return (await app.findUser?.(ref, ctx)) || null;
}
