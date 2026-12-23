// His own soundboard: short sound effects he plays in the call himself, without the music bot.
//
// Every sound comes out of his own voice connection, in order with whatever he is saying; Discord's
// soundboard button is never used. A sound is found by name among the server's soundboard sounds and
// Discord's built-in ones (only their audio is taken) and on MyInstants (its public search API), or
// given as a link or a file in the chat; it is converted with ffmpeg and played as his own audio.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { cfg } from '../config.js';
import { download } from '../files.js';
import { logger, truncate } from '../util.js';
import { E, input, N, S } from './registry.js';

const log = logger('sounds');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const flat = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
// sounds made to hurt: left out unless that is what was asked for
const HARSH = /ear\s*rape|earrape|bass\s*boost|loud(est)?\b|estourad|100\s*db/i;

const SITE = 'https://www.myinstants.com';
const unescape = (t) => String(t).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * Sounds on MyInstants matching a name: [{name, url}]. Read from the site's own search page: its
 * API started asking for an account (it answers 401), so that is only tried when the page gives nothing.
 */
export async function searchInstants(query, fetcher = fetch) {
  const harsh = HARSH.test(query);
  const keep = (list) => list.filter((x) => x.url && x.name && (harsh || !HARSH.test(x.name))).map((x) => ({ name: x.name.trim(), url: x.url, from: 'MyInstants' }));
  const ask = (url, accept) => fetcher(url, { headers: { 'User-Agent': UA, Accept: accept }, signal: AbortSignal.timeout(10000) });
  let problem = null;
  try {
    const r = await ask(`${SITE}/en/search/?name=${encodeURIComponent(query)}`, 'text/html');
    if (!r.ok) throw new Error(`the sound site answered ${r.status}`);
    const html = await r.text();
    // each result is a play button holding the file, followed by a link holding the name
    const found = [...html.matchAll(/onclick="play\('([^']+\.(?:mp3|ogg|wav|m4a))'[^"]*"[\s\S]{0,600}?class="instant-link[^"]*"[^>]*>([^<]+)</gi)].map((m) => ({ url: new URL(unescape(m[1]), SITE).href, name: unescape(m[2]) }));
    // with nothing to show, the page lists popular sounds instead: results that share no word with the name are those
    const words = String(query).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
    const shares = (x) => words.some((w) => flat(x.name).includes(w));
    if (found.length) return keep(!words.length || shares(found[0]) ? found : found.filter(shares));
  } catch (e) {
    problem = e;
  }
  try {
    const r = await ask(`${SITE}/api/v1/instants/?format=json&name=${encodeURIComponent(query)}`, 'application/json');
    if (!r.ok) throw new Error(`the sound site answered ${r.status}`);
    return keep(((await r.json()).results || []).map((x) => ({ url: String(x?.sound || ''), name: String(x?.name || '') })));
  } catch (e) {
    if (problem) throw problem; // neither way worked: say why the page failed
    return []; // the page answered and simply had no such sound
  }
}

/** An audio file as what the voice connection plays: 48 kHz stereo PCM, cut to a length, at a volume. */
function toPcm(file, { seconds, volume }) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-i', file, '-t', String(seconds), '-vn', '-af', `volume=${volume.toFixed(2)}`, '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'];
    execFile(cfg.files?.ffmpeg || 'ffmpeg', args, { encoding: 'buffer', timeout: 30000, maxBuffer: 48 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(err.code === 'ENOENT' ? 'ffmpeg is not installed, so sounds cannot be played' : `that file could not be played as a sound (${truncate(String(stderr || err.message).trim(), 160)})`));
      if (!stdout?.length) return reject(new Error('there was no sound in that file'));
      resolve(stdout);
    });
  });
}

