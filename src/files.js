// Working files: fetching what people send (attachments, links), keeping results for a while so
// one tool's output can be the next one's input, and running the two things that do the real
// work: the Python file worker (worker/files.py: pictures, documents, conversions) and ffmpeg
// (audio and video).

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cfg, DATA, ROOT } from './config.js';
import { assertPublicUrl } from './tools/web.js';
import { logger } from './util.js';

const log = logger('files');
export const DIR = path.join(DATA, 'files');
const MAX_DOWNLOAD = 60 * 1024 * 1024;
const KEEP_MS = 24 * 3600000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

export const AUDIO = new Set(['mp3', 'wav', 'ogg', 'opus', 'm4a', 'flac', 'aac', 'wma', 'aiff', 'ac3', 'mp2', 'weba', 'mka', 'amr']);
export const VIDEO = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'flv', 'wmv', 'mpeg', 'mpg', '3gp', 'ts']);
export const IMAGES = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'ico', 'avif', 'tga', 'jp2', 'qoi', 'icns', 'apng', 'ppm', 'pcx', 'dds']);
// pictures Pillow cannot open, which ffmpeg can turn into a PNG first
export const FOREIGN_IMAGES = new Set(['heic', 'heif', 'jxl', 'psd', 'exr', 'hdr']);
// what can be laid out as pages and printed to PDF
export const PRINTABLE = new Set(['docx', 'xlsx', 'xlsm', 'pptx', 'md', 'txt', 'csv', 'tsv', 'html', 'htm', 'odt', 'json', 'log', 'rtf', 'xml', 'yaml', 'yml', 'py', 'js', 'ts', 'css', 'sql']);

export const extOf = (name) => path.extname(String(name || '')).toLowerCase().replace('.', '');
const safeName = (name) => String(name || 'file').replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '_').slice(-80) || 'file';

/** Old working files are removed; called at start and now and then. */
export function sweep() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    for (const f of fs.readdirSync(DIR)) {
      const p = path.join(DIR, f);
      if (Date.now() - fs.statSync(p).mtimeMs > KEEP_MS) fs.rmSync(p, { force: true });
    }
  } catch (e) {
    log.debug(`sweep: ${e.message}`);
  }
}

/** A fresh path in the working folder, without extension: results are written next to it. */
export function scratch(label = 'f') {
  fs.mkdirSync(DIR, { recursive: true });
  return path.join(DIR, `${label}-${crypto.randomBytes(4).toString('hex')}`);
}

/** How a kept file is referred to by the tools: "file:<name>". */
export const handleOf = (p) => `file:${path.basename(p)}`;

/** A kept file from its handle, or null. The name cannot point outside the working folder. */
export function fromHandle(ref) {
  const m = String(ref || '').trim().match(/^file:([\w.\- ]+)$/i);
  if (!m) return null;
  const p = path.join(DIR, path.basename(m[1]));
  if (!fs.existsSync(p)) throw new Error(`"${ref}" is no longer kept (working files are removed after a day): fetch or make it again`);
  return { path: p, name: path.basename(p), ext: extOf(p), size: fs.statSync(p).size };
}

/** Downloads a link into the working folder. @returns {path, name, ext, size} */
export async function download(url, name = null) {
  const u = assertPublicUrl(url);
  const r = await fetch(u, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`the file's address answered ${r.status}`);
  assertPublicUrl(r.url);
  const declared = Number(r.headers.get('content-length') || 0);
  if (declared > MAX_DOWNLOAD) throw new Error(`that file is too big (${Math.round(declared / 1e6)} MB; the limit is ${MAX_DOWNLOAD / 1048576} MB)`);
  let ext = extOf(name) || extOf(new URL(r.url).pathname);
  if (!ext) ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf', 'audio/mpeg': 'mp3', 'video/mp4': 'mp4', 'text/plain': 'txt' }[(r.headers.get('content-type') || '').split(';')[0].trim()] || 'bin';
  const base = safeName(name || path.basename(new URL(r.url).pathname) || 'file').replace(/\.[^.]*$/, '');
  const dest = `${scratch(base.slice(0, 40) || 'file')}.${ext}`;
  const out = fs.createWriteStream(dest);
  let size = 0;
  try {
    for await (const chunk of r.body) {
      size += chunk.length;
      if (size > MAX_DOWNLOAD) throw new Error(`that file is too big (over ${MAX_DOWNLOAD / 1048576} MB)`);
      if (!out.write(chunk)) await new Promise((res) => out.once('drain', res));
    }
  } catch (e) {
    out.destroy();
    fs.rmSync(dest, { force: true });
    throw e;
  }
  await new Promise((res) => out.end(res));
  return { path: dest, name: `${base}.${ext}`, ext, size };
}

function pythonPath() {
  const p = cfg.speech.python;
  return /[\\/]/.test(p) ? path.resolve(ROOT, p) : p;
}

