// Configuration: defaults here, your overrides in config.json, secrets in .env.
// Things you change by talking to the bot (voice, speed, volume, chattiness) live in the database.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = path.join(ROOT, 'data');
export const CONFIG_FILE = path.join(ROOT, 'config.json');

export const defaults = {
  name: 'Jack',
  // other spellings speech recognition may produce for the name
  aliases: ['jack', 'jaque', 'jéqui', 'jacky'],
  // Other names he answers to, as real as his own: saying one calls him.
  nicknames: ['Beaver'],
  // How speech recognition tends to write his name when it gets it wrong. "sure" are words nobody
  // says otherwise, so they count as his name anywhere. "maybe" are real words ("check"), which
  // count only where a name is called: opening a line or a clause, or after "ô", "ei", "valeu"...,
  // and followed by a pause.
  heardAs: {
    sure: ['jake', 'jakey', 'jackie', 'jeque', 'jacques', 'jeck', 'djack', 'djeck', 'jacke', 'jáck', 'beaver', 'bieber', 'biver', 'bíver'],
    maybe: ['check', 'cheque', 'chec', 'xeque', 'jac', 'jak', 'jec', 'zack', 'shack', 'jacks'],
  },
  // A user id (join whatever voice channel that person is in, and follow them) or a voice channel id.
  autojoin: '', // a voice channel id to sit in, or a user id to follow into calls (set yours in config.json)
  ownerId: '', // empty: the autojoin user if it is a user, otherwise the Discord application owner
  languages: ['pt', 'en'],

  speech: {
    port: 8177,
    // The isolated Python environment (it reuses the system torch and adds what XTTS needs).
    // Use plain "python" if you go back to Kokoro and remove .venv.
    python: '.venv/Scripts/python.exe',
    // Voice engines that need a different environment than the one above.
    envs: { qwen3_tts: '.venv-qwen/Scripts/python.exe' },
    stt: { engine: 'openai_whisper', model: 'turbo', device: 'cuda', beam: 3, both: true },
    // "xtts": natural voices on the GPU (non-commercial licence, accepted below).
    // "kokoro_onnx": lighter, runs on the CPU; then use a voice id such as pm_alex.
    tts: { engine: 'xtts', license_accepted: true },
    embed: { engine: 'e5_onnx' },
    minBufferMs: 180, // audio held back before playback starts, so speech does not stutter
  },
  voice: { id: 'luis-moray', speed: 1.0, volume: 0.9 },

  llm: {
    // Each role picks its own provider and model: "anthropic", "openai" or "mock".
    roles: {
      // The "should I speak?" check. gpt-5.6-luna got every test case right, voice chess included,
      // where Haiku missed some. If OpenAI is unreachable, the fallback takes over.
      gate: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'none', maxTokens: 60, fallback: { provider: 'anthropic', model: 'claude-haiku-5-5', thinking: 'off', effort: 'low', maxTokens: 60 } },
      // Opus 5.6 at low effort: the same price as Opus 5.5, about twice Sonnet's. It always thinks; effort is the dial.
      // Cheaper: { model: 'claude-sonnet-5-6' }, or { model: 'claude-sonnet-5-5', thinking: 'off' } (the one Sonnet that can switch thinking off).
      // Quicker to the first word: { model: 'claude-opus-5-5', speed: 'fast' }, at twice the price (Opus 5.6 has no fast mode).
      brain: { provider: 'anthropic', model: 'claude-opus-5-6', effort: 'low', maxTokens: 4000 },
      scribe: { provider: 'anthropic', model: 'claude-haiku-5-5', maxTokens: 2500 },
      consolidator: { provider: 'anthropic', model: 'claude-opus-5-6', effort: 'medium', maxTokens: 12000 },
      recall: { provider: 'anthropic', model: 'claude-haiku-5-5', maxTokens: 3000 },
    },
    openai: { baseUrl: 'https://api.openai.com/v1' },
    refusalFallback: true, // Claude: let Anthropic retry a declined request on another model
    cacheWarmMinutes: 4, // Claude: keep the prompt cache alive while the call is quiet (0 = off)
  },

  behavior: {
    chattiness: 0.5, // 0 = only when addressed, 1 = jumps in a lot
    pauseMs: 260, // a pause this long starts recognition; if the sentence sounds finished, the bot acts on it
    silenceMs: 900, // silence this long ends an utterance even if it sounded unfinished
    maxUtteranceMs: 25000,
    minVoicedMs: 250, // shorter than this is a cough, not speech
    bargeInMs: 700, // someone talking over the bot for this long makes it pause and listen
    bargeInStopMs: 1700, // ...and for this long makes it give up the floor. A laugh or a quick "aham" lets it carry on.
    continueVoicedMs: 500, // the person being answered keeps talking this much...
    continueWindowMs: 1500, // ...this soon after pausing: they were not done, so the answer is dropped
    heldWaitMs: 4000, // an answer held back for someone who kept talking is given after this long if nothing more is heard
    cooldownMs: 90000, // after speaking unprompted, the bar is higher for this long
    resumeWindowMs: 30000, // cut off mid-answer, he may pick it up again within this long; after that the thought is dropped
    followUpMs: 20000, // the person the bot just answered, speaking this soon after, is probably replying to it
    replyMs: 30000, // anyone speaking this soon after the bot, with nobody else in between, is probably replying to it
    secondPersonMs: 75000, // "você" this soon after the bot spoke, from someone in the conversation, means the bot
    partnerMs: 150000, // how long someone the bot answered counts as being in conversation with it
    maxToolSteps: 40, // tool steps in one go; a task that needs more is carried on by itself...
    maxContinuations: 4, // ...this many times, before he has to be told to go on
    stillWorkingMax: 5, // during one long task he says at most this many times that he is still at it
    voiceTurnPauseMs: [350, 900], // reading in several voices (speak_as): the silence between one voice and the next, picked at random in this range
    stillWorkingMs: 7000, // a tool keeps him silent this long: he says he is still at it (twice at most)
    wornDays: 7, // a joke or reference he brought up again and again over this many days...
    wornMin: 6, // ...in at least this many of his own lines, and far more than the people did, is given a rest
    finishMs: 2500, // with this little left to say, the bot finishes its sentence instead of stopping for an interruption
    quietAfterShutUpMs: 300000,
    textAwareness: true, // see text-channel messages during a call
    replyToTextMentions: true,
    ignoreBots: true, // never transcribe other bots (music bots)
  },

  context: {
    // Once the call's running conversation is this big (tokens, not counting tools and briefing), it is
    // replaced by topic summaries plus the latest lines. Everything is resent on every turn, so a
    // smaller conversation is cheaper; the full transcript stays in memory and can be searched.
    maxTokens: 12000,
    keepLines: 50, carryTopics: 12, // the latest lines carried over word for word when that happens
    keepImages: 4, // pictures kept in front of the model; older ones he has to look at again
    gateWindowMs: 180000, // how far back the "should I speak?" check looks...
    gateLines: 45, // ...and at most this many lines
    recallItems: 5,
    segmentUtterances: 30, // close a topic segment about every N lines...
    segmentMinutes: 7, // ...or this many minutes
  },

  search: { backend: 'duckduckgo', searxngUrl: '' },

  // Nifty, the music bot: the address of its dashboard (https://...). The token goes in .env as NIFTY_ASSISTANT_TOKEN.
  nifty: { url: '' },

  // Pictures (OpenAI). "flare" is the quicker model of the pair; perHour caps how many can be made.
  images: { model: 'gpt-image-2.6-flare', quality: 'high', perHour: 60 },

  // Kith (the friends' voice rooms with cameras and screen sharing): its address. The token goes
  // in .env as KITH_ASSISTANT_TOKEN. Kith needs the API in docs/kith-assistant-api.md.
  kith: { url: '' },

  // Steam: the country whose store prices are shown.
  steam: { country: 'BR' },

  // Accounts people connect themselves (Google Home). After signing in they are sent to redirectUri,
  // which has to be listed in the Google OAuth client. Empty: this PC, at the port below (people on
  // other devices then send Jack the address they land on). With a public https address that leads
  // to this port, it finishes by itself for everyone: 'https://example.com/oauth/callback'.
  // tunnel: 'user@server' if this PC cannot be reached from outside but you have a server that can: Jack
  // calls it over ssh (with your key) while somebody is signing in. See docs/reference.md.
  integrations: { redirectUri: '', tunnel: '', tunnelBind: '127.0.0.1', host: '127.0.0.1', port: 8989 },

  // Files Jack keeps for people for good (a picture of how they look, a logo, a work file): room per person.
  // Tools he rarely needs are kept out of every request (they are most of what a request costs) and
  // brought into reach the moment he wants one, with his own find_tools tool (the same on every model). The groups are listed in his
  // prompt so he knows what exists. `lookup: false` puts every tool back in plain sight.
  tools: {
    lookup: true,
    hidden: {
      'Files (read what people send, edit documents and pictures, convert between types, find pictures on the web)': ['read_file', 'edit_document', 'edit_image', 'convert_file', 'search_images'],
      'Your web browser (pages that need clicking, typing or a look)': ['browser_open', 'browser_act', 'browser_view', 'browser_close'],
      'Steam (profiles, libraries, achievements, friends, searching the store, linking accounts)': ['steam_profile', 'steam_games', 'steam_user_content', 'steam_achievements', 'steam_friends', 'steam_store_search', 'link_steam', 'unlink_account'],
      'The Discord server (people, roles, moderation, channels, older messages, polls, threads)': ['list_members', 'member_info', 'list_channels', 'search_messages', 'send_dm', 'edit_message', 'delete_message', 'create_poll', 'create_thread', 'set_nickname', 'move_member', 'disconnect_member', 'voice_mute', 'moderate_member', 'manage_roles', 'read_audit_log'],
      'People\'s own accounts (connecting or disconnecting their Google Home, letting others use it)': ['connect_account', 'share_home'],
      'Reminders tied to an event, trigger words (something that happens every time a phrase is said), and promises on file': ['remind_when', 'trigger_words', 'list_commitments', 'close_commitment'],
      'Your memory (how something changed over time, past calls, forgetting)': ['timeline', 'list_sessions', 'forget'],
      'Your own settings (voices, listening, language, chattiness, speech engine, model, status, style rules)': ['list_voices', 'set_listening', 'set_language_lock', 'set_chattiness', 'get_speech_settings', 'switch_speech_engine', 'switch_model', 'status', 'list_style_rules', 'remove_style_rule'],
    },
  },
  // His soundboard: short effects from Discord's soundboard and MyInstants, played by himself.
  // Each is cut to maxSeconds and played at `volume` times his voice volume.
  sounds: { enabled: true, maxSeconds: 12, volume: 0.6, perMinute: 8 },
  // The "I heard you" sound played the instant he is triggered: "voice" (a random "hm?", "oi?",
  // "fala" recorded once in his current voice), an effect (deep, chime, bell, pop, blip, knock, drop) or
  // "off". He can change it with a tool; this is where it starts. minGapMs keeps two from stacking up.
  // passSound: when he then decides to say nothing, the effect's closing counterpart is played.
  // leadInMs: silence sent before a sound, so Discord has the stream open and the start is not cut.
  ack: { sound: 'voice', volume: 0.6, voiceVolume: 0.9, minGapMs: 3000, keepVoices: 6, passSound: true, leadInMs: 220 },
  files: { perUser: { count: 12, megabytes: 25, eachMegabytes: 8 } },

  // Jack's own web browser: the Chrome or Edge already installed, with its own profile in data/browser.
  // path: '' finds it by itself. headless false shows the window, to watch what he does.
  browser: { enabled: true, path: '', headless: true, width: 1280, height: 800, idleMinutes: 10, adblock: true },
};

function merge(base, over) {
  if (Array.isArray(over) || over === null || typeof over !== 'object') return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof base?.[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined && value !== '') process.env[m[1]] = value;
  }
}

function readOverrides() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`config.json is not valid JSON (${e.message}); using defaults`);
    return {};
  }
}

loadEnv();
fs.mkdirSync(DATA, { recursive: true });
export const cfg = merge(defaults, readOverrides());

/** Persist a change to config.json (only the changed keys are written) and apply it to the live config. */
export function saveConfig(patch) {
  const next = merge(readOverrides(), patch);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n');
  Object.assign(cfg, merge(cfg, patch));
  return cfg;
}

/** Matches the bot's name as a whole word. `extra` adds names it has been given at runtime (a nickname). */
export function nameRegex(extra = []) {
  const names = [cfg.name, ...(cfg.aliases || []), ...(cfg.nicknames || []), ...(cfg.heardAs?.sure || []), ...(extra || [])].filter(Boolean).map((n) => n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![\\p{L}\\p{N}])(${[...new Set(names)].join('|')})(?![\\p{L}\\p{N}])`, 'iu');
}
