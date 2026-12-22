// Owner-only tools: swap models and speech engines while running, and a status report.

import { cfg, saveConfig } from '../config.js';
import { humanDuration } from '../util.js';
import { E, input, S } from './registry.js';

const ROLES = ['gate', 'brain', 'scribe', 'consolidator', 'recall'];
const started = Date.now();

export function adminTools(app) {
  return [
    {
      name: 'status',
      description: 'How you are running: models per role, speech engines, memory size, uptime.',
      schema: input({}),
      run: async () => {
        const h = await app.speech.health();
        const m = app.memory.stats();
        return [
          `up ${humanDuration(Date.now() - started)}`,
          `models: ${ROLES.map((r) => `${r}=${app.llm.describe(r)}`).join(', ')}`,
          `speech: ${h ? ['stt', 'tts', 'embed'].map((k) => `${k}=${h[k]?.engine || '?'}/${h[k]?.model || '?'} (${h[k]?.status})`).join(', ') : 'service not answering'}`,
          `memory: ${m.lines} lines, ${m.sessions} calls, ${m.segments} segments, ${m.facts} facts, ${m.pages} pages, ${m.lexicon} slang terms, ${m.embedded}/${m.chunks} chunks embedded`,
        ].join('\n');
      },
    },
    {
      name: 'switch_model',
      tier: 'owner',
      description: 'Point one of your roles at another provider or model (for example move the brain between Claude and ChatGPT). Applies from the next call onward and is saved.',
      schema: input({ role: E(ROLES, 'which role'), provider: E(['anthropic', 'openai', 'mock'], 'model provider'), model: S('model id, e.g. claude-opus-5-6'), effort: E(['low', 'medium', 'high'], 'optional reasoning effort') }, ['role']),
      run: async ({ role, provider, model, effort }, ctx) => {
        if (!provider && !model && !effort) return 'Say which provider, model or effort to change.';
        if (provider && provider !== cfg.llm.roles[role].provider && !model) return 'Switching provider needs a model id too.';
        const next = app.llm.switchRole(role, { provider, model, effort });
        // a session keeps its history in a neutral format, so the new model picks it up next turn
        if (role === 'brain' && ctx.session) ctx.session.lastNow = '';
        return `${role} now uses ${next.provider}:${next.model}${next.effort ? ` (effort ${next.effort})` : ''}.`;
      },
    },
    {
      name: 'switch_speech_engine',
      tier: 'owner',
      description: 'Change the speech-to-text or text-to-speech engine or its model. Restarts the local speech service, so you go deaf and mute for some seconds.',
      schema: input({ kind: E(['stt', 'tts'], 'which engine'), engine: S('engine name: for tts xtts, elevenlabs, qwen3_tts, openai_tts or kokoro_onnx; for stt openai_whisper or faster_whisper'), model: S('model name for that engine'), device: E(['cuda', 'cpu'], 'where speech recognition runs') }, ['kind']),
      run: async ({ kind, engine, model, device }) => {
        const patch = { ...(engine ? { engine } : {}), ...(model ? { model } : {}), ...(device ? { device } : {}) };
        if (!Object.keys(patch).length) return 'Say which engine, model or device to change.';
        const before = { ...cfg.speech[kind] };
        saveConfig({ speech: { [kind]: patch } });
        await app.speech.restart();
        try {
          await app.speech.ready([kind], 300000);
          return `${kind} is now ${JSON.stringify(cfg.speech[kind])}.`;
        } catch (e) {
          saveConfig({ speech: { [kind]: before } });
          await app.speech.restart();
          return `That did not load (${e.message}). Went back to ${JSON.stringify(before)}.`;
        }
      },
    },
  ];
}
