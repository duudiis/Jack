// Checks the Discord side without joining any call:  node test/discord_check.js
//
// Logs in, reports which servers the bot is in, whether the privileged intents are enabled,
// what the autojoin id points at, and whether it has the voice permissions it needs. Then logs out.

import { Client, Events, GatewayIntentBits, PermissionFlagsBits } from 'discord.js';

const { cfg } = await import('../src/config.js');

const BASE = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages];
const PRIVILEGED = { 'Message Content': GatewayIntentBits.MessageContent, Presence: GatewayIntentBits.GuildPresences, 'Server Members': GatewayIntentBits.GuildMembers };

async function tryLogin(intents) {
  const client = new Client({ intents });
  try {
    await client.login(process.env.DISCORD_TOKEN);
    await new Promise((r) => (client.isReady() ? r() : client.once(Events.ClientReady, r)));
    return client;
  } catch (e) {
    client.destroy();
    if (e?.code === 'DisallowedIntents' || /disallowed intents/i.test(String(e?.message))) return null;
    throw e;
  }
}

if (!process.env.DISCORD_TOKEN) {
  console.log('DISCORD_TOKEN is not set in .env');
  process.exit(2);
}

let client;
try {
  client = await tryLogin([...BASE, ...Object.values(PRIVILEGED)]);
} catch (e) {
  console.log(`Login failed: ${e.code || ''} ${e.message}`);
  process.exit(1);
}
if (client) {
  console.log('Privileged intents: all three enabled (Message Content, Presence, Server Members)');
} else {
  console.log('Privileged intents: NOT all enabled. Checking one by one...');
  for (const [name, intent] of Object.entries(PRIVILEGED)) {
    const c = await tryLogin([...BASE, intent]);
    console.log(`  ${name}: ${c ? 'enabled' : 'DISABLED (turn on under Bot > Privileged Gateway Intents)'}`);
    await c?.destroy();
  }
  client = await tryLogin(BASE);
}

console.log(`Logged in as ${client.user.tag} (application id ${client.user.id})`);
console.log(`Servers: ${client.guilds.cache.size ? client.guilds.cache.map((g) => `"${g.name}" (${g.memberCount} members)`).join(', ') : 'NONE: the bot has not been invited to any server yet'}`);
if (!client.guilds.cache.size) {
  console.log(`Invite link: https://discord.com/oauth2/authorize?client_id=${client.user.id}&scope=bot&permissions=${(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.ReadMessageHistory | PermissionFlagsBits.Connect | PermissionFlagsBits.Speak | PermissionFlagsBits.UseVAD | PermissionFlagsBits.AddReactions | PermissionFlagsBits.EmbedLinks | PermissionFlagsBits.AttachFiles | PermissionFlagsBits.CreatePublicThreads | PermissionFlagsBits.SendMessagesInThreads | PermissionFlagsBits.SendPolls).toString()}`);
}

const id = String(cfg.autojoin || '');
if (id) {
  const channel = await client.channels.fetch(id).catch(() => null);
  if (channel?.isVoiceBased?.()) {
    console.log(`Autojoin id is the voice channel "${channel.name}" on "${channel.guild.name}"`);
  } else {
    const user = await client.users.fetch(id).catch(() => null);
    if (user) {
      console.log(`Autojoin id is the user ${user.globalName || user.username}: the bot follows them into voice`);
      let found = false;
      for (const guild of client.guilds.cache.values()) {
        const member = await guild.members.fetch(id).catch(() => null);
        if (!member) continue;
        found = true;
        const vc = guild.voiceStates.cache.get(id)?.channel;
        console.log(`  on "${guild.name}": ${vc ? `in voice channel "${vc.name}" right now` : 'not in a voice channel right now'}`);
        const me = guild.members.me;
        const target = vc || guild.channels.cache.find((c) => c.isVoiceBased?.());
        if (target && me) {
          const p = target.permissionsFor(me);
          const need = { 'View Channel': PermissionFlagsBits.ViewChannel, Connect: PermissionFlagsBits.Connect, Speak: PermissionFlagsBits.Speak, 'Send Messages': PermissionFlagsBits.SendMessages };
          const missing = Object.entries(need).filter(([, bit]) => !p?.has(bit)).map(([n]) => n);
          console.log(`  permissions in "${target.name}": ${missing.length ? `MISSING ${missing.join(', ')}` : 'ok (view, connect, speak, send messages)'}`);
        }
      }
      if (!found && client.guilds.cache.size) console.log('  that user is not on any server the bot is in');
    } else {
      console.log(`Autojoin id ${id} is neither a channel nor a user the bot can see`);
    }
  }
}
await client.destroy();
process.exit(0);
