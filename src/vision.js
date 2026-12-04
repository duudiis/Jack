// Seeing pictures: fetching an image so the model can look at it, and finding the pictures in a
// Discord message. Which picture a reference points to ("avatar:rodrigo", "msg:...", a link) is
// decided by the view_image tool in src/tools/discord.js.

import { asPicture } from './files.js';
import { assertPublicUrl } from './tools/web.js';

export const MAX_IMAGES = 4; // per look
const MAX_BYTES = 4_000_000; // the models refuse bigger pictures
const MAX_SIDE = 1280; // Discord pictures are asked for at this size at most: plenty to see, quick to send
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i;

/** The real type of a picture from its first bytes (servers often lie about it), or null. */
function sniff(b) {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** @returns {mediaType, data} with data in base64. Throws with a message fit to tell the user. */
export async function fetchImage(url) {
  const u = assertPublicUrl(url);
  const r = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'image/png,image/jpeg,image/webp,image/gif,*/*;q=0.5' }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`the picture's address answered ${r.status}`);
  assertPublicUrl(r.url);
  const chunks = [];
  let size = 0;
  for await (const chunk of r.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error('the picture is too big to look at (over 4 MB)');
  }
  const buffer = Buffer.concat(chunks);
  const mediaType = sniff(buffer);
  if (!mediaType) throw new Error('that is not a picture I can look at (only PNG, JPEG, GIF and WebP)');
  return { mediaType, data: buffer.toString('base64') };
}

/** Discord's image proxy can hand out a smaller copy: ask for one when the picture is large. */
function sized(item) {
  const { proxyURL, url, width, height } = item;
  const longest = Math.max(width || 0, height || 0);
  if (!proxyURL || longest <= MAX_SIDE) return { url: url || proxyURL };
  const k = MAX_SIDE / longest;
  const small = new URL(proxyURL);
  small.searchParams.set('width', String(Math.round(width * k)));
  small.searchParams.set('height', String(Math.round(height * k)));
  return { url: small.toString(), fallback: url };
}

/** The pictures of a Discord message: image attachments, link previews and stickers. */
export function messageImages(msg) {
  const out = [];
  for (const a of msg.attachments?.values() || []) {
    if (a.contentType?.startsWith('image/') || IMAGE_NAME.test(a.name || '')) out.push({ ...sized(a), label: a.name || 'attachment' });
  }
  for (const e of msg.embeds || []) {
    const pic = e.image || e.thumbnail;
    if (pic?.url) out.push({ ...sized(pic), label: `preview of ${e.title || e.url || 'a link'}` });
  }
  for (const s of msg.stickers?.values() || []) {
    if (s.url && IMAGE_NAME.test(s.url)) out.push({ url: s.url, label: `sticker ${s.name}` });
  }
  return out;
}

/** How a message's files read in the transcript. Pictures carry the reference view_image takes. */
export function fileTags(msg) {
  const tags = [];
  let pictures = 0;
  for (const a of msg.attachments?.values() || []) {
    const picture = a.contentType?.startsWith('image/') || IMAGE_NAME.test(a.name || '');
    if (picture) pictures++;
    tags.push(picture ? `[image: ${a.name}]` : `[file: ${a.name}]`);
  }
  if (msg.stickers?.size) {
    pictures += msg.stickers.size;
    tags.push(...[...msg.stickers.values()].map((s) => `[sticker: ${s.name}]`));
  }
  const previews = (msg.embeds || []).filter((e) => e.image?.url || e.thumbnail?.url).length;
  if (previews) {
    pictures += previews;
    tags.push(`[${previews} link preview picture${previews > 1 ? 's' : ''}]`);
  }
  if (pictures) tags.push(`(to see: view_image "msg:${msg.channelId}/${msg.id}")`);
  const others = [...(msg.attachments?.values() || [])].length - [...(msg.attachments?.values() || [])].filter((a) => a.contentType?.startsWith('image/') || IMAGE_NAME.test(a.name || '')).length;
  if (others) tags.push(`(to read or convert the file: read_file / convert_file "msg:${msg.channelId}/${msg.id}")`);
  return tags.length ? ` ${tags.join(' ')}` : '';
}

/**
 * Fetches pictures ready for the model.
 * @param items [{url, fallback?, label}]
 * @returns {images: [{mediaType, data}], seen: [label], failed: ["label: why"]}
 */
export async function loadImages(items) {
  const images = [];
  const seen = [];
  const failed = [];
  for (const item of items.slice(0, MAX_IMAGES)) {
    try {
      // a file already on this PC (a kept or working file), or one to fetch
      if (item.path) images.push(await asPicture(item.path));
      else images.push(await fetchImage(item.url).catch((e) => (item.fallback ? fetchImage(item.fallback) : Promise.reject(e))));
      seen.push(item.label);
    } catch (e) {
      failed.push(`${item.label}: ${e.message}`);
    }
  }
  return { images, seen, failed };
}
