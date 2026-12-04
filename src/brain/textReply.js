// Answering in text when the bot is written to and no call is going on (or in a DM).

import { cfg } from '../config.js';
import { logger, serialQueue, withTimeout } from '../util.js';
import { loadImages } from '../vision.js';
import { runLoop } from './loop.js';
import { preamble, systemPrompt } from './prompts.js';
import { plain } from './speaker.js';

const log = logger('text');
const queues = new Map();

/**
 * @param m {channel, channelId, channelName, guildId, guildName, userId, name, text, ts, lineId, dm}
 */
export function replyInText(app, m) {
  if (!queues.has(m.channelId)) queues.set(m.channelId, serialQueue());
  return queues.get(m.channelId)(() => answer(app, m).catch((e) => log.error(`text reply failed: ${app.llm.explain('brain', e)}`)));
}

async function answer(app, m) {
  const { memory, llm, registry, settings } = app;
  const place = m.dm
    ? `You are not in a voice call at the moment. ${m.name} is writing to you in a private message (DM). You are the same ${cfg.name} here as in the calls: what happened in the calls you know here, and what is written here you will also know the next time you are in a call. Only ${m.name} sees what you write here.`
    : `You are not in a voice call at the moment. ${m.name} wrote to you in the text channel #${m.channelName} on the server "${m.guildName}".`;
  const pre = preamble({ memory, session: {}, people: [{ id: m.userId, name: m.name }], settings, ownerId: app.ownerId, place });
  const recent = memory.recentChannelLines(m.channelId, 25).map((u) => memory.formatLine(u, { msg: true }));
  let mem = '';
  try {
    const hits = await withTimeout(memory.search(m.text, { limit: 5 }), 1200, 'recall');
    if (hits.length) mem = `[memory] Things you remember that may matter here:\n${hits.map((h) => `- ${memory.formatHit(h)}`).join('\n')}`;
  } catch {
    /* answer without recall */
  }
  const shown = m.images?.length ? (await loadImages(m.images)).images : [];
  const pictures = shown.length ? ` The ${shown.length === 1 ? 'picture' : `${shown.length} pictures`} that came with their message (attached, or in the message they replied to) ${shown.length === 1 ? 'is' : 'are'} shown to you here.` : '';
  const turn = `[turn] ${m.name} wrote to you.${pictures} Answer in writing: this reply is posted as a text message, not spoken. Keep it short and in your own voice; links are fine in text.`;
  const conversation = [{ role: 'user', text: pre }, { role: 'user', text: [...recent, mem, turn].filter(Boolean).join('\n'), ...(shown.length ? { images: shown } : {}) }];
  const ctx = { session: null, mode: 'text', requester: m.userId, requesterName: m.name, triggerTs: m.ts, ownerId: app.ownerId, ownerName: memory.personName(app.ownerId), channel: m.channel, guildId: m.guildId };
  try {
    await m.channel.sendTyping?.();
  } catch {
    /* not important */
  }
  const res = await runLoop({ llm, system: systemPrompt({ hidden: llm.looksUpTools?.('brain') ? registry.hiddenGroups() : [] }), conversation, registry, ctx });
  const text = plain(String(res.text || '').replace(/<pass>/gi, ''));
  if (!text) return;
  await app.sendText(m.channel, text);
  log.info(`${cfg.name} -> ${m.dm ? `DM ${m.name}` : `#${m.channelName}`}: ${text}`);
}