/** Runs one request through the Python file worker. Throws with the worker's own message on failure. */
export function worker(request, timeoutMs = 120000) {
  const reqFile = `${scratch('req')}.json`;
  fs.writeFileSync(reqFile, JSON.stringify({ models: path.join(ROOT, 'models'), ...request }));
  return new Promise((resolve, reject) => {
    // -I: the worker reads files people sent, so it runs isolated from the environment and the working folder
    execFile(pythonPath(), ['-I', path.join(ROOT, 'worker', 'files.py'), reqFile], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      fs.rmSync(reqFile, { force: true });
      const last = String(stdout || '').trim().split('\n').pop();
      let res = null;
      try {
        res = JSON.parse(last);
      } catch {
        /* handled below */
      }
      if (!res) return reject(new Error(err?.killed ? 'that took too long and was stopped' : `the file worker failed: ${String(stderr || err?.message || 'no answer').trim().split('\n').pop().slice(0, 200)}`));
      if (!res.ok) return reject(new Error(res.error));
      resolve(res);
    });
  });
}

const AUDIO_CODEC = {
  mp3: ['-codec:a', 'libmp3lame', '-q:a', '2'], ogg: ['-codec:a', 'libvorbis', '-q:a', '5'], opus: ['-codec:a', 'libopus', '-b:a', '128k'], weba: ['-codec:a', 'libopus', '-b:a', '128k'],
  m4a: ['-codec:a', 'aac', '-b:a', '192k'], aac: ['-codec:a', 'aac', '-b:a', '192k'], flac: ['-codec:a', 'flac'], wav: ['-codec:a', 'pcm_s16le'], aiff: ['-codec:a', 'pcm_s16be'],
  wma: ['-codec:a', 'wmav2', '-b:a', '192k'], ac3: ['-codec:a', 'ac3', '-b:a', '192k'], mp2: ['-codec:a', 'mp2', '-b:a', '192k'], amr: ['-ar', '8000', '-ac', '1'],
};
const H264 = ['-codec:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-codec:a', 'aac', '-b:a', '160k'];
const VIDEO_CODEC = {
  mp4: [...H264, '-movflags', '+faststart'], mov: H264, m4v: H264, mkv: H264, flv: H264, ts: H264, '3gp': H264,
  webm: ['-codec:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0', '-codec:a', 'libopus'], avi: ['-codec:v', 'mpeg4', '-q:v', '5', '-codec:a', 'libmp3lame', '-q:a', '3'],
  wmv: ['-codec:v', 'wmv2', '-b:v', '2500k', '-codec:a', 'wmav2'], mpeg: ['-codec:v', 'mpeg2video', '-q:v', '5', '-codec:a', 'mp2'], mpg: ['-codec:v', 'mpeg2video', '-q:v', '5', '-codec:a', 'mp2'],
};

function runFfmpeg(args, out) {
  return new Promise((resolve, reject) => {
    execFile(cfg.files?.ffmpeg || 'ffmpeg', args, { timeout: 300000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) {
        fs.rmSync(out, { force: true });
        return reject(new Error(err.code === 'ENOENT' ? 'ffmpeg is not installed on this PC, so audio and video cannot be converted' : `ffmpeg could not convert that: ${String(stderr || err.message).trim().split('\n').pop().slice(0, 200)}`));
      }
      resolve(out);
    });
  });
}

/**
 * Converts audio or video with ffmpeg.
 * @param o {start, seconds, volume, speed, width, fps}: where to begin, how much to keep, louder or quieter (1 = same), faster or slower (1 = same), picture width, frames a second (gif)
 * @returns the path written
 */
