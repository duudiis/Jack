// Client for Kith, the friends' voice rooms with cameras and screen sharing, through its
// assistant API. The contract it speaks is written down in docs/kith-assistant-api.md.
//
// Set kith.url in config.json (Kith's address) and KITH_ASSISTANT_TOKEN in .env.

import { cfg } from './config.js';

const MAX_FRAME_BYTES = 4_000_000;

export class Kith {
  get url() {
    return String(cfg.kith?.url || '').replace(/\/+$/, '');
  }

  get ready() {
    return Boolean(this.url && process.env.KITH_ASSISTANT_TOKEN);
  }

  async request(path, query = {}, timeoutMs = 8000) {
    if (!this.ready) throw new Error('Kith is not connected yet: set kith.url in config.json and KITH_ASSISTANT_TOKEN in .env');
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    let r;
    try {
      r = await fetch(`${this.url}${path}${qs.size ? `?${qs}` : ''}`, { headers: { Authorization: `Bearer ${process.env.KITH_ASSISTANT_TOKEN}` }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new Error(`Kith did not answer (${e.name === 'TimeoutError' ? 'timed out' : e.message})`);
    }
    if (r.status === 401 || r.status === 403) throw new Error('Kith rejected the assistant token');
    if (!r.ok) {
      const data = await r.json().catch(() => ({}));
      if (r.status === 404 && !data.error && !data.message) throw new Error('Kith does not have the assistant API yet (see docs/kith-assistant-api.md)');
      throw new Error(data.error || data.message || `Kith answered ${r.status}`);
    }
    return r;
  }

  /**
   * Who is on Kith: [{id, name, bridge: {guildId, channelId}|null, members}], where a member is
   * {userId (Discord id), name, onKith, muted, deafened, camera, sharing, watching: [userId]}.
   * People with onKith false are in the Discord channel a room is bridged to, not on Kith itself.
   */
  async state() {
    const s = await (await this.request('/assistant/state')).json();
    const id = (v) => String(v ?? '').replace(/^discord:/, '');
    return (s.rooms || [])
      .map((room) => ({
        id: String(room.id),
        name: room.name || String(room.id),
        bridge: room.bridge?.guildId ? { guildId: String(room.bridge.guildId), channelId: String(room.bridge.channelId || '') } : null,
        members: (room.members || []).map((m) => ({
          userId: id(m.discordId || m.id),
          name: m.name || 'someone',
          onKith: m.origin !== 'discord',
          muted: Boolean(m.muted),
          deafened: Boolean(m.deafened),
          camera: Boolean(m.camera),
          sharing: Boolean(m.sharing),
          watching: (m.watching || []).map(id),
        })),
      }))
      .filter((room) => room.members.length);
  }

  /** One still frame of someone's screen or camera: {mediaType, data (base64), capturedAt, fresh}. */
  async frame({ room, user, source = 'screen', maxWidth = 1920 }) {
    const r = await this.request('/assistant/frame', { room, user, source, maxWidth }, 12000); // their app is asked for the frame, which takes a moment
    const buffer = Buffer.from(await r.arrayBuffer());
    if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) throw new Error('Kith answered with something that is not a picture');
    if (buffer.length > MAX_FRAME_BYTES) throw new Error('the frame Kith sent is too big to look at');
    return {
      mediaType: 'image/jpeg',
      data: buffer.toString('base64'),
      capturedAt: Number(r.headers.get('x-kith-captured-at')) || Date.now(),
      fresh: r.headers.get('x-kith-fresh') !== 'false',
      width: Number(r.headers.get('x-kith-width')) || null,
      height: Number(r.headers.get('x-kith-height')) || null,
    };
  }
}

/** Where a person is on Kith right now: {room, member} or null. Only people on Kith itself count. */
export function findOnKith(rooms, userId) {
  for (const room of rooms) {
    const member = room.members.find((m) => m.onKith && m.userId === String(userId));
    if (member) return { room, member };
  }
  return null;
}

/** "muted; sharing their screen; camera on" */
export function kithBits(m) {
  return [m.deafened ? 'deafened' : m.muted ? 'muted' : null, m.sharing ? 'sharing their screen' : null, m.camera ? 'camera on' : null].filter(Boolean);
}
