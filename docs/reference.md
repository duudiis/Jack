# Reference

The long version of the [README](../README.md): how to start Jack, what you can say to him, every setting and what each feature does.

## Start and stop

- **Start:** double-click `start.bat`. Jack loads his speech models (a few seconds), then joins
  whatever voice channel you are in. If you are not in one, he joins when you are.
- **Stop:** close the window with the X. Jack leaves the call at once. A background process then
  finishes turning the call into memory (summaries, facts, pages); its progress is in `data/logs`.

## Before the first start

In the [Discord developer portal](https://discord.com/developers/applications), open the
application, go to **Bot > Privileged Gateway Intents** and switch on all three:

| Intent | What Jack loses without it |
|---|---|
| Message Content | Reading text messages |
| Presence | Knowing what people play or listen to; reminders tied to games and music |
| Server Members | Resolving people by name |

Jack still runs without them, as a voice-only bot. `node test/discord_check.js` shows what is enabled.

## What you can say

Just talk. Say "Jack" to be sure he answers; otherwise he joins in when he has something to add.

- "Jack, bota um timer de dez minutos" / "me lembra de beber água quando eu começar a jogar"
- "Jack, pesquisa quando sai o próximo patch" / "lê esse link aí"
- "Jack, manda isso no chat" / "o que falaram no #geral hoje?"
- "Jack, você lembra o que a gente decidiu da viagem?" / "lembra que o Pedro me deve vinte"
- "Jack, fala mais devagar" / "troca de voz" / "fala mais baixo" / "fica quieto" / "pode voltar"
- "Jack, esquece o que eu falei agora" / "isso tá errado, na verdade é..."
- "Jack, para de falar companheiro" / "aprende essa gíria" (kept for good, across restarts)
- "Jack, rola um d20" / "sorteia quem começa" / "muda teu apelido pra ..."
- "Jack, linka meu Steam: <link do perfil>" / "o que a gente pode jogar hoje?"
- "Jack, esse jogo é bom? O que a galera fala dele?" / "lê umas reviews engraçadas de ..."
- "Jack, o que tu acha do meu perfil da Steam?" / "quais jogos eu tenho e nunca joguei?"
- "Jack, bota o cargo Gamers acima do Novatos" / "marca jogatina sábado às 21h"
- "Jack, quando foi a última vez que a gente falou de ...?" / "acha aquela parte da call que ..."
- "Jack, toca Linkin Park" / "pula essa" / "abaixa o volume" (once Nifty is connected)
- "Jack, gera uma imagem de ..." (posted in the chat a few seconds later)

Nothing needs a confirmation. Only switching models or speech engines is owner-only.

- **Games and back-and-forth:** when a game by voice starts (chess, a quiz), Jack puts himself in
  "focus" with the people playing and treats every line of theirs as possibly his turn, so nobody
  has to say his name each move. It ends by itself after 20 minutes without activity.
- **Talking over him:** a laugh or an "aham" makes him pause for a moment and carry on. Real words,
  or anyone talking for more than about 1.7 seconds, make him stop and yield.
- **Several people at once:** what is said to him while he is busy is answered together, in one
  go, not one old request after another.

## Settings

Defaults are in `src/config.js`. Put only what you want to change in `config.json`, for example:

```json
{
  "name": "Jack",
  "behavior": { "chattiness": 0.7 },
  "voice": { "id": "marcos-rudaski" },
  "llm": { "roles": { "brain": { "provider": "openai", "model": "<model id>" } } }
}
```

- **Models:** each role (`gate`, `brain`, `scribe`, `consolidator`, `recall`) picks its own provider
  (`anthropic` or `openai`) and model. Keys go in `.env`.
- **Speech engines:** `speech.stt`, `speech.tts`, `speech.embed`. Engines live in `speech/engines.py`.
- **Voice engine:** XTTS-v2 by default (natural voices, on the GPU, non-commercial licence). It runs
  from the isolated environment in `.venv`, which reuses your system torch. To go back to the
  lighter Kokoro: `"speech": { "python": "python", "tts": { "engine": "kokoro_onnx" } }` and a
  voice id such as `pm_alex`.
- **OpenAI voices:** `"speech": { "tts": { "engine": "openai_tts" } }` uses OpenAI's hosted voices
  (ash, verse, coral and others) with the key in `.env`. Nothing runs on the GPU; it is billed
  per use. `speech.tts.instructions` is the text that steers accent and tone. Remove the line to
  go back to XTTS, or tell Jack to switch the voice engine (owner only).
- **One Jack in private messages and calls:** while he is in a call, a private message goes into
  the call's own conversation and is answered in writing from there, so he knows what is going on
  in the call when he writes, and knows in the call what was written to him (links and pictures
  included). Private messages from the last day are also in each new call's briefing.
- **Where is this picture from?** `reverse_image_search` looks up any picture he can see (in the chat,
  a profile picture, a link): a guess from Bing's visual search, pages about it, and look-alikes he
  compares with the original. Anime frames go to trace.moe, which gives the show, episode and minute.
  No key needed; the picture is sent to those services. For exact copies he can hand over Google
  Lens, TinEye and Yandex links to open yourself.
- **Files:** `search_images` finds pictures on the web; `edit_image` crops, draws, writes, highlights,
  blurs, removes backgrounds and makes memes, and works on animated GIFs frame by frame (plus speed,
  reverse, trim, drop frames, take a still); `read_file` reads PDF, Word, Excel, PowerPoint and text
  files people send; `edit_document` changes or creates Word, Excel, PowerPoint, PDF and text files:
  pictures, tables, text styling, document styles, margins, headers and footers, cell formatting,
  charts, slides (`steps: [{"op": "help"}]` lists every setting for a type); `convert_file` converts
  between picture formats (png, jpg, webp, gif, avif, ico, tiff... from those and svg, heic, psd),
  audio and video formats through ffmpeg (with start, length, speed, volume), and documents,
  including Word, Excel, PowerPoint, markdown and text to PDF. Results are posted in the chat and
  kept for a day in `data/files` (as `file:...`) so one tool's result can feed the next.
  `send_message` can attach files. The work runs in `worker/files.py` (Pillow, pdfium, python-docx,
  openpyxl, python-pptx), ffmpeg, and Chrome for printing documents to PDF: a document is laid out
  again as a page and printed, so styles, tables and pictures carry over but exact page breaks can
  differ from Word's, and Excel charts are not drawn. Old `.doc`/`.xls`/`.ppt` files cannot be opened.
- **Slides, fonts and pictures in documents:** a deck is built from a theme (`paper`, `midnight`,
  `ocean`, `forest`, `sunset`, `grape`, `mono`, `sand`; colours and fonts can be overridden) and
  slide layouts (cover, section, content, image, two_columns, cards, stats, quote, closing), plus
  free text, shapes and pictures. Fonts are Windows' own by name or any Google Fonts family, which
  is fetched once into `data/fonts` and carried inside the PDF made from the document. A picture
  going into a document is checked and saved again as a plain JPEG or PNG first; one that cannot be
  loaded is left out and named, so the rest is still made. `search_images` falls back to Wikimedia
  Commons and Openverse (public APIs, no key) when the general engines refuse a burst of searches.
- **Only the final file is posted:** `edit_document` takes `send_as` (a PDF of a document or a
  deck, or any type `convert_file` makes) and posts only that; the file tools take `post: false` to
  keep a result as a working file for the next step.
- **Files kept for people:** `user_files` keeps a file for a person for good (how they look, a logo,
  a work file) in `data/user-files`, usable anywhere as `saved:<person>/<name>`. Room per person is
  set by `files.perUser` in the config (default 12 files, 25 MB, 8 MB a file). What is kept for the
  people in a call is listed in Jack's briefing.
- **Remembering on his own:** besides what consolidation files after each call, links posted in
  the chat and pages he reads are kept with their title (the `links` table, fetched once in the
  background by `src/links.js`) and found by `search_memory`; he calls `remember` unasked for things
  worth keeping, `set_pronunciation` the moment someone corrects how he says a name, and
  `user_files` for a picture that shows what someone looks like.
- **Jokes rotate:** `src/memory/bits.js` counts, without a model, the names and references he
  brought up in his own lines over `behavior.wornDays` days far more than the people did (for a
  person, only while they were not in the call). Those are listed in his briefing as needing a rest,
  and during a call he gets a note when he brings the same thing up again and again.
- **While a tool runs:** slow tools and the music commands carry a "say" line spoken the instant the
  call goes out; when a tool keeps him silent for `behavior.stillWorkingMs` (7 s) he adds a short
  "still on it", twice at most.
- **Spoken to, or spoken about:** his name only counts as calling him when it is used that way
  ("Jack, ...", "ô Jack"); with an article ("o Jack ficou...", "do Jack") it is talk about him and
  goes through the turn check like any other line. A line right after he spoke is taken as meant for
  him only when it is a question, says "você"/"tu"/"you", or answers something he asked.
- **Soundboard:** `soundboard` plays a short sound effect in the call by name ("sad trombone",
  "airhorn"), from a link, or from an audio file in the chat. Every sound comes out of
  his own voice connection (Discord's soundboard button is never used): it is found among the
  server's soundboard sounds, Discord's built-in ones and MyInstants (its public search API),
  converted with ffmpeg and played as his own audio, cut to
  `sounds.maxSeconds` (12) at `sounds.volume` (0.6) of his voice volume, at most `sounds.perMinute`
  (8). Nothing is kept on disk. It also works when asked in a DM while he is in a call.
- **Quote quiz:** "Jack, bora jogar quem disse isso" starts a quiz made of real lines from past calls
  (`quiz_start`, `quiz_play`): who said it (1 point), how the sentence ended (2 points) and who says
  a word the most (1 point). Everyone guesses once per question; ask for a hint, skip, the score, or
  the all-time ranking. Preparing one takes about ten seconds and one request to the `consolidator`
  model, which gets about a hundred candidate lines and is told to leave out private or cruel ones.
  Lines and words are not asked twice, forgotten lines are never used, and "Jack, não usa minhas frases no
  quiz" keeps yours out. The talking model only learns an answer when the question ends.
- **Trigger words:** "Jack, toda vez que eu falar 'de volta pro futuro', toca o tema do filme" sets
  up a phrase that makes something happen whenever it is heard in the call (`trigger_words`). It
  can be tied to the person asking, to other people by name, or to anyone. What happens is a
  soundboard sound, a fixed line in his voice, any tool with a fixed input (a song, a message, a
  timer), all three at once and without the model, or an instruction he is called with each time
  ("tell a random joke"). Each trigger has a `tolerance` for transcript mistakes (the share of the
  phrase's letters that may come out wrong, 20% by default), other wordings it also answers to, an
  option to count only when the phrase is the whole line, a wait before it can go off again (15
  seconds) and a chance. A tool run by a trigger acts for whoever set it up, with their
  permissions. Said to him by name, a phrase sets nothing off: he is told and decides. Being told
  to be quiet silences triggers too. A trigger's sound is kept in `data/triggers`.
- **Other names:** `nicknames` in the config (`["Beaver"]`) are names that call him just like his own.
- **Music, the right song:** a name is looked up in the catalogue (Deezer) and on YouTube together.
  `music_play` plays it only when one result clearly is what was asked (every word of the name in its
  title or artist, and not a remix, live take or cover nobody asked for); otherwise it plays nothing
  and hands him the closest songs and videos to choose from. `source: "youtube"` looks only on
  YouTube. The answer names what actually landed in the queue, where it is from and when it plays.
  What he can see at a glance now includes the track's source and position, what comes next and what
  he put on lately; each new track goes in the transcript as "Nifty started playing ...".
- **Hearing better:** recognition follows three readings at once (`speech.stt.beam`), raises a quiet
  microphone to a normal level, and caps how much text a clip can produce, so a runaway "tchau, tchau,
  tchau…" ends at once. A noise turned into "tchau" or "thank you" without
  confidence is dropped. The language of a line is taken from the words that came out, and when the
  ear goes against what that person usually speaks, the line is decoded in their usual language too
  (`speech.stt.both`). Each heard line keeps how sure Whisper was (`sure` in its meta).
  The second language is only tried when there is real doubt, and an unhappy reading of a short clip
  is not retried: on a noise, the retries took seconds and only invented something else.
- **Phantom lines:** Whisper answers some noises with words ("tchau, tchau, tchau..."). A loop nobody
  could have said and the usual inventions are dropped (`looks_hallucinated` in `speech/engines.py`).
  A very short sound Whisper hardly believes is kept but marked "(unclear)": it does not make him
  speak, unless it is his name or he is waiting for an answer, and `run_script` leaves it out.
- **Long speeches, as they are said:** after `behavior.liveAfterMs` (2.5 s) of talking, what someone
  has said so far is transcribed every `liveEveryMs`. Words that come out the same twice are settled;
  a settled sentence becomes a line right away ("Rafa (still talking): ...") and its audio is let go,
  so nothing is transcribed twice. The same happens at a pause they talk on after. When somebody else
  says something meanwhile, the sentence is split there, so lines read in the order things were said.
  He answers when they finish, to the whole of it. Finished lines always go before these readings,
  and an engine without `live()` still splits at pauses.
- **His name, heard wrong:** `heardAs.sure` in the config lists how speech recognition miswrites his
  name with words nobody says otherwise ("Jake", "Jackie", "Beaver"): they count as his name.
  `heardAs.maybe` lists real words ("check"): they count only where a name is called, opening a line
  or a clause or after "ô", "ei", "valeu", "tá", and followed by a pause.
- **Heard-you sound:** the instant he is triggered he plays a short sound, before the answer exists:
  by default a random "hm?", "oi?", "fala" in his own voice (20 of them, recorded once per voice
  through the speech engine into `data/acks`), or an effect (`deep`, a low short tone like a smart speaker waking; `chime`, `bell`, `pop`, `blip`,
  `knock`, `drop`), or nothing. Each effect has a closing counterpart, played when he was triggered and then chose to say nothing
  (`ack.passSound: false` turns that off). `set_heard_sound` changes it; `ack` in the config sets where it
  starts, its volume and the least time between two.
- **Long tasks:** a slow tool's "say" line is spoken as soon as it has been written, while the rest
  of the call (a whole document) is still being written; he says he is still at it every dozen
  seconds, up to `behavior.stillWorkingMax` times; and what people say to him meanwhile reaches him
  between two steps, so a task can be steered or stopped.
- **Long jobs carry on:** a turn gets `behavior.maxToolSteps` tool steps (40); a job that needs more
  is continued by itself, up to `behavior.maxContinuations` times (4), and so is one cut off by
  someone talking. The job in hand (what was asked, what he said along the way, what the last tool
  told him) is kept, is not compacted away while unfinished, and is written into the summary when
  the conversation is shortened or started afresh, so he picks it up instead of dropping it.
- **Old pictures are let go between turns only:** a model's saved reasoning is tied to the exact
  conversation, so removing an old screenshot in the middle of a run of tool steps made the next
  request fail. Pictures beyond `context.keepImages` are now dropped only between turns, together
  with the reasoning saved in earlier messages.
- **A refused conversation heals:** if the model rejects the conversation as it stands (a broken
  exchange in the history), it is started afresh from the summary and the latest lines and the turn
  is tried once more, instead of every later turn failing.
- **Moderation:** `moderate_member` puts someone in a timeout (or lifts it), kicks, bans and unbans.
  It only acts when the person asking holds that power on the server themself (or is the server's or
  the bot's owner), never on the asker, the bot, the server owner or someone ranked above the asker,
  and the reason goes in the audit log. The bot's role needs Moderate Members, Kick Members and Ban
  Members, and has to sit above the people it acts on.
- **Server mute and deafen:** `voice_mute` server-mutes, unmutes, server-deafens and undeafens people
  in voice: one person, several, or everyone in the call (the asker is left out of "everyone"). It
  only acts when the person asking holds Mute Members or Deafen Members themself (or is the server's
  or the bot's owner), and the bot's role needs those two permissions too.
- **Other voices:** `speak_as` says lines in other voices inside one reply: a quote in the voice of
  the person who said it, or an exchange read with a voice per speaker. A voice is an id from
  `list_voices` or a person whose name matches one. His own voice setting does not change.
- **Reading everything:** `read_messages` with `since` ("today", a date, a time) reads a channel or a
  private conversation from that point to the end, continuing with `after_message_id` when it does
  not fit in one answer; `find_mentions` lists every line that mentions a person or a word in a
  stretch of time (all of them, where `search_memory` gives the best few).
- **Counting and statistics:** `run_script` runs a little JavaScript he writes himself over every
  line, call, event, topic and fact in his memory: rankings, rates, averages, trends. Scripts are
  not trusted, since anyone in the call can ask for one: they run in QuickJS compiled to WebAssembly
  (`src/scripts/`), on a thread of their own, with no files, network, modules or keys, on a copy of
  the records that leaves out private messages and anything he was told to forget, and they are
  stopped after 12 seconds.
- **Message ids:** every written message he sees ends with its id, `(msg 123...)`, and a private
  message's with its channel too, `(msg <channel>/<message>)`. That is what reacting, replying,
  editing and deleting take, so they work in private conversations as well. `dm:<name>` as a
  channel means his private conversation with that person.
- **Searching the transcripts:** `search_transcripts` looks only at what was really said and
  written, by meaning and by words (longer forms and misheard spellings too, `"quotes"` for the exact
  words), and shows the lines around each match; it can keep to a person, some days or one call, and
  sort by newest or oldest. `read_transcript` reads a whole call and says how to carry on when it does
  not fit; `list_sessions` with a call's id gives its outline. The talk of every call is indexed in
  short passages (`talk` in the `chunks` table); calls from before that are indexed once, in the
  background, on the next start (about a minute for 4,300 passages).
  `deep_recall` starts from a first search, may take up to 12 steps, and cites line numbers.
- **Server tools:** `move_member`, `disconnect_member`, `read_audit_log`, and in
  `src/tools/server.js`: `manage_roles` (list, create, give, take, edit, move in the list, delete),
  `manage_channels` (create, edit, move, lock, delete), `manage_messages` (pin, clear),
  `manage_emojis`, `server_events`, `create_invite` and `server_info`, which also says which
  permissions the bot has. Changing the server only goes through when the person asking holds that
  power themself (or owns the server or the bot), and nobody moves or edits a role at or above their
  own. The bot needs the matching permission, and its role above the roles it touches. Roles with
  moderation powers are only given or taken when the owner asks; created roles are labels with no
  powers. Deleting a role or a channel takes its exact name.
- **Finishing his sentence:** when someone talks over him he pauses and yields, except when he is
  within `behavior.finishMs` (2.5 seconds) of finishing: then he says his last words. Saying his
  name or a short "para" still stops him. When he chimed in unprompted he always yields.
- **Seeing pictures:** Jack looks at pictures with the `view_image` tool: a link, the pictures in
  a Discord message (`msg:<channel id>/<message id>`, shown in the transcript next to messages
  that carry pictures), `latest` (the newest picture in the text channel), `avatar:<name>`,
  `banner:<name>`, `steam:<name>` or `server`. Pictures attached to a message written to him
  (or to the message it replies to) are shown to him straight away. `read_webpage` lists the
  pictures on a page. `generate_image` takes `based_on` to build on existing pictures. Up to 4
  pictures per look, 4 MB each (PNG, JPEG, GIF, WebP); only the 8 most recent pictures of a
  conversation are kept in front of the model.
- **Web browser:** Jack has his own browser for pages that must be used, not just read: he opens
  an address (`browser_open`), clicks, types, chooses, scrolls (`browser_act`) and looks at the
  page as a picture or reads more of it (`browser_view`, which can also post the screenshot in
  the chat). It is the Chrome or Edge already installed, run without a window through
  `puppeteer-core`, with its own profile in `data/browser` (nothing shared with your browser),
  no downloads, no sound, no access to addresses on your home network, and it closes after 10
  minutes unused. Settings under `browser` in the config: `headless: false` shows the window,
  `enabled: false` removes the tools.
  It runs uBlock Origin Lite (unpacked in `vendor/ubol`), so pages come without ads and trackers;
  `adblock: false` turns it off. To update it, unpack the newest `uBOLite_*.chromium.zip` from
  <https://github.com/uBlockOrigin/uBOL-home/releases> over that folder.
- **ElevenLabs flow:** each sentence is sent with what was said just before (`stitch`), so a reply
  sounds like one person talking instead of separate read-out lines, and a little quicker than
  the voice's own pace (`pace`, default 1.05). `"model": "eleven_turbo_v2_5"` is the same price
  and worth comparing by ear. All of these go next to `engine` under `speech.tts`.
- **ElevenLabs voices:** `"speech": { "tts": { "engine": "elevenlabs" } }` with
  `ELEVENLABS_API_KEY` in `.env`. The voices are the ones under My Voices on your ElevenLabs
  account (add a Brazilian one from their voice library); `voice.id` is the voice's name in
  lower case, or its raw voice id. The default model `eleven_flash_v2_5` is the fastest and costs
  half a credit per character; `"model": "eleven_multilingual_v2"` or `"eleven_v3"` cost one
  credit per character. `stability` (default 0.4; lower is livelier), `similarity_boost` and
  `style` can be set next to `engine`. The credits left are printed when the engine starts.
- **Qwen3-TTS 0.6B:** `"speech": { "tts": { "engine": "qwen3_tts" } }` with a voice such as
  `"voice": { "id": "ryan" }` (also aiden, dylan, eric, serena, vivian, sohee, ono_anna, uncle_fu).
  Local, on the GPU, from the isolated environment in `.venv-qwen` (the accelerated
  `faster-qwen3-tts` package) and the model in `models/qwen3-tts-0.6b-custom`. The built-in
  speakers are not native Portuguese speakers; for a Brazilian voice set
  `"model": "Qwen/Qwen3-TTS-12Hz-0.6B-Base"` (a separate 2.5 GB download) and put a Brazilian
  sample in `voices/`. Talking speed cannot be changed on this engine. To rebuild the environment:
  `python -m venv --system-site-packages .venv-qwen`, then
  `.venv-qwen\Scripts\python -m pip install faster-qwen3-tts "transformers==5.15.1" -c speech/constraints.txt`
  (newer transformers releases fail to load the model).
- **Voices:** ask Jack to list or switch voices, or set `voice.id`. To add your own, drop a 6 to
  30 second WAV of someone speaking into a `voices/` folder here; it becomes a voice named after
  the file, with that person's accent. `python test/voice_samples.py <voice-id>` writes samples.
- **Turn detection:** the "should I speak?" check runs on `gpt-5.6-luna` (OpenAI key in `.env`),
  falling back to Claude Haiku if OpenAI is unreachable.
- **Voice liveliness:** `speech.tts.temperature` (default 0.85), `top_p`, `top_k` and
  `repetition_penalty` (default 6). Higher temperature is livelier; too high slurs words.
- **Brain model and cost:** the brain runs Claude Opus 5.6 at low effort. Cheaper, at about half
  the cost: `"llm": { "roles": { "brain": { "model": "claude-sonnet-5-6" } } }`. Quicker to the
  first word, at twice the cost, on the previous Opus (5.6 has no fast mode):
  `"llm": { "roles": { "brain": { "model": "claude-opus-5-5", "speed": "fast" } } }`.
  Every request resends the tools, the briefing and the call so far, so four things keep it
  small: about half of the tools (the rarely used ones, grouped under `tools.hidden` in the config)
  are kept out of the request and brought into reach with his own `find_tools` tool, the same on
  every model: on Claude a found tool's definition is loaded in place without breaking the prompt
  cache, on OpenAI it joins the tools sent from then on (his prompt lists what is hidden;
  `"tools": { "lookup": false }` sends them all again); the call's conversation is compacted into topic summaries plus the latest lines once
  `context.maxTokens` of new talk (12,000 tokens) has piled up since the last compaction (the
  carried summary itself is not counted, and holds the last `context.carryTopics` topics in full
  and older ones by title; the full transcript stays searchable in memory; the briefing stays
  cached, so a compaction only pays for writing the short summary, about two or three cents on
  Opus, and it never happens in the middle of a game),
  only `context.keepImages` pictures are kept in front of the model, and the per-tool "say"
  instructions live once in the system prompt. The log reports the brain's token use and an
  estimated cost when a call ends and at every compaction; that figure is the whole call so far,
  not the price of the compaction.
- **Autojoin:** `autojoin` is a user id (follow that person) or a voice channel id.
- **Web search:** DuckDuckGo by default; set `search.backend` to `searxng` and `search.searxngUrl`
  to use your own.

## Steam and music

- **Steam:** put a free key from <https://steamcommunity.com/dev/apikey> in `.env` as
  `STEAM_API_KEY`. People link their account by giving Jack their profile link. Their library and
  friends are only visible if those are set to Public in Steam's privacy settings.
  - About a person (or any Steam profile link): `steam_profile` (the whole profile with its
    showcases, the kinds of games they like, and the page itself as a picture), `steam_games`
    (sorted and filtered: never played, co-op, by tag, best reviewed, or next to a friend's
    library), `steam_achievements`, `steam_friends`, and `steam_user_content` for completed games
    (100% of achievements; Steam keeps no list of finished games), the reviews they wrote,
    screenshots (he sees them), profile comments and wishlist.
  - About games: `steam_store_search` (by name, tags, players, price, discount) and `steam_game`
    (a game's store page: price, review score, what players say, how it plays, who here owns it).
    Prices are for the country in `steam.country` (default `BR`).
  - What players think: `steam_reviews` gives the score (everyone, Brazilian players, the last 30
    days, month by month), the reviews that weigh most for and against, the funniest ones, and what
    people in the group wrote.
  - `game_night` works out each person's taste from what they play (kept with their linked
    account, refreshed daily) and suggests games they share, games on their wishlists and new
    ones to buy that fit the group.
  - During a call, what each linked person is playing on Steam is checked every 30 seconds and
    shown next to their name when Discord does not show a game.
- **Kith (screens and cameras):** Kith needs the small API described in
  `docs/kith-assistant-api.md`. Once it has it, set `"kith": { "url": "https://your-kith" }` in
  `config.json` and put Kith's `ASSISTANT_TOKEN` in `.env` as `KITH_ASSISTANT_TOKEN`. During a
  call Jack then checks Kith every 30 seconds: who is in which room and who is sharing a screen
  or has a camera on shows next to what he already sees, and changes become event lines.
  `kith_view` shows him a still frame of a shared screen or a camera (no permission asked: what
  is live is his to look at), and `kith_status` lists the rooms.
- **Nifty (music):** the dashboard needs the small API described in `docs/nifty-assistant-api.md`.
  Once it has it, set `"nifty": { "url": "https://your-dashboard" }` in `config.json` and put the
  dashboard's `ASSISTANT_TOKEN` in `.env` as `NIFTY_ASSISTANT_TOKEN`.
- **Images:** made with OpenAI (`images.model`, default `gpt-image-2.6-flare`), using the same key
  as turn detection. `images.perHour` (default 60) caps how many can be made, since each one is billed.
- **Nickname:** Jack needs the "Change Nickname" permission on the server to rename himself.

## Memory

Everything lives in `data/memory.db`. The raw archive of every line is the source of truth;
segments, summaries, facts, pages, slang and the search index are derived from it.

- Readable copies of the pages and the index Jack always has in mind: `data/pages/`
  (`_how-we-talk.md` is his learned portrait of how the group talks).
- Lasting rules about how he talks ("never say X") are kept separately and are never rebuilt away.
- Rebuild all derived memory from the archive (with Jack closed): `npm run rebuild`.
- Consolidate finished calls by hand: `npm run consolidate`.

## Checks

| Command | What it does |
|---|---|
| `npm test` | Fast checks, no network or models |
| `node test/discord_check.js` | Token, intents, servers and permissions, without joining a call |
| `node test/live_llm.js` | The models against the real API (a few cents) |
| `npm run sim` | A whole simulated call with real speech and models (a few cents) |
| `python test/speech_check.py` | Speak and transcribe mixed-language lines (speech service must be running) |