export function soundTools(app) {
  const played = []; // when sounds were played lately, to keep it from becoming a wall of noise
  const cache = new Map(); // address -> PCM, for the sounds asked for again and again
  let defaults = null;

  /** The audio of Discord's soundboard sounds, this server's and the built-in ones: [{name, url, from}] */
  async function discordSounds(guild) {
    const out = [];
    try {
      for (const s of ((await guild?.soundboardSounds?.fetch()) || new Map()).values()) if (s.available !== false) out.push({ name: s.name, url: `https://cdn.discordapp.com/soundboard-sounds/${s.soundId}`, from: 'this server' });
    } catch (e) {
      log.debug('server sounds:', e.message);
    }
    try {
      defaults ||= [...(await app.client.fetchDefaultSoundboardSounds()).values()].map((s) => ({ name: s.name, url: `https://cdn.discordapp.com/soundboard-sounds/${s.soundId}`, from: 'Discord' }));
      out.push(...defaults);
    } catch (e) {
      log.debug('built-in sounds:', e.message);
    }
    return out;
  }

  /** Everything matching a name: the server's own sounds first, then the web. */
  async function find(query, guild) {
    const want = flat(query);
    const own = (await discordSounds(guild)).filter((s) => flat(s.name) === want || (want.length >= 4 && (flat(s.name).includes(want) || want.includes(flat(s.name)))));
    let web = [];
    try {
      web = await searchInstants(query);
    } catch (e) {
      if (!own.length) throw e;
    }
    return [...own, ...web];
  }

  /** Plays PCM in the call: in order with what he is saying, or on its own when he is not speaking (asked in writing). */
  async function playInCall(session, pcm, label) {
    const reply = session.turn?.reply;
    if (reply && !reply.closed && !reply.ended) return reply.pushSound(pcm, label) ? 'queued' : 'dropped';
    const own = session.speaker.begin({ nameRe: session.nameRe });
    own.pushSound(pcm, label);
    own.end();
    const out = await own.done();
    return out.held ? 'no gap' : out.interrupted ? 'cut' : 'played';
  }

  /** A sound file (a link or a path on this PC) as audio ready to play in the call. Kept in memory for the next time. */
  async function load(file) {
    const seconds = cfg.sounds?.maxSeconds ?? 12;
    const volume = Math.max(0.05, Math.min(1.5, (app.settings?.get?.('volume') ?? 1) * (cfg.sounds?.volume ?? 0.6)));
    const key = `${file}|${seconds}|${volume.toFixed(2)}`;
    let pcm = cache.get(key);
    if (pcm) return pcm;
    let local = file;
    const remote = /^https?:[/][/]/i.test(file);
    if (remote) {
      const got = await download(file);
      if (got.size > 8 * 1024 * 1024) throw new Error('that file is too big to be a sound effect');
      local = got.path;
    }
    pcm = await toPcm(local, { seconds, volume });
    if (remote) fs.rm(local, { force: true }, () => {}); // only the converted sound is kept, in memory
    cache.set(key, pcm);
    if (cache.size > 16) cache.delete(cache.keys().next().value);
    return pcm;
  }

  /** True when there have been too many sounds in the last minute. */
  function tooMany() {
    const now = Date.now();
    while (played.length && now - played[0] > 60000) played.shift();
    return played.length >= (cfg.sounds?.perMinute ?? 8);
  }

  // what trigger words use to play a sound without going through the tool
  app.sounds = { find, load, playInCall, tooMany, played: () => played.push(Date.now()) };

  return [
    {
      name: 'soundboard',
      description:
        'Your own soundboard: play a short sound effect in the call yourself (sad trombone, airhorn, a bell, applause, "bruh", any meme sound). This is not music and does not go through the music bot. "play" takes the sound\'s name, a link to an audio file, or an audio file from the chat ("msg:<channel>/<message>", "latest"), and plays the best match right away, in order with what you are saying. "search" lists what matches a name so you can pick ("pick": its number). Every sound comes out of your own voice in the call. They are found among this server\'s soundboard sounds, Discord\'s built-in ones (quack, airhorn, cricket, golf clap, sad horn, ba dum tss) and MyInstants, which has nearly every meme sound; they are cut to a few seconds. It works when asked in a private message too, as long as you are in a call: the sound plays in the call. Use it when asked, and once in a while on your own when a moment begs for it; a soundboard gets old fast.',
      schema: input(
        { action: E(['play', 'search'], 'default play'), sound: S('the sound: a name ("sad trombone"), a link to an audio file, or an audio file from the chat'), pick: N('which match to play when the first is not the one, from a search (1 is the first)') },
        ['sound'],
      ),
      run: async ({ action, sound, pick }, ctx) => {
        const session = ctx.session || app.session;
        const guild = session ? app.client?.guilds.cache.get(session.guildId) : null;
        const query = String(sound || '').trim();
        if (!query) return 'Say which sound.';
        const isRef = /^(https?:\/\/|msg:|file:|saved:|latest$|last$)/i.test(query) || /^\d{15,}(\/\d{15,})?$/.test(query);

        if (action === 'search') {
          if (isRef) return 'That is a file, not a name: just play it.';
          const found = await find(query, guild);
          return found.length ? `Sounds matching "${query}" (play with pick):\n${found.slice(0, 12).map((s, i) => `${i + 1}. ${s.name} (${s.from})`).join('\n')}` : `No sound found for "${query}". Try other words, in English too.`;
        }

        if (!session?.active) return 'You are not in a call right now, so there is nowhere to play it.';
        const now = Date.now();
        if (tooMany()) return 'Not now: that is a lot of sounds in one minute. Give it a moment.';

        let name = query;
        let file = null;
        if (isRef) {
          const got = app.refs ? (await app.refs.localFiles([query], ctx))[0] : await download(query);
          if (!got) return 'There is no file there to play.';
          file = got.path;
          name = got.name || 'that file';
        } else {
          const found = await find(query, guild);
          if (!found.length) return `No sound found for "${query}". Try other words (in English too), or search to see what there is.`;
          const chosen = found[Math.max(1, Math.min(found.length, Math.round(pick || 1))) - 1];
          name = chosen.name;
          file = chosen.url;
        }

        const pcm = await load(file);
        const how = await playInCall(session, pcm, name);
        if (how === 'dropped') return 'It could not be played: you had already finished speaking. Try again.';
        if (how === 'no gap') return `Not played: people were talking the whole time and "${name}" never got a gap. Try again in a moment.`;
        played.push(now);
        session.addLine?.({ kind: 'event', text: `You played the sound "${name}" on your soundboard.`, pend: false });
        const length = `${Math.round(pcm.length / 19200) / 10} s`;
        return how === 'queued'
          ? `"${name}" (${length}) plays in the call right after what you are saying. Say nothing about it unless there is something to add.`
          : `"${name}" (${length}) ${how === 'cut' ? 'started playing in the call and was cut short by someone talking' : 'was played in the call'}.`;
      },
    },
  ];
}
