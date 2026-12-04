// Tools for the bot's own voice and hearing: voice, speed, volume, staying quiet, who it listens to.

import { A, B, E, findUser, input, N, S } from './registry.js';

import { ACK_SOUNDS } from '../brain/acks.js';
import { cfg } from '../config.js';

const cfgName = cfg.name;

export function speechTools(app) {
  const { settings } = app;
  const flat = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

  /**
   * A voice from what he wrote: its id, its name written loosely ("Paulão" for "marcao"), or a person
   * who has a voice of their own ("Leo" for leo_gamer's). Null when there is none.
   */
  async function voiceFor(ref, ctx, voices) {
    const want = flat(ref);
    if (!want) return null;
    const exact = voices.find((v) => v.id === String(ref).trim().toLowerCase()) || voices.find((v) => flat(v.id) === want);
    if (exact) return exact;
    // a person: every name they go by, against the voices' names
    const names = new Set([want]);
    const id = await findUser(app, ref, ctx).catch(() => null);
    if (id) {
      names.add(flat(app.memory.personName(id)));
      try {
        const row = app.memory.db.get('SELECT name, names FROM people WHERE user_id = ?', id);
        for (const n of [row?.name, ...JSON.parse(row?.names || '[]')]) names.add(flat(n));
      } catch {
        /* just the names we have */
      }
    }
    const close = (a, b) => a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a));
    return voices.find((v) => [...names].some((n) => n && close(flat(v.id), n))) || null;
  }
  return [
    {
      name: 'get_speech_settings',
      description: 'Your current voice, speed, volume, chattiness, language lock and who you are not listening to.',
      schema: input({}),
      run: async () => settings.describe(),
    },
    {
      name: 'list_voices',
      description: 'The voices you can switch to. Voices whose native language is Portuguese sound most natural for this group; English-native voices speak Portuguese with a strong accent.',
      schema: input({ language: E(['pt', 'en', 'all'], 'filter by native language, default all') }),
      run: async ({ language }) => {
        const voices = await app.speech.voices();
        const shown = voices.filter((v) => !language || language === 'all' || v.native === language);
        return `Current: ${settings.get('voice')}\n` + shown.map((v) => `${v.id} (${v.native}, ${v.gender})`).join(', ');
      },
    },
    {
      name: 'set_voice',
      description: 'Switch your voice. Takes effect from your next sentence. Use an id from list_voices.',
      schema: input({ voice: S('voice id, e.g. pm_alex') }, ['voice']),
      run: async ({ voice }, ctx) => {
        const voices = await app.speech.voices();
        const v = await voiceFor(voice, ctx, voices);
        if (!v) return `There is no voice "${voice}". Options: ${voices.map((x) => x.id).join(', ')}`;
        settings.set({ voice: v.id });
        if ((settings.get('ack') ?? 'voice') === 'voice') app.acks?.prepare(v.id).catch(() => {}); // his "hm?" in the new voice
        return `Voice is now ${v.id} (${v.native}, ${v.gender}).`;
      },
    },
    {
      name: 'speak_as',
      silent: true, // what it says is the parts themselves
      description:
        'Say lines out loud in other voices, right now, as part of what you are saying: a quote or a message in the voice of the person who said it (a "clip"), or a whole exchange read with a voice per speaker. The parts are spoken in order, each in its own voice, after anything you already said in this reply; your own voice setting does not change. "voice" is a voice id from list_voices, the name of a person who has a voice of their own ("Leo", "Paulão"), or "mine" for your current voice. Put the words exactly as they were said or written, with nothing of your own inside the parts (no "Rafa:" labels either: the voice says who it is). A long reading goes in one call with all its parts, up to 40.',
      schema: input(
        { parts: A({ type: 'object', properties: { voice: S('whose voice: a voice id, a person with a voice of their own, or "mine"'), text: S('the words to say') }, required: ['text'] }, 'what to say, in order') },
        ['parts'],
      ),
      run: async ({ parts }, ctx) => {
        const reply = ctx.session?.turn?.reply;
        if (!reply || ctx.mode !== 'voice') return 'This only works out loud, in a call.';
        const list = (Array.isArray(parts) ? parts : []).filter((p) => String(p?.text || '').trim()).slice(0, 40);
        if (!list.length) return 'Give the parts to say: [{voice, text}].';
        const voices = await app.speech.voices();
        const own = (v) => !flat(v) || ['mine', 'me', 'my', 'own', 'eu', 'minha', 'meu', 'you', 'yourself', flat(cfgName)].includes(flat(v));
        const chosen = [];
        for (const p of list) {
          const v = own(p.voice) ? null : await voiceFor(p.voice, ctx, voices);
          if (!own(p.voice) && !v) return `Nothing was said: there is no voice for "${p.voice}". Voices: ${voices.map((x) => x.id).join(', ')}. Use one of those, or "mine".`;
          chosen.push(v?.id || null);
        }
        // A breath between one voice and the next, a different length each time: people do not answer
        // each other on the same instant. Shorter when the same voice simply carries on.
        const [lo, hi] = cfg.behavior.voiceTurnPauseMs || [350, 900];
        const pause = (changed) => reply.pushPause?.(changed ? lo + Math.random() * (hi - lo) : lo * 0.5);
        list.forEach((p, i) => {
          if (i > 0) pause(chosen[i] !== chosen[i - 1]);
          else if (chosen[0] && reply.queue?.length) pause(true); // handing over from his own voice
          // sentence by sentence, like the rest of what he says, so each piece starts playing sooner
          for (const s of String(p.text).replace(/\s+/g, ' ').trim().match(/[^.!?…]+[.!?…]+["”')]*\s*|[^.!?…]+$/g) || []) reply.push(s.trim(), { voice: chosen[i] });
        });
        if (chosen.at(-1)) pause(true); // and back to his own voice, if he says more
        const used = [...new Set(chosen.map((v) => v || 'your own'))];
        return `Being said now, in order: ${list.length} part${list.length > 1 ? 's' : ''} (voices: ${used.join(', ')}). It is all spoken for you: do not repeat or summarise any of it. If there is nothing to add, reply ${'<pass>'}.`;
      },
    },
    {
      name: 'set_heard_sound',
      description:
        'The short sound you make the instant you notice someone talking to you, before your answer, so they know they were heard. "voice" is a quick "hm?", "oi?" or "fala" in your own voice, a different one each time; "deep" is a low, short, soft two-note tone like a smart speaker waking up; "chime", "bell", "pop", "blip", "knock" and "drop" are other small sound effects. Each one has a closing counterpart that plays by itself when you were triggered and then chose to say nothing; "off" is none. Change it when someone asks ("troca esse som", "tira o hm", "bota um sininho"). In a call the new one is played once so they hear it.',
      schema: input({ sound: E(ACK_SOUNDS, 'which sound') }, ['sound']),
      run: async ({ sound }, ctx) => {
        if (!ACK_SOUNDS.includes(sound)) return `Sounds: ${ACK_SOUNDS.join(', ')}.`;
        settings.set({ ack: sound });
        if (sound === 'voice') app.acks?.prepare().catch(() => {});
        const sample = sound === 'off' ? null : app.acks?.pick();
        const reply = ctx.session?.turn?.reply;
        if (sample && reply && ctx.mode === 'voice') reply.pushSound(sample, 'heard-you sound');
        return sound === 'off' ? 'No sound from now on: you just answer.' : `From now on that is the sound when you are spoken to: ${sound}${sound === 'voice' ? ' (a short word in your current voice, recorded the first time each voice is used)' : ''}.${sample && reply ? ' It was just played once as a sample.' : ''}`;
      },
    },
    {
      name: 'set_speed',
      description: 'How fast you talk. 1.0 is normal; 0.7 is slow, 1.4 is fast.',
      schema: input({ speed: N('0.6 to 1.6') }, ['speed']),
      run: async ({ speed }) => {
        const s = Math.max(0.6, Math.min(1.6, Number(speed) || 1));
        settings.set({ speed: Math.round(s * 100) / 100 });
        return `Speed is now ${settings.get('speed')}x.`;
      },
    },
    {
      name: 'set_volume',
      description: 'How loud you are, as a percentage. 100 is full volume.',
      schema: input({ percent: N('5 to 150') }, ['percent']),
      run: async ({ percent }) => {
        const p = Math.max(5, Math.min(150, Number(percent) || 100));
        settings.set({ volume: p / 100 });
        return `Volume is now ${Math.round(p)}%.`;
      },
    },
    {
      name: 'set_chattiness',
      description: 'How readily you jump into the conversation unprompted, 0 to 100. 0 means you only speak when spoken to; 50 is the default.',
      schema: input({ percent: N('0 to 100') }, ['percent']),
      run: async ({ percent }, ctx) => {
        const p = Math.max(0, Math.min(100, Number(percent) || 0));
        settings.set({ chattiness: p / 100 });
        if (ctx.session) ctx.session.penalty = 0;
        return `Chattiness is now ${Math.round(p)}%.`;
      },
    },
    {
      name: 'stop_talking',
      description: 'Go quiet. You keep listening and remembering, but only answer when someone calls you by name. Use when told to shut up or stay out of it.',
      schema: input({ minutes: N('for how long, default 10') }),
      run: async ({ minutes }) => {
        const m = Math.max(1, Math.min(600, Number(minutes) || 10));
        settings.set({ mutedUntil: Date.now() + m * 60000 });
        return `Quiet for ${m} minutes: only answering when called by name.`;
      },
    },
    {
      name: 'resume_talking',
      description: 'Undo stop_talking: take part in the conversation normally again.',
      schema: input({}),
      run: async (_, ctx) => {
        settings.set({ mutedUntil: 0 });
        if (ctx.session) (ctx.session.quietUntil = 0), (ctx.session.penalty = 0);
        return 'Back to normal.';
      },
    },
    {
      name: 'set_listening',
      description: 'Stop or resume listening to one person. While not listened to, nothing they say is transcribed or remembered. People can only change this for themselves unless the owner asks.',
      schema: input({ user: S('name or id; omit for the person asking'), listen: B('true to listen, false to stop') }, ['listen']),
      run: async ({ user, listen }, ctx) => {
        const target = user ? await findUser(app, user, ctx) : ctx.requester;
        if (!target) return `I do not know who "${user}" is.`;
        if (target !== ctx.requester && ctx.requester !== ctx.ownerId) return 'Not allowed: people can only turn listening on or off for themselves.';
        const ignored = new Set(settings.get('ignored'));
        if (listen) ignored.delete(target);
        else ignored.add(target);
        settings.set({ ignored: [...ignored] });
        return `${app.memory.personName(target) || target}: ${listen ? 'listening again' : 'no longer listening'}.`;
      },
    },
    {
      name: 'set_focus',
      description: 'Tell yourself you are in the middle of something with particular people: a game by voice (chess, a quiz, twenty questions), a bet, a task you are walking someone through. While it lasts you treat every line from those people as possibly meant for you, so they do not have to say your name each time. Call it as soon as such a thing starts. It ends by itself after a while with no activity.',
      schema: input({ what: S('what is going on and what you are waiting for, e.g. "blind chess against Rafa; I play black; waiting for his move"'), with_users: A({ type: 'string' }, 'who it is with (names or ids); omit for the person asking'), minutes: N('how long to keep it without activity, default 20') }, ['what']),
      run: async ({ what, with_users, minutes }, ctx) => {
        if (!ctx.session) return 'This only applies in a voice call.';
        const ids = [];
        for (const u of with_users?.length ? with_users : []) {
          const id = await findUser(app, u, ctx);
          if (id) ids.push(id);
        }
        if (!ids.length && ctx.requester) ids.push(ctx.requester);
        if (!ids.length) return 'Say who it is with.';
        ctx.session.setFocus({ users: ids, what, minutes: Math.max(2, Math.min(180, Number(minutes) || 20)) });
        return `Focused: ${what} (with ${ids.map((i) => app.memory.personName(i) || i).join(', ')}). You will hear their lines without being called.`;
      },
    },
    {
      name: 'clear_focus',
      description: 'End the focus set with set_focus: the game or task is over.',
      schema: input({}),
      run: async (_, ctx) => {
        if (ctx.session) ctx.session.focus = null;
        return 'Focus cleared.';
      },
    },
    {
      name: 'set_language_lock',
      description: 'Force speech recognition to one language, or let it detect Portuguese/English per sentence (auto, the default). Lock only if detection keeps getting it wrong.',
      schema: input({ mode: E(['auto', 'pt', 'en'], 'auto, pt or en') }, ['mode']),
      run: async ({ mode }) => {
        settings.set({ languageLock: mode });
        return mode === 'auto' ? 'Detecting Portuguese or English per sentence.' : `Speech recognition locked to ${mode}.`;
      },
    },
  ];
}
