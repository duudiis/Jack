// The tool that sets up trigger words (see src/triggers.js).

import { cfg, nameRegex } from '../config.js';
import { wordsOf } from '../triggers.js';
import { parseJson } from '../util.js';
import { A, B, E, findUser, input, N, S, validate } from './registry.js';

const ANYONE = /^(anyone|everyone|everybody|all|todos|todo mundo|qualquer um|geral)$/i;
const ME = /^(me|eu|myself|mim)$/i;

export function triggerTools(app) {
  const triggers = app.triggers;
  const list = (guildId) => {
    const all = triggers.on(guildId);
    return all.length ? all.map((t) => `${t.id}. ${triggers.describe(t)}${t.byName ? `, set by ${t.byName}` : ''}`).join('\n') : 'No trigger words are set.';
  };

  /** "me", names, "anyone" -> [{id, name}] (empty for anyone), or a string saying who was not found. */
  async function people(who, ctx, session) {
    const asked = (Array.isArray(who) ? who : [who || 'me']).map((w) => String(w).trim()).filter(Boolean);
    if (!asked.length || asked.some((w) => ANYONE.test(w))) return [];
    const out = new Map();
    for (const w of asked) {
      const id = ME.test(w) ? ctx.requester : await findUser(app, w, ctx);
      if (!id) return `I do not know who "${w}" is. Use "me", "anyone" or names of people here.`;
      out.set(String(id), { id: String(id), name: id === ctx.requester ? ctx.requesterName || w : session?.nameOf?.(id) || w });
    }
    return [...out.values()];
  }

  const tolerance = (v) => Math.max(0, Math.min(0.5, Number(v) > 1 ? Number(v) / 100 : Number(v)));

  return [
    {
      name: 'trigger_words',
      description:
        'Trigger words: something that happens every time a phrase is said in the call, for "toda vez que eu falar X, você faz Y" or "sempre que o Rafa falar X, toca Y". Actions: "add" sets one up, "list" shows them with their numbers, "change" adjusts one by number (only what you pass changes), "remove" takes one away, "test" says whether a line would set anything off. What happens ("does"): "sound" plays a soundboard effect at once ("sound": its name or a link, as for the soundboard); "say" speaks a fixed line at once in your voice ("text"); "tool" runs any of your tools at once with a fixed input ("tool": its name, "input_json": its input as JSON, where "{speaker}" in a text becomes the name of whoever said the phrase): music, messages, timers, images, anything; "do" calls you with an instruction each time, for whatever needs thinking or changes every time ("text": e.g. "tell a random joke, never one you told before"). The first three happen without you being asked, so they are instant; a tool run that way acts for the person who set the trigger up, with their permissions. "who" is who has to say it: "me" (the person asking, the default), names (someone else, or several people), or "anyone". Speech recognition is never exact: "tolerance" is the share of the phrase\'s letters that may come out wrong (0 exact, 0.2 the default, 0.35 for a phrase that keeps being missed, lower for one that goes off by mistake), and "also" lists other ways it gets said or written ("de volta para o futuro", "back to the future"). "whole_line" true means only when the phrase is all they said, not part of a longer sentence: use it for short everyday words. A longer phrase goes off by mistake far less than one short word. When the phrase is said to you by name, nothing goes off by itself: you are told, and decide.',
      schema: input(
        {
          action: E(['add', 'list', 'change', 'remove', 'test'], 'default add'),
          phrase: S('add: the words that set it off, as they are said ("de volta pro futuro"). test: the line to try'),
          also: A({ type: 'string' }, 'other ways the same phrase may be said or come out of speech recognition'),
          who: A({ type: 'string' }, 'who has to say it: ["me"] (default), names of other people, or ["anyone"]'),
          does: E(['sound', 'say', 'tool', 'do'], 'what happens'),
          sound: S('for does "sound": the sound\'s name or a link to an audio file'),
          pick: N('for does "sound": which match, when the first is not the one (1 is the first)'),
          text: S('for does "say": the exact line to speak. For does "do": the instruction you will be given each time'),
          tool: S('for does "tool": the name of the tool to run'),
          input_json: S('for does "tool": that tool\'s input as JSON text, e.g. {"query":"Numb Linkin Park","when":"now"}'),
          tolerance: N('how wrong the transcript may be: share of the phrase\'s letters that may differ, 0 to 0.5 (default 0.2)'),
          whole_line: B('true: only when the phrase is the whole line, not part of a longer sentence'),
          cooldown_seconds: N('how long before it can go off again, default 15 (at least 3)'),
          chance: N('how often it goes off when said, in percent, default 100'),
          enabled: B('change: false switches it off without removing it, true back on'),
          number: N('change, remove: the trigger\'s number in the list'),
        },
        [],
      ),
      run: async ({ action, phrase, also, who, does, sound, pick, text, tool, input_json, tolerance: tol, whole_line, cooldown_seconds, chance, enabled, number }, ctx) => {
        const session = ctx.session || app.session;
        const guildId = ctx.guildId || session?.guildId || null;
        if (action === 'list') return list(guildId);
        if (action === 'remove') {
          const gone = triggers.remove(number);
          return gone ? `Removed: ${triggers.describe(gone)}.` : `There is no trigger number ${number}.\n${list(guildId)}`;
        }
        if (action === 'test') {
          if (!phrase) return 'Give the line to try in "phrase".';
          const hits = triggers.on(guildId).filter((t) => triggers.match(phrase, t.users?.[0]?.id ?? ctx.requester, guildId, { peek: true })?.id === t.id);
          return hits.length ? `"${phrase}" would set off: ${hits.map((t) => `${t.id}. ${triggers.describe(t)}`).join('\n')}` : `"${phrase}" would set nothing off.\n${list(guildId)}`;
        }

        // what a trigger is made of, from what was passed: all of it for "add", only the changes for "change"
        const adding = action !== 'change';
        const old = adding ? null : triggers.get(number);
        if (!adding && !old) return `There is no trigger number ${number}.\n${list(guildId)}`;
        const patch = {};

        if (adding || phrase !== undefined) {
          const said = wordsOf(phrase);
          if (!said.length || said.join('').length < 3) return 'Say which words set it off (at least three letters).';
          if (said.length === 1 && nameRegex(app.settings?.get?.('aliases')).test(said[0])) return `"${phrase}" is your own name: that already calls you.`;
          patch.phrase = String(phrase).trim().slice(0, 80);
        }
        if (adding || also !== undefined) {
          const main = wordsOf(patch.phrase ?? old?.phrase).join(' ');
          patch.also = [...new Set((also || []).map((a) => wordsOf(a).join(' ')).filter((a) => a && a !== main))].slice(0, 8);
        }
        if (adding || who !== undefined) {
          const found = await people(who, ctx, session);
          if (typeof found === 'string') return found;
          patch.users = found;
        }
        if (adding || tol !== undefined) patch.tolerance = tol === undefined ? 0.2 : tolerance(tol);
        if (adding || whole_line !== undefined) patch.whole = Boolean(whole_line);
        if (adding || cooldown_seconds !== undefined) patch.cooldownS = Math.max(3, Math.min(3600, Math.round(Number(cooldown_seconds) || 15)));
        if (adding || chance !== undefined) patch.chance = Math.max(1, Math.min(100, Math.round(Number(chance) || 100)));
        if (enabled !== undefined) patch.on = Boolean(enabled);

        let pcm = null;
        const kind = does ?? old?.does;
        if (adding && !['sound', 'say', 'tool', 'do'].includes(kind)) return 'Say what happens: does "sound", "say", "tool" or "do".';
        if (adding || does !== undefined || sound !== undefined || text !== undefined || tool !== undefined || input_json !== undefined) {
          patch.does = kind;
          if (kind === 'sound') {
            if (!app.sounds) return 'The soundboard is switched off, so a trigger cannot play a sound.';
            const query = String(sound || '').trim();
            if (!query) return 'Say which sound it plays.';
            let chosen = { name: query.split('/').pop().slice(0, 60), url: query };
            if (!/^https?:\/\//i.test(query)) {
              const found = await app.sounds.find(query, guildId ? app.client?.guilds.cache.get(guildId) : null);
              if (!found.length) return `No sound found for "${query}". Try other words (in English too), or search the soundboard to see what there is.`;
              chosen = found[Math.max(1, Math.min(found.length, Math.round(pick || 1))) - 1];
            }
            pcm = await app.sounds.load(chosen.url); // fetched now and kept, so it plays the instant the words are heard
            patch.sound = { name: chosen.name, url: chosen.url };
          } else if (kind === 'tool') {
            const name = String(tool ?? old?.tool ?? '').trim();
            const target = app.registry?.get(name);
            if (!target) return `There is no tool called "${name}". Give the exact name of one of your tools.`;
            if (['trigger_words', 'find_tools', 'connect_account', 'share_home'].includes(name)) return 'That tool cannot be run by a trigger.';
            if (target.tier === 'owner' && ctx.requester !== ctx.ownerId) return `Only ${ctx.ownerName || 'the owner'} can set a trigger that runs ${name}.`;
            const args = input_json === undefined ? old?.input : parseJson(input_json, null);
            if (!args || typeof args !== 'object' || Array.isArray(args)) return `"input_json" has to be the input of ${name} as a JSON object, e.g. {"query":"..."}.`;
            const problem = validate(target.schema, args);
            if (problem) return `That input does not fit ${name}: ${problem}.`;
            patch.tool = name;
            patch.input = args;
          } else {
            const line = String(text ?? old?.text ?? '').trim();
            if (!line) return kind === 'say' ? 'Say the exact line to speak.' : 'Say what you are to do each time.';
            patch.text = line.slice(0, kind === 'say' ? 300 : 500);
          }
        }

        // A trigger acts with the permissions of whoever is behind it, so one that somebody else changes
        // becomes theirs: nobody can turn another person's trigger into something done in that person's name.
        const hands = [...(ctx.alsoAsked || [])].map(String).filter((id) => id !== String(ctx.requester));
        if (hands.length) patch.with = hands;
        if (!adding && String(old.by || '') !== String(ctx.requester || '')) Object.assign(patch, { by: ctx.requester || null, byName: ctx.requesterName || null, with: hands });

        if (adding && triggers.on(guildId).length >= 40) return 'There are already 40 trigger words here. Remove one first.';
        const made = adding ? triggers.add({ guildId: guildId ? String(guildId) : null, by: ctx.requester || null, byName: ctx.requesterName || null, ...patch }) : triggers.change(old.id, patch);
        if (pcm) triggers.keepAudio(made.id, pcm);
        const how = made.does === 'do' ? `Each time, you are called with that instruction, as if ${cfg.name} had been said.` : 'It happens by itself, without you being asked.';
        return `${adding ? 'Set' : 'Changed'} (number ${made.id}): ${triggers.describe(made)}. ${how}`;
      },
    },
  ];
}