export function ffmpeg(src, to, o = {}) {
  const out = `${scratch('conv')}.${to}`;
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (o.start) args.push('-ss', String(Math.max(0, Number(o.start))));
  args.push('-i', src);
  const speed = o.speed ? Math.max(0.5, Math.min(4, Number(o.speed))) : null;
  const af = [...(o.volume ? [`volume=${Math.max(0, Math.min(8, Number(o.volume)))}`] : []), ...(speed ? [`atempo=${speed}`] : [])];
  const vf = [...(speed ? [`setpts=${(1 / speed).toFixed(4)}*PTS`] : [])];
  if (AUDIO.has(to)) {
    if (o.seconds) args.push('-t', String(o.seconds));
    args.push('-vn', ...(AUDIO_CODEC[to] || [])); // sound only
    if (af.length) args.push('-af', af.join(','));
  } else if (to === 'gif') {
    // a short, small clip with its own palette, so it does not look washed out
    args.push('-t', String(Math.min(Number(o.seconds) || 12, 30)));
    args.push('-vf', [...vf, `fps=${Math.max(2, Math.min(30, Number(o.fps) || 12))}`, `scale=${Math.max(64, Math.min(1000, Number(o.width) || 480))}:-1:flags=lanczos`, 'split[a][b];[a]palettegen[p];[b][p]paletteuse'].join(','), '-loop', '0');
  } else {
    if (o.seconds) args.push('-t', String(o.seconds));
    vf.push(o.width ? `scale=${Math.max(64, Math.min(3840, Number(o.width)))}:-2` : 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
    args.push(...(VIDEO_CODEC[to] || []), '-vf', vf.join(','));
    if (af.length) args.push('-af', af.join(','));
  }
  args.push(out);
  return runFfmpeg(args, out);
}

/** A picture in a format Pillow does not read (HEIC from a phone, PSD...) as a PNG, by way of ffmpeg. */
export function ffmpegStill(src) {
  const out = `${scratch('still')}.png`;
  return runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-frames:v', '1', out], out);
}

/** A picture file as the model takes it: {mediaType, data}, made smaller first if it is large. */
export async function asPicture(p) {
  let file = p;
  if (fs.statSync(p).size > 3_500_000 || !['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(extOf(p))) {
    file = (await worker({ op: 'image_edit', src: p, out: scratch('view'), ops: [{ op: 'resize', scale: 1 }], format: 'jpg' })).path;
  }
  const ext = extOf(file);
  return { mediaType: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg', data: fs.readFileSync(file).toString('base64') };
}

// ------------------------------------------------------------------ fonts

/** Fonts fetched from Google Fonts by name, kept here (a few hundred KB each) and embedded in the PDFs that use them. */
export const FONTS = path.join(DATA, 'fonts');
// what every Windows PC with Office has: these are used by name and never fetched
const SYSTEM_FONTS = new Set(
  'arial|arial black|arial narrow|bahnschrift|book antiqua|bookman old style|calibri|calibri light|cambria|candara|century|century gothic|comic sans ms|consolas|constantia|corbel|courier new|franklin gothic medium|gabriola|garamond|georgia|gill sans mt|impact|ink free|lucida console|lucida sans unicode|microsoft sans serif|palatino linotype|rockwell|segoe print|segoe script|segoe ui|segoe ui black|segoe ui light|segoe ui semibold|segoe ui semilight|sitka text|sylfaen|tahoma|times new roman|trebuchet ms|tw cen mt|verdana'.split('|'),
);

/**
 * Makes the fonts a document names available for printing it: Windows' own are there already, any
 * other name is looked up on Google Fonts (regular, bold and their italics) and kept.
 * @returns {{web: string[], unknown: string[]}} the fonts fetched or already kept, and the ones nobody has
 */
export async function ensureFonts(names) {
  const web = [];
  const unknown = [];
  for (const raw of new Set((names || []).map((n) => String(n || '').trim()).filter(Boolean))) {
    if (SYSTEM_FONTS.has(raw.toLowerCase())) continue;
    const dir = path.join(FONTS, raw.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    if (fs.existsSync(path.join(dir, 'family.txt'))) {
      web.push(raw);
      continue;
    }
    try {
      const family = raw.replace(/\b\p{L}/gu, (c) => c.toUpperCase()); // Google's names are capitalised: "playfair display" -> "Playfair Display"
      // an old browser's name makes the service answer with plain font files, one per style
      const r = await fetch(`https://fonts.googleapis.com/css?family=${encodeURIComponent(family)}:400,700,400italic,700italic`, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 6.1; rv:5.0) Gecko/20100101 Firefox/5.0' }, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error(`not a Google font (${r.status})`);
      const faces = [...(await r.text()).matchAll(/font-style:\s*(\w+);[^}]*?font-weight:\s*(\d+);[^}]*?src:[^;]*?url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)\s*format\('(woff2?|truetype)'\)/g)];
      if (!faces.length) throw new Error('no font files offered');
      fs.mkdirSync(dir, { recursive: true });
      for (const [, style, weight, url, format] of faces) {
        const file = await fetch(url, { signal: AbortSignal.timeout(20000) });
        const bytes = Buffer.from(await file.arrayBuffer());
        if (!file.ok || bytes.length > 3_000_000) continue;
        fs.writeFileSync(path.join(dir, `${style}-${weight}.${format === 'truetype' ? 'ttf' : format}`), bytes);
      }
      fs.writeFileSync(path.join(dir, 'family.txt'), family);
      web.push(raw);
      // a bounded shelf: the fonts used longest ago make room
      const kept = fs.readdirSync(FONTS).map((d) => ({ d, at: fs.statSync(path.join(FONTS, d)).mtimeMs })).sort((x, y) => y.at - x.at);
      for (const old of kept.slice(40)) fs.rmSync(path.join(FONTS, old.d), { recursive: true, force: true });
    } catch (e) {
      log.debug(`font "${raw}": ${e.message}`);
      unknown.push(raw);
    }
  }
  return { web, unknown };
}
