// The Discord side: connect, join the right voice channel on boot, follow the owner, archive every
// text message, and turn Discord events into things the session can react to.

import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { Awareness, activityOf } from '../awareness.js';
import { Session } from '../brain/session.js';
import { replyInText } from '../brain/textReply.js';
import { cfg, nameRegex } from '../config.js';
import { logger, truncate } from '../util.js';
import { fileTags, messageImages } from '../vision.js';
import { VoiceIO } from './voice.js';

const log = logger('discord');
const BASE = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages];
const PRIVILEGED = [GatewayIntentBits.MessageContent, GatewayIntentBits.GuildPresences, GatewayIntentBits.GuildMembers];

function makeClient(privileged) {
  return new Client({ intents: privileged ? [...BASE, ...PRIVILEGED] : BASE, partials: [Partials.Channel, Partials.Message] });
}

/** Logs in. If the privileged intents are not switched on in the developer portal, runs without them. */
async function login(token) {
  let client = makeClient(true);
  try {
    await client.login(token);
    return { client, privileged: true };
  } catch (e) {
    if (e?.code !== 'DisallowedIntents' && !/disallowed intents/i.test(String(e?.message))) throw e;
    client.destroy();
    log.warn('Message Content, Presence and Server Members intents are not enabled for this bot in the Discord developer portal.');
    log.warn('Running without them: no text-message reading, no awareness of games or music. Enable them under Bot > Privileged Gateway Intents.');
    client = makeClient(false);
    await client.login(token);
    return { client, privileged: false };
  }
}

const humansIn = (channel) => [...(channel?.members?.values() || [])].filter((m) => !m.user.bot).length;

