// What is going on around the bot: who is in the call, what they are playing or listening to,
// who is sharing a screen. Changes worth mentioning become event lines in the transcript; the
// rest shows up in the "[now]" snapshot the model gets before it speaks.

const TYPE = { PLAYING: 0, STREAMING: 1, LISTENING: 2, WATCHING: 3, CUSTOM: 4, COMPETING: 5 };

export function activityOf(presence) {
  const out = { playing: null, game: null, listening: null, watching: null, status: null };
  for (const a of presence?.activities || []) {
    if (a.type === TYPE.PLAYING || a.type === TYPE.COMPETING) {
      out.game = a.name;
      out.playing = [a.name, a.details, a.state].filter(Boolean).join(', ');
    } else if (a.type === TYPE.LISTENING) {
      out.listening = a.details ? `${a.details}${a.state ? ` by ${a.state}` : ''}${a.name && a.name !== 'Spotify' ? ` (${a.name})` : ''}` : a.name;
    } else if (a.type === TYPE.WATCHING || a.type === TYPE.STREAMING) {
      out.watching = [a.name, a.details].filter(Boolean).join(', ');
    } else if (a.type === TYPE.CUSTOM && a.state) {
      out.status = a.state;
    }
  }
  return out;
}

export class Awareness {
  constructor({ guild, channelId }) {
    this.guild = guild;
    this.channelId = channelId;
    this.topic = null;
    this.music = ''; // what the music bot is playing, refreshed by the session
    this.steamNow = new Map(); // user id -> the game Steam shows them in, refreshed by the session
    this.kith = ''; // who is on Kith and who is showing a screen or camera there, refreshed by the session
  }

  get channel() {
    return this.guild.channels.cache.get(this.channelId);
  }

  /** Humans in the call. */
  members() {
    const out = [];
    for (const [, m] of this.channel?.members || []) {
      if (m.user.bot) continue;
      const v = m.voice;
      const doing = activityOf(m.presence);
      // many people hide their game from Discord: their linked Steam account still shows it
      const onSteam = this.steamNow.get(m.id);
      if (onSteam && !doing.game) {
        doing.game = onSteam;
        doing.playing = `${onSteam} (seen on Steam)`;
      }
      out.push({
        id: m.id,
        name: m.displayName || m.user.username,
        muted: Boolean(v?.selfMute || v?.serverMute),
        deaf: Boolean(v?.selfDeaf || v?.serverDeaf),
        streaming: Boolean(v?.streaming),
        video: Boolean(v?.selfVideo),
        ...doing,
      });
    }
    return out;
  }

  /** Other bots in the call (music bots and the like). */
  bots() {
    return [...(this.channel?.members?.values() || [])].filter((m) => m.user.bot && m.id !== this.guild.client.user.id).map((m) => m.displayName || m.user.username);
  }

  describe(m) {
    const bits = [];
    if (m.deaf) bits.push('deafened');
    else if (m.muted) bits.push('muted');
    if (m.streaming) bits.push('sharing screen');
    if (m.video) bits.push('camera on');
    if (m.playing) bits.push(`playing ${m.playing}`);
    if (m.listening) bits.push(`listening to ${m.listening}`);
    if (m.watching) bits.push(`watching ${m.watching}`);
    return bits.length ? `${m.name} (${bits.join('; ')})` : m.name;
  }

  snapshot() {
    const people = this.members().map((m) => this.describe(m));
    const bots = this.bots();
    const parts = [`In the call: ${people.join(', ') || 'nobody but you'}.`];
    if (bots.length) parts.push(`Other bots here: ${bots.join(', ')}.`);
    if (this.music) parts.push(`Music (Nifty): ${this.music}.`);
    if (this.kith) parts.push(this.kith);
    if (this.topic) parts.push(`Current topic: ${this.topic}.`);
    return parts.join(' ');
  }

  /** Event lines for a voice state change, relative to our channel. */
  voiceEvents(oldState, newState) {
    const member = newState.member || oldState.member;
    if (!member || member.user.bot) return [];
    const name = member.displayName || member.user.username;
    const was = oldState.channelId === this.channelId;
    const is = newState.channelId === this.channelId;
    const base = { userId: member.id, name };
    if (!was && is) return [{ ...base, type: 'join', text: `${name} joined the call` }];
    if (was && !is) return [{ ...base, type: 'leave', text: `${name} left the call` }];
    if (!is) return [];
    const out = [];
    if (!oldState.streaming && newState.streaming) out.push({ ...base, type: 'stream', text: `${name} started sharing their screen` });
    if (oldState.streaming && !newState.streaming) out.push({ ...base, type: 'stream', text: `${name} stopped sharing their screen` });
    if (!oldState.selfVideo && newState.selfVideo) out.push({ ...base, type: 'video', text: `${name} turned their camera on` });
    return out;
  }

  /** Event lines for a presence change of someone in the call. */
  presenceEvents(oldPresence, newPresence) {
    const member = newPresence?.member;
    if (!member || member.user.bot || member.voice?.channelId !== this.channelId) return [];
    const name = member.displayName || member.user.username;
    const before = activityOf(oldPresence);
    const after = activityOf(newPresence);
    const base = { userId: member.id, name, type: 'game' };
    if (after.game && after.game !== before.game) return [{ ...base, text: `${name} started playing ${after.game}` }];
    if (!after.game && before.game) return [{ ...base, text: `${name} stopped playing ${before.game}` }];
    return [];
  }
}
