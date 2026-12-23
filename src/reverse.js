// Reverse image search: what a picture shows and where it is from, starting from the picture itself.
//
//   Bing visual search   any picture: its best guess at what it shows, in words. No key.
//   trace.moe            anime screenshots: the show, the episode and the minute. Public API, no key.
//
// Google Lens, TinEye and Yandex find more exact copies but do not want programs there, so for those
// there are only links a person can open.

import { logger } from './util.js';

const log = logger('reverse');
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9,pt-BR;q=0.8',
};

/** Bing sends a picture it can name on to a normal search for that name: the address holds the guess. */
export function guessFrom(address) {
  const at = new URL(address);
  return at.pathname === '/search' ? at.searchParams.get('q')?.trim() || null : null;
}

/**
 * What Bing takes the picture for, in a few words, or null when it does not know.
 * @param image {mediaType, data} as loadImages gives it
 */
export async function nameOfPicture(image) {
  const body = new FormData();
  body.append('imageBin', image.data);
  const r = await fetch('https://www.bing.com/images/search?view=detailv2&iss=sbiupload&FORM=SBIVSP&sbisrc=ImgPicker&q=', { method: 'POST', body, headers: HEADERS, signal: AbortSignal.timeout(20000) });
  r.body?.cancel().catch(() => {});
  if (!r.ok) throw new Error(`Bing answered ${r.status}`);
  const guess = guessFrom(r.url);
  log.info(`bing: ${guess ? `"${guess}"` : 'does not know it'}`);
  return guess;
}

/** The anime scene a screenshot is from, or null when nothing is close enough. */
export async function animeScene(image) {
  const r = await fetch('https://api.trace.moe/search?anilistInfo&cutBorders', {
    method: 'POST', body: Buffer.from(image.data, 'base64'), headers: { 'Content-Type': image.mediaType }, signal: AbortSignal.timeout(25000),
  });
  if (r.status === 402 || r.status === 429) throw new Error('the free searches for now are used up');
  if (!r.ok) throw new Error(`trace.moe answered ${r.status}`);
  const best = (await r.json()).result?.[0];
  if (!best || best.similarity < 0.88) return null; // below this it is nearly always another show
  const t = best.anilist?.title || {};
  const at = Math.floor(best.from);
  return {
    title: [...new Set([t.english, t.romaji].filter(Boolean))].join(' / ') || best.filename,
    episode: best.episode ?? null,
    at: `${Math.floor(at / 60)}:${String(at % 60).padStart(2, '0')}`,
    sure: Math.round(best.similarity * 100),
  };
}

/** Where a person can carry on searching by hand, for a picture that has an address of its own. */
export function byHand(url) {
  if (!/^https:\/\//.test(url || '')) return [];
  const u = encodeURIComponent(url);
  return [`Google Lens: https://lens.google.com/uploadbyurl?url=${u}`, `TinEye: https://tineye.com/search?url=${u}`, `Yandex: https://yandex.com/images/search?rpt=imageview&url=${u}`];
}
