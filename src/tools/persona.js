// Tools for the bot's own lasting character: rules people give it about how to talk, the group's
// expressions it should pick up, its nickname, and a few party tools (dice, random picks).

import { randomInt } from 'node:crypto';
import { A, E, input, N, S } from './registry.js';

/** "2d6+3", "d20", "1d20 + 2d4 - 1" -> {total, parts}. Throws on nonsense. */
export function rollDice(notation, rand = (sides) => randomInt(1, sides + 1)) {
  const text = String(notation || '').toLowerCase().replace(/\s+/g, '');
  if (!text || !/^[+-]?(\d*d\d+|\d+)([+-](\d*d\d+|\d+))*$/.test(text)) throw new Error('write dice like d20, 2d6+3 or 1d20+1d4');
  const parts = [];
  let total = 0;
  let dice = 0;
  for (const m of text.matchAll(/([+-]?)(?:(\d*)d(\d+)|(\d+))/g)) {
    const sign = m[1] === '-' ? -1 : 1;
    if (m[4] !== undefined) {
      total += sign * Number(m[4]);
      parts.push(`${sign < 0 ? '-' : '+'} ${m[4]}`);
      continue;
    }
    const count = Number(m[2] || 1);
    const sides = Number(m[3]);
    if (count < 1 || count > 100 || sides < 2 || sides > 1000 || (dice += count) > 100) throw new Error('at most 100 dice, with 2 to 1000 sides');
    const rolls = Array.from({ length: count }, () => rand(sides));
    total += sign * rolls.reduce((a, b) => a + b, 0);
    parts.push(`${sign < 0 ? '-' : '+'} ${count}d${sides} [${rolls.join(', ')}]`);
  }
  return { total, text: `${parts.join(' ').replace(/^\+ /, '')} = ${total}` };
}

export function personaTools(app) {
  const { memory } = app;
  return [
    {
      name: 'set_style_rule',
      description:
        'Make a lasting change to how you talk or behave, when someone tells you to: "para de falar companheiro", "me chama de chefe", "fala menos formal", "não usa essa palavra". It is kept forever, across calls and restarts, until someone removes it. Write the rule as a clear instruction to yourself, including who asked if it only concerns them. Use it every time such a request is made; otherwise you will forget it after this call.',
      schema: input({ rule: S('the instruction to yourself, e.g. "Never call anyone \'companheiro\'." or "Call Rafa \'chefe\'."') }, ['rule']),
      run: async ({ rule }, ctx) => {
        const id = memory.addStyleRule(rule, ctx.requesterName || null);
        return id ? `Kept for good as rule ${id}: "${rule}". Follow it from now on.` : 'There was nothing to keep.';
      },
    },
    {
      name: 'list_style_rules',
      description: 'The lasting rules about how you talk and behave, with their ids.',
      schema: input({}),
      run: async () => {
        const rules = memory.styleRules();
        return rules.length ? rules.map((r) => `${r.id}: ${r.text}${r.by ? ` (asked by ${r.by})` : ''}`).join('\n') : 'No rules yet.';
      },
    },
    {
      name: 'remove_style_rule',
      description: 'Drop one of your lasting style rules, when someone says it no longer applies.',
      schema: input({ id: N('rule id from list_style_rules') }, ['id']),
      run: async ({ id }) => (memory.removeStyleRule(id) ? `Rule ${id} removed.` : `There is no rule ${id}.`),
    },
    {
      name: 'set_pronunciation',
      description:
        'Fix for good how your voice says a name or a word. Call it on your own the moment someone corrects how you said something ("é Hódji, não Ród") or tells you how a name sounds. From the next sentence on your voice reads the word that way; keep writing the word itself normally.',
      schema: input(
        { word: S('the name or word as it is written, e.g. "Rafa"'), say_as: S('how it should sound, respelled so a voice reading it in that language gets it right, e.g. "Hódji"'), language: E(['pt', 'en'], 'the language the respelling is read in, default pt') },
        ['word', 'say_as'],
      ),
      run: async ({ word, say_as, language }, ctx) => {
        if (!String(word || '').trim() || !String(say_as || '').trim()) return 'Give the word and how it should sound.';
        memory.upsertLexicon({ term: word, lang: language || 'pt', say: String(say_as).trim(), user: ctx.requester || null });
        ctx.session?.speaker.refreshLexicon();
        return `From now on your voice says "${word}" as "${say_as}". Keep writing it as "${word}".`;
      },
    },
    {
      name: 'learn_expression',
      description: 'Add a slang word, saying or inside expression to the group vocabulary you use, when someone teaches you one or asks you to start saying it ("aprende essa gíria", "a gente fala assim"). From then on you use it the way they do, and your voice pronounces it right.',
      schema: input(
        { term: S('the word or phrase as they say it'), meaning: S('what they mean by it and when they use it'), language: E(['pt', 'en'], 'the language whose pronunciation it follows'), example: S('a line showing how it is used'), say_as: S('optional respelling if a voice would mispronounce it') },
        ['term', 'meaning'],
      ),
      run: async ({ term, meaning, language, example, say_as }, ctx) => {
        memory.upsertLexicon({ term, lang: language || null, meaning, say: say_as || null, example: example || null, user: ctx.requester || null, count: 3 });
        ctx.session?.speaker.refreshLexicon();
        return `Learned "${term}": ${meaning}. Use it the way they do.`;
      },
    },
    {
      name: 'roll_dice',
      description: 'Roll dice. Accepts tabletop notation: d6, d20, 2d6+3, 1d20+1d4-1. Always use this for dice; never invent a result.',
      schema: input({ dice: S('what to roll, e.g. "d20" or "2d6+3"') }, ['dice']),
      run: async ({ dice }) => rollDice(dice).text,
    },
    {
      name: 'pick_random',
      description: 'Pick at random and fairly: who goes first, who pays, which map, or split people into teams. Always use this instead of choosing yourself.',
      schema: input({ options: A({ type: 'string' }, 'the things or people to choose from'), count: N('how many to pick, default 1'), teams: N('instead of picking, split everyone into this many teams') }, ['options']),
      run: async ({ options, count, teams }) => {
        const pool = [...new Set((options || []).map((o) => String(o).trim()).filter(Boolean))];
        if (pool.length < 2) return 'Give at least two options.';
        for (let i = pool.length - 1; i > 0; i--) {
          const k = randomInt(0, i + 1);
          [pool[i], pool[k]] = [pool[k], pool[i]];
        }
        if (teams && teams >= 2) {
          const n = Math.min(Math.floor(teams), pool.length);
          const out = Array.from({ length: n }, () => []);
          pool.forEach((p, i) => out[i % n].push(p));
          return out.map((t, i) => `Team ${i + 1}: ${t.join(', ')}`).join('\n');
        }
        return pool.slice(0, Math.max(1, Math.min(pool.length, Math.floor(count || 1)))).join(', ');
      },
    },
  ];
}
