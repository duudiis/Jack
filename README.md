<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-on-dark.svg">
    <img src="docs/images/logo-on-light.svg" alt="Jack" width="220">
  </picture>
</p>

<p align="center">
  A friend who lives in your Discord voice calls.<br>
  <em>He listens, remembers, and talks like one of the group.</em>
</p>

<p align="center">
  <a href="#whats-in-it">What's in it</a>
  &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a>
  &nbsp;·&nbsp;
  <a href="#running-your-own">Running your own</a>
  &nbsp;·&nbsp;
  <a href="docs/reference.md">Reference</a>
</p>

<p align="center">
  <img src="docs/images/call.png" alt="A voice call with six tiles, Jack speaking, and next to it three short exchanges: playing a song, recalling a plan from an earlier call, and checking which game everyone owns">
</p>

Jack is a Discord bot that sits in a voice call and takes part in it. There is
no wake word and no command prefix: he hears everyone, knows who said what, and
answers out loud when he is spoken to or has something worth adding. He speaks
Brazilian Portuguese and English, mixed the way a group of friends mixes them.

He runs on one PC. Speech recognition, his voice and his memory are local; the
thinking is done by Claude or by an OpenAI model, whichever you set.

## What's in it

**Listening.** Whisper runs on the GPU and transcribes each person separately,
so every line has a name on it. Long sentences reach him in pieces while they are
still being said, split where somebody else cuts in, so he reads the call in the
order it happened. Noises that come out as words are filtered or marked. A hint built from the people in the call and
the group's own slang keeps names from being misheard, and the usual ways his
own name gets mangled ("check", "Jackie") still count as calling him.

**Knowing when to talk.** A small, fast model decides on every line whether it
is his turn. Being talked *about* is not being talked *to*. A laugh or an
"aham" over him makes him pause and carry on; real words make him stop and
yield. The moment he is triggered he plays a short sound, or a "hm?" in his own
voice, so you know you were heard before the answer is ready.

**Memory.** Every line of every call is kept in a SQLite file. After a call it
is turned into summaries, facts, pages about people and running topics, the
group's slang, and promises people made. He searches all of it while talking,
so "what did we decide about the trip?" has an answer weeks later. For "who
swears the most, per hundred lines?" he writes a small script and counts, in a
sandbox with no files or network. Anything can be corrected or forgotten by
asking.

**A voice of his own.** XTTS-v2 on the GPU by default, with Kokoro, Qwen3-TTS,
ElevenLabs and OpenAI as other engines behind the same interface. He can read a
conversation back with a different voice per speaker, and change his own voice,
speed and volume when asked.

**Hands.** Around a hundred tools, most of them kept out of sight until he
looks one up:

- **Discord:** read and send messages and DMs, reply, react, make polls and
  threads, move people between channels, hand out roles. Mute, deafen, timeout,
  kick and ban only go through when the person asking holds that power on the
  server themself.
- **The web:** search, read pages, and a browser of his own for sites that need
  clicking through.
- **Where is this picture from?** Reverse image search, down to the episode and minute of an anime.
- **Files:** edit pictures, write and restyle Word, Excel, PowerPoint and PDF
  files, convert between formats, and generate images.
- **Music:** plays through a separate music bot, looking in a catalogue and on
  YouTube, and only puts a song on when it clearly is the one that was asked for.
- **"Quem disse isso?":** a quiz he hosts with things you really said in past calls.
- **Trigger words:** "every time I say *de volta pro futuro*, play the theme".
  A phrase, said by you, by someone else or by anyone, sets off a sound, a
  fixed line, any tool, or an instruction for him, with a tolerance for what
  speech recognition gets wrong.
