// Image generation through the OpenAI Images API. Returns the picture as a buffer; posting it
// to Discord is the tool's job (src/tools/discord.js).

import { cfg } from './config.js';
import { parseJson } from './util.js';

const SIZES = { square: '1024x1024', wide: '1536x1024', tall: '1024x1536' };
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/**
 * @param references existing pictures to build the new one from: [{mediaType, data}] with data in base64
 * @returns {buffer, format, ms, model}
 * Throws with a message fit to tell the user (refused prompt, bad key, no quota).
 */
export async function generateImage(prompt, { shape = 'square', signal, references = [] } = {}) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('image generation needs OPENAI_API_KEY in .env');
  const c = cfg.images;
  const body = { model: c.model, prompt, n: 1, size: SIZES[shape] || SIZES.square, ...(c.quality ? { quality: c.quality } : {}), output_format: 'png' };
  const base = (cfg.llm.openai.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const t0 = Date.now();

  // With pictures to build on, the request goes to the editing endpoint as a form with the files in it.
  const request = () => {
    if (!references.length) return { url: `${base}/images/generations`, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) };
    const form = new FormData();
    for (const [k, v] of Object.entries(body)) form.append(k, String(v));
    references.forEach((ref, i) => form.append('image[]', new Blob([Buffer.from(ref.data, 'base64')], { type: ref.mediaType }), `picture${i + 1}.${EXT[ref.mediaType] || 'png'}`));
    return { url: `${base}/images/edits`, headers: { Authorization: `Bearer ${key}` }, body: form };
  };

  // Optional settings are dropped one at a time if this model does not take them.
  for (let attempt = 0; ; attempt++) {
    const { url, headers, body: payload } = request();
    const r = await fetch(url, { method: 'POST', headers, body: payload, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000) });
    const text = await r.text();
    const data = parseJson(text, {});
    if (r.ok) {
      const item = data.data?.[0];
      if (item?.b64_json) return { buffer: Buffer.from(item.b64_json, 'base64'), format: 'png', ms: Date.now() - t0, model: body.model };
      if (item?.url) {
        const img = await fetch(item.url, { signal: AbortSignal.timeout(60000) });
        return { buffer: Buffer.from(await img.arrayBuffer()), format: 'png', ms: Date.now() - t0, model: body.model };
      }
      throw new Error('the image service returned no picture');
    }
    const message = data.error?.message || text.slice(0, 200);
    const param = data.error?.param;
    if (r.status === 400 && attempt < 3 && param && param in body && !['model', 'prompt'].includes(param)) {
      delete body[param];
      continue;
    }
    if (r.status === 400 && /safety|policy|moderation|not allowed|rejected/i.test(`${data.error?.code} ${message}`)) throw new Error(`the image service refused that ${references.length ? 'picture or prompt' : 'prompt'} (${message})`);
    if (r.status === 401) throw new Error('OpenAI rejected the API key');
    if (r.status === 429) throw new Error(`OpenAI says the image quota or rate limit is used up (${message})`);
    throw new Error(`image generation failed (${r.status}): ${message}`);
  }
}
