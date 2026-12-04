// Music tools: control Nifty, the music bot, through its dashboard (see src/nifty.js).

import { clockTime, trackFull, trackLine } from '../nifty.js';
import { sleep, truncate } from '../util.js';
import { E, input, N, S } from './registry.js';

export function musicTools(app) {
  const nifty = app.nifty;
  const who = (ctx) => ctx.requester || ctx.ownerId; // the action is attributed to whoever asked
  const guild = (ctx) => {
    if (!ctx.guildId) throw new Error('music only works on a server');
    return ctx.guildId;
  };

  /** What the listeners would want to hear back after a change. */
  async function after(ctx, waitMs = 900) {
    await sleep(waitMs); // the bot applies the action a moment after it is sent
    try {
      const s = await nifty.state(guild(ctx));
      if (!s.player) return s.upcoming.length ? `Nothing is playing; ${s.upcoming.length} track(s) waiting in the queue.` : 'Nothing is playing and nothing is queued.';
      return `Now ${s.player.playing ? 'playing' : 'paused on'} ${trackLine(s.player.track)}, volume ${s.player.volume}, ${s.upcoming.length} more in the queue${s.upcoming[0] ? ` (next: ${trackLine(s.upcoming[0])})` : ''}.`;
    } catch (e) {
      return `Sent. I could not read the result back (${e.message}).`;
    }
  }

  // ---- choosing the right result ----
  const flat = (x) => String(x || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const SMALL = new Set('a o e as os de do da dos das no na the of and by feat ft com um uma em para pra music musica song official oficial video clipe'.split(' '));
  // a different rendering of a song: only wanted when it was asked for
  const VARIANT = ['remix', 'live', 'ao vivo', 'cover', 'karaoke', 'instrumental', 'sped up', 'speed up', 'slowed', 'nightcore', 'tutorial', 'parody', 'parodia', 'reaction', 'react', '8d', 'bass boosted', 'piano', '1 hour', '10 hours', 'acoustic', 'acustico'];
  const near = (a, b) => {
    // the same word, give or take a letter ("acioly" and "aciole")
    if (a === b) return true;
    if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    let j = 0;
    while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return Math.max(a.length, b.length) - i - j <= 1;
  };
  const idOf = (t) => t.entryId ?? `${t.trackId}|${t.title}`;
  const describe = (r) => `${r.title}${r.artist ? ` by ${r.artist}` : ''} [${[r.kind, r.duration, r.source].filter(Boolean).join(', ')}]`;
  // the best few songs and the best few videos, so one kind never pushes the other off the list
  const both = (ranked, each = 4) => [...ranked.filter((r) => r.kind === 'song').slice(0, each), ...ranked.filter((r) => r.kind === 'video').slice(0, each)];
  const choices = (list) => list.map((r, i) => `${i + 1}. ${describe(r)}\n   play: ${r.play}`).join('\n');

  /**
   * Songs and videos for a name, best first, each with {score, sure}. `sure` means it clearly is
   * what was asked: every word of the name is in its title or artist, and it is not some other
   * rendering (a remix, a live take, a cover) that nobody asked for.
   */
  function rank(query, results, source = 'auto') {
    const words = flat(query).split(' ').filter((w) => w && !SMALL.has(w));
    const asked = flat(query);
    const pool = results.filter((r) => (r.kind === 'song' || r.kind === 'video') && (source === 'youtube' ? r.source === 'YouTube' : source === 'catalog' ? r.source !== 'YouTube' : true));
    return pool
      .map((r, i) => {
        const hay = flat(`${r.title} ${r.artist}`);
        const have = hay.split(' ');
        const hit = words.length ? words.filter((w) => have.some((h) => near(w, h))).length / words.length : 0;
        const odd = VARIANT.filter((v) => new RegExp(`\\b${v}\\b`).test(hay) && !new RegExp(`\\b${v}\\b`).test(asked)).length;
        // a studio track from the catalogue beats a video with the same words; earlier results break ties
        const score = hit - Math.min(0.5, odd * 0.3) + (r.kind === 'song' ? 0.08 : 0) - i * 0.004;
        return { ...r, score, sure: hit >= 0.99 && !odd };
      })
      .sort((a, b) => b.score - a.score);
  }

  async function send(ctx, action, args) {
    const { delivered } = await nifty.action(guild(ctx), who(ctx), action, args);
    if (!delivered) throw new Error('Nifty is not connected to its dashboard right now');
  }

  return [
    {
      name: 'music_now_playing',
      description: 'What Nifty, the music bot, is playing right now: track, where it comes from (Deezer or YouTube), position, volume, loop and shuffle, what comes next, and what you put on lately and what that turned into.',
      schema: input({}),
      run: async (_, ctx) => {
        const s = await nifty.state(guild(ctx));
        if (!s.connected) return 'Nifty is offline.';
        if (!s.player) return s.upcoming.length ? `Nothing is playing. ${s.upcoming.length} track(s) are waiting in the queue.` : 'Nothing is playing and nothing is queued.';
        const p = s.player;
        return [
          `${p.playing ? 'Playing' : 'Paused'}: ${trackFull(p.track)} at ${clockTime(p.progress)}${p.track.addedBy ? `, added by ${p.track.addedBy}` : ''}${p.track.url ? ` <${p.track.url}>` : ''}`,
          `volume ${p.volume}; loop ${p.loop || 'off'}; shuffle ${p.shuffle ? 'on' : 'off'}; autoplay ${s.autoplay ? 'on' : 'off'}`,
          `next: ${s.upcoming.slice(0, 5).map((t, i) => `${i + 1}. ${trackFull(t)}`).join('; ') || 'nothing queued'}${s.upcoming.length > 5 ? ` (+${s.upcoming.length - 5} more)` : ''}`,
          ...(nifty.lastAsked(guild(ctx)).length ? [`put on through you lately: ${nifty.lastAsked(guild(ctx)).map((a) => `"${a.query}"${a.by ? ` for ${a.by}` : ''} -> ${a.got}`).join('; ')}`] : []),
          ...(s.autoplay && s.suggestions.length ? [`then from autoplay: ${s.suggestions.slice(0, 3).map(trackLine).join('; ')}${s.suggestions.length > 3 ? ` (+${s.suggestions.length - 3} more, see music_autoplay)` : ''}`] : []),
        ].join('\n');
      },
    },
    {
      name: 'music_play',
      narrate: true, // he says what he is doing as the command goes out
      description:
        'Put music on through Nifty: a song, artist, album or playlist by name, or a link (YouTube, Spotify, Deezer). A name is looked up in both the music catalogue (Deezer: studio tracks, clean sound) and YouTube (everything else: memes, originals the catalogue lacks, live versions, videos). source "youtube" looks only on YouTube: use it when they say "do YouTube", when it is a meme, a video or something no label released, or when the catalogue gave the wrong version. When one result clearly is what was asked, it is played and the answer names it and where it came from: say that. When none clearly is, nothing is played and you get the closest ones from both places: pick the right one yourself and call this again with its "play" link, or ask which they meant. Nifty joins the voice channel of the person asking by itself. By default the music goes to the end of the queue; when="next" plays it right after the current track, when="now" immediately. Names heard through speech recognition are often garbled: use the real title and artist if you can work them out.',
      schema: input(
        {
          query: S('what to play: "Numb Linkin Park" (title and artist together finds it best), an artist or album name, or a link'),
          when: E(['queue', 'next', 'now'], 'where it goes, default queue'),
          kind: E(['song', 'album', 'playlist', 'artist'], 'what the name refers to, default song'),
          source: E(['auto', 'youtube', 'catalog'], 'where to look, default auto (both)'),
        },
        ['query'],
      ),
      run: async ({ query, when, kind, source }, ctx) => {
        // Nifty only acts on links (that is what its dashboard sends), so a name is looked up first
        // and the best match's link is what gets played.
        let link = String(query).trim();
        let picked = null;
        let others = [];
        if (!/^https?:\/\//i.test(link)) {
          const results = await nifty.search(link);
          const want = kind || 'song';
          if (want === 'song') {
            const ranked = rank(link, results, source);
            if (!ranked.length) return `Nothing found for "${query}"${source === 'youtube' ? ' on YouTube' : source === 'catalog' ? ' in the catalogue (try source "youtube")' : ''}. Check the name (speech recognition may have garbled it) or ask them to spell it.`;
            others = ranked.slice(1, 4);
            if (!ranked[0].sure) {
              // nothing clearly is the one: better to choose with open eyes than to put on the wrong song
              return `Nothing played yet: no result clearly is "${query}". The closest ones:\n${choices(both(ranked))}\nIf one of them is it, call music_play with its "play" link. If the name may be wrong, try it another way (the real title, the artist), or ask which they meant.`;
            }
            picked = ranked[0];
          } else {
            picked = results.find((r) => r.kind === want) || results[0];
            if (!picked) return `Nothing found for "${query}". Check the name (speech recognition may have garbled it) or ask them to spell it.`;
          }
          link = picked.play;
        }
        const before = await nifty.state(guild(ctx)).catch(() => null);
        const had = new Set((before?.tracks || []).map(idOf));
        await send(ctx, 'play', { query: link, now: when === 'now', next: when === 'next' });
        // Nifty needs a moment to join the voice channel and load the track: look until it shows up
        let now = null;
        let added = [];
        for (let i = 0; i < 7 && !added.length; i++) {
          await sleep(800);
          now = await nifty.state(guild(ctx)).catch(() => null);
          added = now && before ? now.tracks.filter((t) => !had.has(idOf(t))) : [];
        }
        const what = picked ? describe(picked) : link;
        if (!added.length) {
          return `Asked Nifty for ${what}, but nothing was added after several seconds. Nifty only joins when the person asking is in a normal voice channel, and it will not leave another channel it is already playing in on this server.`;
        }
        // what actually landed in the queue is the truth, not what the search said
        const first = added[0];
        const current = now.player?.track;
        const isCurrent = current && idOf(current) === idOf(first);
        const place = now.upcoming.findIndex((t) => idOf(t) === idOf(first));
        const where = isCurrent ? 'It is playing now.' : place === 0 ? `It plays next, after ${current ? trackLine(current) : 'the current track'}.` : place > 0 ? `It is number ${place + 1} in the queue; playing now: ${current ? trackLine(current) : 'nothing'}.` : '';
        const got = added.length > 1 ? `${added.length} tracks, starting with ${trackFull(first)}` : trackFull(first);
        nifty.noteAsked(guild(ctx), { by: ctx.requesterName || '', query: String(query).trim().slice(0, 80), got });
        const alt = others.length ? `\nIf that is not the one they meant, the other matches were:\n${choices(others)}` : '';
        return `Added ${got}. ${where}${alt}`;
      },
    },
    {
      name: 'music_control',
      narrate: true, // he says what he is doing as the command goes out
      description: 'Control playback on Nifty: pause, resume, skip to the next track, go back to the previous one, restart the current track, toggle shuffle, cycle the loop mode, toggle autoplay (music_autoplay switches it on or off for certain, and shows its picks), clear the queue, or make Nifty join the voice channel of the person asking.',
      schema: input({ action: E(['pause', 'resume', 'skip', 'back', 'restart', 'shuffle', 'loop', 'autoplay', 'clear', 'join'], 'what to do') }, ['action']),
      run: async ({ action }, ctx) => {
        if (action === 'pause' || action === 'resume') {
          // Nifty only has a toggle, so look first
          const s = await nifty.state(guild(ctx));
          if (!s.player) return 'Nothing is loaded to pause or resume.';
          if (s.player.playing === (action === 'resume')) return `It is already ${action === 'resume' ? 'playing' : 'paused'}.`;
          await send(ctx, 'togglePause');
        } else if (action === 'restart') await send(ctx, 'seek', { position: 0 });
        else await send(ctx, { skip: 'skip', back: 'back', shuffle: 'shuffle', loop: 'loop', autoplay: 'toggleAutoplay', clear: 'clear', join: 'summon' }[action]);
        return `Done (${action}). ${await after(ctx)}`;
      },
    },
    {
      name: 'music_volume',
      narrate: true, // he says what he is doing as the command goes out
      description: 'Set Nifty\'s volume. 100 is normal. For "louder" or "quieter", read the current volume with music_now_playing and move it by about 20.',
      schema: input({ volume: N('0 to 150') }, ['volume']),
      run: async ({ volume }, ctx) => {
        const v = Math.max(0, Math.min(150, Math.round(Number(volume) || 0)));
        await send(ctx, 'volume', { volume: v });
        return `Volume set to ${v}.`;
      },
    },
    {
      name: 'music_seek',
      narrate: true, // he says what he is doing as the command goes out
      description: 'Jump to a point in the current track, in seconds from its start ("go to one minute" = 60).',
      schema: input({ seconds: N('seconds from the start') }, ['seconds']),
      run: async ({ seconds }, ctx) => {
        await send(ctx, 'seek', { position: Math.max(0, Math.round(Number(seconds) * 1000)) });
        return `Moved to ${clockTime(Number(seconds) * 1000)}.`;
      },
    },
    {
      name: 'music_queue',
      description: 'Nifty\'s queue: what is coming up, numbered. The numbers are what music_queue_edit takes.',
      schema: input({ limit: N('how many upcoming tracks, default 15') }),
      run: async ({ limit }, ctx) => {
        const s = await nifty.state(guild(ctx));
        if (!s.player && !s.upcoming.length) return 'Nothing is playing and nothing is queued.';
        const n = Math.max(1, Math.min(50, limit || 15));
        const lines = s.upcoming.slice(0, n).map((t, i) => `${i + 1}. ${trackLine(t)}${t.addedBy ? ` — ${t.addedBy}` : ''}`);
        const auto = s.autoplay ? `\nAutoplay is on: when the queue runs out Nifty carries on with its own picks${s.suggestions.length ? `, starting with ${s.suggestions.slice(0, 3).map(trackLine).join('; ')}` : ''} (music_autoplay shows and edits them).` : '';
        return `${s.player ? `Now: ${trackLine(s.player.track)}\n` : ''}Up next (${s.upcoming.length}):\n${lines.join('\n') || 'nothing'}${s.upcoming.length > n ? `\n(+${s.upcoming.length - n} more)` : ''}${auto}`;
      },
    },
    {
      name: 'music_autoplay',
      narrate: true, // he says what he is doing as the command goes out
      description:
        'Nifty\'s autoplay: the songs it picks by itself to keep the music going once the queue runs out ("Next from: Autoplay"). "show" lists the picks, numbered, and says whether autoplay is on. "on" and "off" switch it. With numbers from that list: "remove" drops picks (Nifty takes it as "not this kind of song" and learns from it), "play_now" plays one immediately, "play_next" puts picks right after the current track, "add_to_queue" moves picks to the end of the real queue, "move" changes a pick\'s place among the picks. Use it for "o que vem depois?", "tira essa da autoplay", "essa que vai tocar não, pula ela", "bota essa sugestão na fila".',
      schema: input(
        {
          action: E(['show', 'on', 'off', 'remove', 'play_now', 'play_next', 'add_to_queue', 'move'], 'what to do'),
          numbers: { type: 'array', items: { type: 'number' }, description: 'which picks, by their number in the list (1 = the first one autoplay would play); several at once for remove, play_next and add_to_queue' },
          to: N('for move: the new place in the list (1 = first)'),
        },
        ['action'],
      ),
      run: async ({ action, numbers, to }, ctx) => {
        const s = await nifty.state(guild(ctx));
        if (!s.connected) return 'Nifty is offline.';
        const list = (state, max = 12) =>
          state.suggestions.length
            ? `${state.suggestions.slice(0, max).map((t, i) => `${i + 1}. ${trackLine(t)}`).join('\n')}${state.suggestions.length > max ? `\n(+${state.suggestions.length - max} more)` : ''}`
            : 'no picks lined up right now (Nifty chooses them from what has been playing)';
        const where = (state) => `${state.upcoming.length ? `They start after the ${state.upcoming.length} track(s) still in the queue.` : 'The queue is empty, so the first pick is what plays next.'}`;

        if (action === 'show') return `Autoplay is ${s.autoplay ? 'on' : 'off'}. ${s.autoplay ? where(s) : 'Nothing plays by itself when the queue ends.'}\n${list(s)}`;
        if (action === 'on' || action === 'off') {
          // Nifty only has a toggle, so look first
          if (s.autoplay === (action === 'on')) return `Autoplay is already ${action}.`;
          await send(ctx, 'toggleAutoplay');
          await sleep(1500); // turning it on makes Nifty choose its picks, which takes a moment
          const now = await nifty.state(guild(ctx)).catch(() => null);
          if (!now) return `Sent (autoplay ${action}); I could not read the result back.`;
          if (now.autoplay !== (action === 'on')) return `I asked Nifty to turn autoplay ${action}, but it still shows ${now.autoplay ? 'on' : 'off'}.`;
          return action === 'on' ? `Autoplay is on. ${where(now)}\n${list(now)}` : 'Autoplay is off: the music stops when the queue ends.';
        }

        if (!s.suggestions.length) return `There are no autoplay picks to ${action.replace(/_/g, ' ')}${s.autoplay ? ' right now' : ': autoplay is off'}.`;
        const wanted = [...new Set((numbers || []).map((x) => Math.round(Number(x))))];
        if (!wanted.length) return 'Say which pick, by its number in the list (music_autoplay show).';
        const bad = wanted.filter((x) => !s.suggestions[x - 1]);
        if (bad.length) return `There is no pick number ${bad.join(', ')}; the list has ${s.suggestions.length}.\n${list(s)}`;
        // every pick is taken from this one reading of the list and sent by its stable id, so
        // removing several cannot hit the wrong song as the list shifts
        const picks = wanted.map((x) => s.suggestions[x - 1]);
        const single = action === 'play_now' || action === 'move' ? picks.slice(0, 1) : picks;
        if (action === 'move') {
          const place = Math.round(Number(to));
          if (!(place >= 1 && place <= s.suggestions.length)) return `Say where to move it: a place from 1 to ${s.suggestions.length}.`;
          await send(ctx, 'autoplayMove', { autoId: single[0].autoId, toIndex: place - 1 });
        } else {
          const name = { remove: 'autoplayRemove', play_now: 'autoplayPlay', play_next: 'autoplayPlayNext', add_to_queue: 'autoplayQueue' }[action];
          // "play next" in list order: sent last to first, since each one lands right after the current track
          for (const t of action === 'play_next' ? [...single].reverse() : single) await send(ctx, name, { autoId: t.autoId });
        }
        await sleep(900);
        const now = await nifty.state(guild(ctx)).catch(() => null);
        const done = `Done (${action.replace(/_/g, ' ')}): ${single.map(trackLine).join('; ')}.`;
        if (!now) return `${done} I could not read the result back.`;
        const playing = now.player ? ` Now ${now.player.playing ? 'playing' : 'paused on'} ${trackLine(now.player.track)}; ${now.upcoming.length} in the queue.` : '';
        return `${done}${playing}\nAutoplay picks now:\n${list(now, 8)}`;
      },
    },
    {
      name: 'music_queue_edit',
      narrate: true, // he says what he is doing as the command goes out
      description: 'Change one track in Nifty\'s queue, by its number in music_queue: remove it, play it right now, move it to play next, or move it to the end.',
      schema: input({ action: E(['remove', 'play_now', 'play_next', 'move_to_last'], 'what to do with it'), number: N('its number in the upcoming list (1 = the next track)') }, ['action', 'number']),
      run: async ({ action, number }, ctx) => {
        const s = await nifty.state(guild(ctx));
        const t = s.upcoming[Math.round(Number(number)) - 1];
        if (!t) return `There is no track number ${number}; ${s.upcoming.length} are queued.`;
        // the stable entry id goes along, so a queue that shifted in between cannot hit the wrong track
        await send(ctx, { remove: 'remove', play_now: 'playNow', play_next: 'playNext', move_to_last: 'moveToLast' }[action], { trackId: t.trackId, ...(t.entryId ? { entryId: t.entryId } : {}) });
        return `Done (${action.replace(/_/g, ' ')}): ${trackLine(t)}. ${await after(ctx)}`;
      },
    },
    {
      name: 'music_search',
      narrate: true,
      description:
        'Search for music without playing it: the catalogue (Deezer: songs, albums, artists, playlists) and YouTube (videos) together, to find the exact one or to offer choices. source "youtube" shows only YouTube results, "catalog" only the catalogue. Each result says where it is from and comes with the "play" link to pass to music_play.',
      schema: input({ query: S('what to look for'), source: E(['all', 'youtube', 'catalog'], 'where to look, default all') }, ['query']),
      run: async ({ query, source }, ctx) => {
        guild(ctx);
        const results = await nifty.search(query);
        const from = (r) => (source === 'youtube' ? r.source === 'YouTube' : source === 'catalog' ? r.source !== 'YouTube' : true);
        // a few of each kind, so the songs of the catalogue do not push the YouTube videos off the list
        const take = { song: 6, video: 6, album: 3, artist: 2, playlist: 3 };
        const shown = [];
        for (const kind of ['song', 'video', 'album', 'artist', 'playlist']) {
          const items = (kind === 'song' || kind === 'video' ? rank(query, results.filter((r) => r.kind === kind), source === 'all' ? 'auto' : source) : results.filter((r) => r.kind === kind && from(r))).slice(0, take[kind]);
          shown.push(...items);
        }
        if (!shown.length) return `Nothing found${source === 'youtube' ? ' on YouTube' : source === 'catalog' ? ' in the catalogue' : ''}.`;
        return truncate(choices(shown), 3800);
      },
    },
  ];
}