- **Everything else:** timers and reminders tied to events ("when I start
  playing"), a soundboard, Steam libraries, profiles and
  reviews ("what can we all play tonight?", "is it any good?"), running the server
  (roles, channels, events),
  dice, and looking at a screen someone is sharing on [Kith](https://github.com/duudiis/Kith).

**Long jobs.** He says what he is about to do before a slow tool starts, gives
progress while it runs, and can be steered in the middle. A task that outlives
one turn is carried into the next instead of being dropped.

<p align="center">
  <img src="docs/images/slides.png" alt="Four slides of a trip plan in a warm, light theme: a cover, three big numbers, three cards saying who does what, and a quote">
</p>
<p align="center"><sub>A deck he made: one theme, a layout per idea, fonts from Google Fonts</sub></p>

## How it works

```mermaid
flowchart LR
  discord([Discord voice and chat])
  llm([Claude or OpenAI])
  out([Music bot · Steam · Kith · the web])

  subgraph pc [One PC]
    bot[Jack · Node]
    speech[Speech service · Python]
    memory[(Memory · SQLite)]
    worker[File worker · Python]
    browser[His own browser]
  end

  discord <== audio and messages ==> bot
  bot <-- hearing, voice, embeddings --> speech
  bot <--> memory
  bot --> worker
  bot --> browser
  bot <-- thinking and tool calls --> llm
  bot <--> out
```

Audio from each person goes to the speech service and comes back as text with
a name on it. A fast model decides whether Jack should answer; if so, the main
model gets the conversation, what he can see at a glance (who is in the call,
what is playing, what people are doing) and his tools. What it says is spoken
sentence by sentence as it arrives, so he starts talking before he has finished
thinking.

The conversation is kept in a format of Jack's own, and each model adapter
translates it. Nothing in his behaviour depends on one provider, and the model
for each role is a line in the config.

| Path | What's there |
| --- | --- |
| [`src/brain/`](src/brain) | The session: turn-taking, the tool loop, speaking, prompts, the heard-you sounds |
| [`src/llm/`](src/llm) | Model adapters (Claude, OpenAI) behind one neutral conversation format |
| [`src/memory/`](src/memory) | The archive, search, and the job that turns finished calls into memory |
| [`src/scripts/`](src/scripts) | The sandbox for the little scripts he writes to count things in his memory |
| [`src/tools/`](src/tools) | Everything he can do, one file per area, and the registry that hides and finds tools |
| [`src/discord/`](src/discord) | The bot: voice receive and playback, messages, presence |
| [`speech/`](speech) | The speech service: Whisper, voice activity, the voice engines, embeddings |
| [`worker/`](worker) | The file worker: pictures, documents, slides, conversions |
| [`test/`](test) | Fast checks with no network, plus live checks that cost a few cents |

If you want to read further:

- [`docs/reference.md`](docs/reference.md) is the long version: every setting, what each feature does and how to change it.
- [`docs/nifty-assistant-api.md`](docs/nifty-assistant-api.md) is the small API a music bot's dashboard needs for Jack to control it.
- [`docs/kith-assistant-api.md`](docs/kith-assistant-api.md) is the same idea for Kith: who is around, and a frame of a shared screen.

## Running your own

This repository is the bot that runs on my PC, not a packaged product. There is
no installer, and the Python side is set up by hand. What it needs:

- Windows, and an NVIDIA card with about 6 GB of video memory free
- [Node](https://nodejs.org) 22.13 or newer
- Python 3.11 with a CUDA build of PyTorch, and ffmpeg on the path
- Chrome or Edge, for his browser and for printing documents
- a Discord application with a bot, and an Anthropic API key (an OpenAI key too
  for the turn-taking model and for images)

```bash
git clone https://github.com/duudiis/Jack.git
cd Jack
npm ci
cp .env.example .env
```

Fill in `.env`. In the [Discord developer portal](https://discord.com/developers/applications),
switch on the three privileged intents for the bot (Message Content, Presence,
Server Members). Then create `config.json` with whatever differs from the
defaults in [`src/config.js`](src/config.js), at least who he should follow into
calls:

```json
{
  "autojoin": "your Discord user id, or a voice channel id"
}
```

The Python environment lives in `.venv` next to the code. The speech service
needs `openai-whisper`, `silero-vad`, `onnxruntime` and a voice engine (`TTS`
for XTTS-v2, or the lighter Kokoro); the file worker needs `Pillow`,
`pypdfium2`, `python-docx`, `openpyxl` and `python-pptx`. Models are downloaded
on first start into `models/`.

```bash
npm test                      # 48 checks, no network or models
node test/discord_check.js    # token, intents and permissions, without joining a call
start.bat                     # start him; closing the window makes him leave and save
```

`.env`, `config.json`, `data/` (his memory, logs and people's files) and
`models/` never leave the PC: they are in `.gitignore`.

## Thanks

Jack stands on [discord.js](https://discord.js.org), [Whisper](https://github.com/openai/whisper),
[Silero VAD](https://github.com/snakers4/silero-vad), [XTTS-v2](https://github.com/coqui-ai/TTS),
[Kokoro](https://github.com/hexgrad/kokoro), [Puppeteer](https://pptr.dev),
[python-pptx](https://python-pptx.readthedocs.io) and [MyInstants](https://www.myinstants.com).

The picture of the call at the top is an illustration with made-up people. The
slides are a real deck, made by his own file worker.