export async function startBot(app) {
  const { client, privileged } = await login(process.env.DISCORD_TOKEN);
  app.client = client;
  app.privileged = privileged;
  let nameRe = nameRegex(app.settings.get('aliases'));
  app.refreshName = () => {
    nameRe = nameRegex(app.settings.get('aliases'));
    if (app.session) app.session.nameRe = nameRe;
  };
  let follow = null; // user id whose voice channel we follow, if autojoin is a person
  let emptyTimer = null;
  let joining = false;

  // ------------------------------------------------------------------ sending and archiving text

  app.archiveMessage = (msg, sessionId = null) => {
    if (!msg?.id || (!msg.content && !msg.attachments?.size)) return null;
    const own = msg.author?.id === client.user.id;
    const name = own ? cfg.name : msg.member?.displayName || msg.author?.globalName || msg.author?.username || '?';
    const files = fileTags(msg);
    if (!own && !msg.author?.bot) app.memory.seePerson({ id: msg.author.id, name });
    return app.memory.add({
      sessionId, ts: msg.createdTimestamp, kind: own ? 'bot' : 'text', userId: msg.author?.id, name: msg.author?.bot && !own ? `${name} (bot)` : name,
      guildId: msg.guildId || null, channelId: msg.channelId, channelName: msg.guild ? msg.channel?.name : 'dm', msgId: msg.id, text: truncate((msg.content || '') + files, 4000),
    });
  };

  app.sendText = async (channel, text, { replyTo = null, mentionUsers = [] } = {}) => {
    const parts = [];
    for (let rest = String(text); rest.length; ) {
      let cut = rest.length <= 1900 ? rest.length : rest.lastIndexOf('\n', 1900);
      if (cut < 600) cut = Math.min(rest.length, 1900);
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^\n/, '');
    }
    let last = null;
    for (const [i, content] of parts.entries()) {
      last = await channel.send({
        content,
        allowedMentions: { parse: [], users: mentionUsers, repliedUser: false },
        ...(i === 0 && replyTo ? { reply: { messageReference: String(replyTo), failIfNotExists: false } } : {}),
      });
      app.archiveMessage(last, app.session?.guildId === last.guildId ? app.session.id : null);
    }
    return last;
  };

  /**
   * Finds anyone on the server by name, nickname, mention or id, whether or not Jack has ever
   * heard them. Speech recognition splits or respells names, so the match ignores spaces and case.
   */
  app.findUser = async (ref, ctx = {}) => {
    const raw = String(ref || '').trim().replace(/^@/, '');
    if (!raw) return null;
    const id = raw.replace(/^<@!?(\d+)>$/, '$1');
    const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const want = norm(id);
    const namesOf = (m) => [m.displayName, m.user.username, m.user.globalName].filter(Boolean).map(norm);
    const pick = (members) => {
      const all = [...members.values()].filter((m) => !m.user.bot);
      return all.find((m) => namesOf(m).includes(want)) || all.find((m) => namesOf(m).some((n) => n.startsWith(want) || (want.length >= 4 && n.includes(want))));
    };
    const guilds = [client.guilds.cache.get(ctx.guildId), ...client.guilds.cache.values()].filter((g, i, a) => g && a.indexOf(g) === i);
    for (const guild of guilds) {
      let member = null;
      if (/^\d{15,}$/.test(id)) member = await guild.members.fetch(id).catch(() => null);
      else {
        member = pick(guild.members.cache);
        // not in the cache: ask Discord, by the name as heard and by its first word
        for (const query of [raw, raw.replace(/\s+/g, ''), raw.split(/\s+/)[0]]) {
          if (member) break;
          const found = await guild.members.fetch({ query, limit: 10 }).catch(() => null);
          if (found?.size) member = pick(found) || null;
        }
      }
      if (member && !member.user.bot) {
        app.memory.seePerson({ id: member.id, name: member.displayName || member.user.username });
        return member.id;
      }
    }
    return null;
  };

  // ------------------------------------------------------------------ voice sessions

  app.joinChannel = async (channel) => {
    if (joining || app.session?.channelId === channel.id || app.shuttingDown) return;
    joining = true;
    try {
      if (app.session) await app.endSession('moving channels');
      const io = new VoiceIO({ guild: channel.guild, channel, isIgnored: (id) => app.settings.isIgnored(id) });
      await io.join();
      const awareness = new Awareness({ guild: channel.guild, channelId: channel.id });
      const session = new Session(app, { io, awareness, guildId: channel.guild.id, guildName: channel.guild.name, channelId: channel.id, channelName: channel.name, homeChannel: channel });
      app.session = session;
      io.on('disconnected', () => app.endSession('disconnected'));
      await session.start();
    } catch (e) {
      log.error(`could not join "${channel.name}": ${e.message}`);
      app.session = null;
    } finally {
      joining = false;
    }
  };

  app.endSession = async (reason) => {
    const session = app.session;
    if (!session) return;
    app.session = null;
    clearTimeout(emptyTimer);
    session.stop(reason);
    app.afterSession?.(session.id);
  };

  function findVoiceChannelOf(userId) {
    for (const guild of client.guilds.cache.values()) {
      const vs = guild.voiceStates.cache.get(userId);
      if (vs?.channelId) return vs.channel;
    }
    return null;
  }

  async function autojoin() {
    const id = String(cfg.autojoin || '').trim();
    if (!id) return log.info('no autojoin target set: waiting to be used in text');
    const channel = await client.channels.fetch(id).catch(() => null);
    if (channel?.isVoiceBased?.()) {
      if (humansIn(channel) > 0) await app.joinChannel(channel);
      else log.info(`voice channel "${channel.name}" is empty: joining as soon as someone is in it`);
      app.autojoinChannelId = channel.id;
      return;
    }
    follow = id;
    const user = await client.users.fetch(id).catch(() => null);
    if (!user) return log.warn(`autojoin id ${id} is neither a voice channel nor a user I can see`);
    app.memory.seePerson({ id, name: user.globalName || user.username });
    const where = findVoiceChannelOf(id);
    if (where) await app.joinChannel(where);
    else log.info(`${user.globalName || user.username} is not in a voice channel: joining as soon as they are`);
  }

  // ------------------------------------------------------------------ events

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    try {
      const userId = newState.id;
      const session = app.session;
      if (userId === client.user.id) {
        if (session && !newState.channelId) app.endSession('removed from the channel');
        return;
      }
      if (newState.channelId && !oldState.channelId && !newState.member?.user.bot) app.timers.happened('joins_call', userId);
      // follow the person (or channel) we were told to join on boot
      if (!app.shuttingDown && newState.channelId && newState.channelId !== oldState.channelId) {
        const wanted = (follow && userId === follow) || (app.autojoinChannelId && newState.channelId === app.autojoinChannelId && !session);
        if (wanted && session?.channelId !== newState.channelId && !newState.member?.user.bot) {
          app.joinChannel(newState.channel);
          return;
        }
      }
      if (!session) return;
      for (const ev of session.awareness.voiceEvents(oldState, newState)) session.onEvent(ev, { consider: ev.type === 'join' });
      // an empty call is over: wait a little in case someone is just reconnecting
      clearTimeout(emptyTimer);
      if (humansIn(session.awareness.channel) === 0) emptyTimer = setTimeout(() => humansIn(app.session?.awareness.channel) === 0 && app.endSession('everyone left'), 20000);
    } catch (e) {
      log.error('voice state handler:', e);
    }
  });

  // what someone is doing right now, for reminders tied to games and music
  app.activityNow = (userId) => {
    for (const guild of client.guilds.cache.values()) {
      const m = guild.members.cache.get(userId);
      if (m?.presence) return activityOf(m.presence);
    }
    return null;
  };  const lastActivity = new Map(); // userId -> {game, listening, online}: presence arrives once per shared server

  client.on(Events.PresenceUpdate, (oldPresence, newPresence) => {
    try {
      // event-based reminders ("when I start playing...", "when Pedro puts on...")
      const userId = newPresence?.userId;
      if (userId && !newPresence.user?.bot) {
        const after = activityOf(newPresence);
        const now = { game: after.playing || '', listening: after.listening || '', online: Boolean(newPresence.status && newPresence.status !== 'offline') };
        const seen = lastActivity.get(userId);
        const prior = activityOf(oldPresence);
        const before = seen || { game: prior.playing || '', listening: prior.listening || '', online: Boolean(oldPresence?.status && oldPresence.status !== 'offline') };
        lastActivity.set(userId, now);
        if (now.game && (now.game.split(',')[0] !== before.game.split(',')[0])) app.timers.happened('starts_playing', userId, { value: now.game, previous: before.game });
        if (now.listening && now.listening !== before.listening) app.timers.happened('starts_listening', userId, { value: now.listening, previous: before.listening });
        if (now.online && !before.online) app.timers.happened('comes_online', userId);
      }
      const session = app.session;
      if (!session || newPresence?.guild?.id !== session.guildId) return;
      for (const ev of session.awareness.presenceEvents(oldPresence, newPresence)) session.onEvent(ev);
    } catch (e) {
      log.error('presence handler:', e);
    }
  });

  client.on(Events.MessageCreate, async (msg) => {
    try {
      if (msg.partial) msg = await msg.fetch().catch(() => msg);
      if (msg.author?.id === client.user.id || msg.system) return;
      const dm = !msg.guild;
      const name = msg.member?.displayName || msg.author.globalName || msg.author.username;
      const mentionsBot = msg.mentions?.users?.has(client.user.id) || msg.mentions?.repliedUser?.id === client.user.id;
      const text = truncate((msg.content || '').replace(new RegExp(`<@!?${client.user.id}>`, 'g'), `@${cfg.name}`), 4000);
      // the address a sign-in ended on: used here and then gone, never shown to the model or remembered
      const signIn = msg.author.bot ? null : await app.integrations?.takeMessage(msg.author.id, msg.content);
      if (signIn) return void (await msg.author.send(signIn));
      const session = app.session;

      // While he is in a call there is one Jack: a message on the call's server and a private
      // message both land in the call's own conversation, so what is written to him anywhere is
      // known where he is talking, and his written answers know what is going on in the call.
      if (session && !msg.author.bot && (dm || (msg.guildId === session.guildId && cfg.behavior.textAwareness))) {
        app.memory.seePerson({ id: msg.author.id, name });
        const files = fileTags(msg);
        if (text || files) {
          const replied = msg.reference?.messageId ? await msg.fetchReference().catch(() => null) : null;
          await session.onTextMessage({
            msgId: msg.id, channel: msg.channel, channelId: msg.channelId, channelName: dm ? 'DM' : msg.channel.name, userId: msg.author.id, name, text: text + files, ts: msg.createdTimestamp,
            mentionsBot, dm, images: [...messageImages(msg), ...(replied ? messageImages(replied) : [])],
          });
        }
        return;
      }
      const lineId = app.archiveMessage(msg, session && msg.guildId === session.guildId ? session.id : null);
      if (msg.author.bot || !cfg.behavior.replyToTextMentions || (!text && !msg.attachments.size)) return;
      if (dm || mentionsBot || nameRe.test(text)) {
        // pictures attached to the message, or to the message it replies to, are shown to him with the question
        const replied = msg.reference?.messageId ? await msg.fetchReference().catch(() => null) : null;
        const images = [...messageImages(msg), ...(replied ? messageImages(replied) : [])];
        replyInText(app, { images, channel: msg.channel, channelId: msg.channelId, channelName: dm ? 'dm' : msg.channel.name, guildId: msg.guildId || null, guildName: msg.guild?.name, userId: msg.author.id, name, text, ts: msg.createdTimestamp, lineId, dm });
      }
    } catch (e) {
      log.error('message handler:', e);
    }
  });

  client.on(Events.Error, (e) => log.error('client error:', e.message));
  client.on(Events.ShardDisconnect, () => log.warn('gateway disconnected; discord.js will reconnect'));

  // ------------------------------------------------------------------ ready

  await new Promise((resolve) => (client.isReady() ? resolve() : client.once(Events.ClientReady, resolve)));
  log.info(`logged in as ${client.user.tag} on ${client.guilds.cache.size} server(s)`);
  if (privileged) {
    for (const guild of client.guilds.cache.values()) {
      await guild.members.fetch({ withPresences: true }).catch((e) => log.debug(`could not list members of ${guild.name}: ${e.message}`));
    }
  }
  if (!app.ownerId) {
    const idLooksLikeUser = cfg.autojoin && !(await client.channels.fetch(String(cfg.autojoin)).catch(() => null));
    if (idLooksLikeUser) app.ownerId = String(cfg.autojoin);
    else {
      const application = await client.application.fetch().catch(() => null);
      app.ownerId = application?.owner?.ownerId || application?.owner?.id || '';
    }
  }
  log.info(`owner: ${app.ownerId || 'unknown'}`);
  app.autojoin = autojoin;
  return client;
}
