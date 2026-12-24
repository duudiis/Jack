"""Speech and embedding engines behind three small interfaces, so any of them can be swapped.

  STT:    transcribe(audio_f32_16k, langs, lock, prior, prompt) -> dict
  TTS:    voices() -> list ; synthesize(text, voice, speed, lexicon, hint) -> (pcm_s16le_48k_stereo, info)
  Embed:  embed(texts, kind) -> float32 array [n, dim], rows L2-normalised

Add an engine by writing a class with the same methods and registering it at the bottom.
"""
import os
import re
import threading
import time

import numpy as np

import langmix

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(ROOT, "models")

# One thing at a time on the GPU. Recognition and speech generation run in different request
# threads; letting them touch CUDA at the same instant crashed the service (heap corruption).
# Speech generation takes this lock per chunk, so recognition can slip in between chunks.
GPU = threading.RLock()

# Things Whisper invents when it is handed noise or silence.
HALLUCINATIONS = (
    "legendas pela comunidade", "amara.org", "obrigado por assistir", "obrigada por assistir",
    "thanks for watching", "thank you for watching", "subtitles by", "inscreva-se no canal",
    "subscribe to", "legenda adriana zanotto", "www.", "♪",
)


def speech_bounds(vad, audio):
    """(speech_seconds, start_sample, end_sample) from Silero VAD, or None when there is no speech."""
    import torch
    from silero_vad import get_speech_timestamps
    ts = get_speech_timestamps(torch.from_numpy(audio), vad, sampling_rate=16000,
                               min_speech_duration_ms=120, min_silence_duration_ms=200)
    if not ts:
        return None
    total = sum(t["end"] - t["start"] for t in ts) / 16000
    return total, max(0, ts[0]["start"] - 3200), min(len(audio), ts[-1]["end"] + 3200)


def level(audio):
    """Brings a quiet voice up to a normal level: Whisper hears a faint microphone worse."""
    if not len(audio):
        return audio
    peak = float(np.percentile(np.abs(audio), 99.9))
    if 0.004 < peak < 0.5:
        audio = np.clip(audio * (0.7 / peak), -1.0, 1.0).astype(np.float32)
    return audio


# The same word or short phrase said over and over: what Whisper falls into on a laugh or a noise.
LOOP = re.compile(r"(\b[\w']+(?:[ ,]+[\w']+){0,3}?)(?:[\s,.!?…-]+\1\b){3,}(?:[\s,.!?…-]+(?P<tail>[\w']*)[\s,.!?…-]*$)?", re.I)


def collapse_loops(text):
    """"tchau, tchau, tchau, tchau, tchau, tc" -> "tchau, tchau". Three in a row are left alone."""
    def once(m):
        unit, tail = m.group(1), m.group("tail")
        keep = "" if tail is None or unit.lower().startswith(tail.lower()) else " " + tail
        return f"{unit}, {unit}{keep}"
    return LOOP.sub(once, text).strip()


# Words Whisper answers with when it is handed a short noise. Real ones come with confidence.
BLIPS = {"tchau", "tchau tchau", "thank you", "thanks", "you", "bye", "bye bye", "obrigado", "obrigada"}


def bare(text):
    """Only the words, lower case: "Tchau, tchau." and "tchau tchau" are the same thing said."""
    return " ".join(re.sub(r"[^\w' ]+", " ", text.lower()).split())


def is_noise_loop(raw, speech_s):
    """True when the whole text is one bit said over and over that nobody said: a word Whisper is known
    to invent, or more repeats than fit in the time. "vai, vai, vai, vai" in two seconds is a person."""
    words = bare(raw).split()
    for size in range(1, 5):
        unit = words[:size]
        times = len(words) // size
        if times < 4 or unit * times != words[:size * times] or words[size * times:] != unit[:len(words) - size * times]:
            # the last word is often cut short where the decoder was stopped
            if times < 5 or unit * (times - 1) != words[:size * (times - 1)]:
                continue
        return " ".join(unit) in BLIPS or times * size > 4 * speech_s + 3
    return False


def is_unsure(text, speech_s, logprob):
    """A short sound that came out as words Whisper itself does not believe. Often a noise, sometimes
    a real mumble: the line is kept but marked, so nothing is built on it."""
    return speech_s < 1.0 and logprob < -0.8 and len(text.split()) <= 5


def token_limit(audio):
    """The most a person can say in this much audio. It ends a runaway loop in a fraction of a second."""
    return int(min(224, 20 + 14 * len(audio) / 16000))


def pick_language(probs, langs, lock, prior):
    """Chooses among the allowed languages only; a close call goes to what this person spoke last."""
    if lock in langs:
        return lock, {l: float(probs.get(l, 0.0)) for l in langs}
    scored = {l: float(probs.get(l, 0.0)) for l in langs}
    best = max(scored, key=scored.get)
    # someone who has not spoken yet is taken to speak the first language on the list
    usual = prior if prior in scored else langs[0]
    if usual != best and scored[best] - scored[usual] < 0.25:
        best = usual
    return best, scored


def second_guess(scored, lang, lock, prior, langs, logprob=-9.0):
    """The person's usual language, when the ear went against it: worth decoding in that one too. Else
    None, also when there is no real doubt: a clear ear and a first reading that came out sure."""
    if lock in langs or len(scored) < 2:
        return None
    if scored[lang] >= 0.85 * (sum(scored.values()) or 1) and logprob > -0.45:
        return None
    usual = prior if prior in scored else langs[0]
    return usual if lang != usual else None


def spoken_language(text, lang, langs):
    """The language of the words that came out. Told to write English, Whisper still writes down
    Portuguese speech in Portuguese, so the words are a better witness than the label it was given."""
    said = langmix.base_language(text, hint=lang)
    return said if said in langs else lang


def looks_hallucinated(text, speech_s, no_speech, logprob, raw=None):
    """`raw` is the text before loops were shortened."""
    low = text.lower().strip()
    if not low:
        return True
    if any(h in low or h in bare(text) for h in HALLUCINATIONS):
        return True
    if raw and is_noise_loop(raw, speech_s):
        return True
    if no_speech > 0.6 and logprob < -1.0:
        return True
    words = bare(text).split()
    # the words a noise gets turned into, heard without confidence in a short blip
    if " ".join(words) in BLIPS and speech_s < 1.2 and (no_speech > 0.3 or logprob < -0.5):
        return True
    # nobody says this many words in this little time
    if len(words) > 4 + 6 * speech_s:
        return True
    # a long sentence out of a very short blip is never real
    return len(low) > 60 and speech_s < 0.6


class OpenAIWhisperSTT:
    """openai-whisper on torch. Already installed on this PC; the default engine."""
    name = "openai_whisper"

    def __init__(self, model="turbo", device="cuda", fp16=True, beam=3, both=True, **_):
        import torch
        import whisper
        from silero_vad import load_silero_vad
        self.whisper = whisper
        self.beam = int(beam or 0)  # how many readings are followed at once; 0 or 1 takes the first one
        self.both = bool(both)  # when the language is in doubt, decode in both and keep the surer one
        self.device = device if (device != "cuda" or torch.cuda.is_available()) else "cpu"
        self.model_name = model
        self.fp16 = bool(fp16) and self.device == "cuda"
        if self.device == "cuda":
            # recognition runs on the GPU; a large CPU thread pool here only steals time from speech synthesis
            torch.set_num_threads(2)
        # Load on the CPU, halve there, then move: loading fp32 straight onto the GPU leaves
        # torch holding twice the memory the model needs.
        self.model = whisper.load_model(model, device="cpu")
        if self.fp16:
            self.model.half()
            for m in self.model.modules():
                if isinstance(m, torch.nn.LayerNorm):
                    m.float()  # whisper runs LayerNorm in fp32
        self.model.to(self.device)
        if self.device == "cuda":
            # first CUDA call is slow (kernel setup); pay for it now, not on the first thing someone says
            with torch.inference_mode():
                self.model.transcribe(np.zeros(16000, dtype=np.float32), language="en", fp16=self.fp16,
                                      temperature=0.0, without_timestamps=True)
                # and the first word timing (see live) takes seconds: a finished line must not wait behind it
                from whisper.timing import find_alignment
                tok = whisper.tokenizer.get_tokenizer(self.model.is_multilingual, num_languages=self.model.num_languages,
                                                      language="pt", task="transcribe")
                mel = whisper.log_mel_spectrogram(np.zeros(480000, dtype=np.float32), n_mels=self.model.dims.n_mels).to(self.device)
                find_alignment(self.model, tok, tok.encode(" um dois três"), mel.half() if self.fp16 else mel, 300)
            torch.cuda.empty_cache()
        self.vad = load_silero_vad()
        self.lock = threading.Lock()

    def transcribe(self, audio, langs=("pt", "en"), lock="auto", prior=None, prompt=None):
        import torch
        t0 = time.time()
        # the voice-activity model keeps state between calls: it must never run in two threads at once
        with self.lock:
            bounds = speech_bounds(self.vad, audio)
        if bounds is None or bounds[0] < 0.2:
            return {"text": "", "skipped": "no_speech", "ms": int((time.time() - t0) * 1000)}
        speech_s, a, b = bounds
        audio = level(audio[a:b])
        w = self.whisper
        langs = list(langs)
        # A reading Whisper is unhappy with is tried again, looser. On a short clip that is nearly always
        # a noise: the retries cost seconds and only produce a different invention.
        tries = (0.0, 0.4) if speech_s >= 2.0 else (0.0,)

        def decode(lang):
            res = self.model.transcribe(
                audio, language=lang, task="transcribe", fp16=self.fp16, temperature=tries,
                condition_on_previous_text=False, initial_prompt=prompt or None, without_timestamps=True,
                no_speech_threshold=0.6, logprob_threshold=-1.0, compression_ratio_threshold=2.4,
                sample_len=token_limit(audio), **({"beam_size": self.beam} if self.beam > 1 else {}))
            segs = res.get("segments") or []
            raw = (res.get("text") or "").strip()
            return {"lang": lang, "raw": raw, "text": collapse_loops(raw),
                    "no_speech": max((s.get("no_speech_prob", 0.0) for s in segs), default=1.0),
                    "logprob": float(np.mean([s.get("avg_logprob", -2.0) for s in segs])) if segs else -2.0}

        asked = time.time()
        with self.lock, GPU, torch.inference_mode():
            waited = int((time.time() - asked) * 1000)
            mel = w.log_mel_spectrogram(w.pad_or_trim(audio), n_mels=self.model.dims.n_mels).to(self.device)
            if self.fp16:
                mel = mel.half()
            _, probs = self.model.detect_language(mel)
            lang, scored = pick_language(probs, langs, lock, prior)
            got = decode(lang)
            other = second_guess(scored, lang, lock, prior, langs, got["logprob"]) if self.both else None
            if other:
                # the ear alone is a weak judge of language on a short line: it went against what this
                # person usually speaks, so decode in that one too and keep it when Whisper is clearly surer of it
                alt = decode(other)
                if alt["text"] and alt["logprob"] > got["logprob"] + 0.15:
                    got = alt
        text, no_speech, logprob = got["text"], got["no_speech"], got["logprob"]
        lang = spoken_language(text, got["lang"], langs)
        out = {"language": lang, "lang_probs": scored, "no_speech_prob": float(no_speech), "avg_logprob": logprob,
               "speech_s": round(speech_s, 2), "ms": int((time.time() - t0) * 1000), "waited": waited, **({"both": True} if other else {})}
        if looks_hallucinated(text, speech_s, no_speech, logprob, got["raw"]):
            return {**out, "text": "", "skipped": "hallucination", "raw": text}
        return {**out, "text": text, **({"unsure": True} if is_unsure(text, speech_s, logprob) else {})}

    def live(self, audio, langs=("pt", "en"), lock="auto", prior=None, prompt=None):
        """What someone still talking has said so far: {words: [{w, s, e}]}, times in ms from the start.
        One plain reading, and only when nothing else is waiting: a finished line always goes first."""
        import torch
        from whisper.timing import find_alignment, merge_punctuations
        t0 = time.time()
        if not self.lock.acquire(blocking=False):
            return {"busy": True}
        try:
            if not GPU.acquire(blocking=False):
                return {"busy": True}
            try:
                bounds = speech_bounds(self.vad, audio)
                if bounds is None or bounds[0] < 0.5:
                    return {"words": []}
                speech_s, a, b = bounds
                clip = level(audio[a:b])
                w = self.whisper
                with torch.inference_mode():
                    mel = w.log_mel_spectrogram(w.pad_or_trim(clip), n_mels=self.model.dims.n_mels).to(self.device)
                    if self.fp16:
                        mel = mel.half()
                    heard = self.model.embed_audio(mel.unsqueeze(0))[0]
                    _, probs = self.model.detect_language(heard)
                    lang, _ = pick_language(probs, list(langs), lock, prior)
                    got = w.decode(self.model, heard, w.DecodingOptions(
                        language=lang, temperature=0.0, without_timestamps=True, fp16=self.fp16,
                        prompt=prompt or None, sample_len=token_limit(clip)))
                    if looks_hallucinated(collapse_loops(got.text), speech_s, got.no_speech_prob, got.avg_logprob, got.text):
                        return {"words": [], "ms": int((time.time() - t0) * 1000)}
                    tok = w.tokenizer.get_tokenizer(self.model.is_multilingual, num_languages=self.model.num_languages,
                                                    language=lang, task="transcribe")
                    tokens = [t for t in got.tokens if t < tok.eot]
                    words = find_alignment(self.model, tok, tokens, mel, min(3000, len(clip) // 160))
                    merge_punctuations(words, "\"'“¿([{-", "\"'.。,，!！?？:：”)]}、")
            finally:
                GPU.release()
        finally:
            self.lock.release()
        ms = a / 16
        return {"words": [{"w": x.word, "s": int(ms + x.start * 1000), "e": int(ms + x.end * 1000)} for x in words if x.word.strip()],
                "language": spoken_language(got.text, lang, list(langs)), "ms": int((time.time() - t0) * 1000)}


class FasterWhisperSTT:
    """faster-whisper (CTranslate2). Lighter on VRAM; needs `pip install faster-whisper` first."""
    name = "faster_whisper"

    def __init__(self, model="large-v3-turbo", device="cuda", compute_type="int8_float16", **_):
        from faster_whisper import WhisperModel
        from silero_vad import load_silero_vad
        self.model_name = model
        self.device = device
        self.model = WhisperModel(model, device=device, compute_type=compute_type if device == "cuda" else "int8")
        self.vad = load_silero_vad()
        self.lock = threading.Lock()

    def transcribe(self, audio, langs=("pt", "en"), lock="auto", prior=None, prompt=None):
        t0 = time.time()
        with self.lock:
            bounds = speech_bounds(self.vad, audio)
        if bounds is None or bounds[0] < 0.2:
            return {"text": "", "skipped": "no_speech", "ms": int((time.time() - t0) * 1000)}
        speech_s, a, b = bounds
        audio = audio[a:b]
        with self.lock, GPU:
            _, _, all_probs = self.model.detect_language(audio)
            lang, scored = pick_language(dict(all_probs), list(langs), lock, prior)
            segments, _ = self.model.transcribe(audio, language=lang, beam_size=5, initial_prompt=prompt or None,
                                                condition_on_previous_text=False, without_timestamps=True)
            segs = list(segments)
        raw = " ".join(s.text.strip() for s in segs).strip()
        text = collapse_loops(raw)
        lang = spoken_language(text, lang, list(langs))
        no_speech = max((s.no_speech_prob for s in segs), default=1.0)
        logprob = float(np.mean([s.avg_logprob for s in segs])) if segs else -2.0
        out = {"language": lang, "lang_probs": scored, "no_speech_prob": float(no_speech), "avg_logprob": logprob,
               "speech_s": round(speech_s, 2), "ms": int((time.time() - t0) * 1000)}
        if looks_hallucinated(text, speech_s, no_speech, logprob, raw):
            return {**out, "text": "", "skipped": "hallucination", "raw": text}
        return {**out, "text": text, **({"unsure": True} if is_unsure(text, speech_s, logprob) else {})}


class KokoroOnnxTTS:
    """Kokoro through onnxruntime on the CPU, so the GPU stays free for speech recognition and games.

    One voice speaks both languages: each span is turned into phonemes with its own language's
    rules, and the joined phonemes are synthesised in a single pass.
    """
    name = "kokoro_onnx"
    ESPEAK = {"pt": "pt-br", "en": "en-us"}
    VOICE_LANG = {"a": "en", "b": "en", "p": "pt", "e": "es", "f": "fr", "h": "hi", "i": "it", "j": "ja", "z": "zh"}

    def __init__(self, model="kokoro-v1.0.onnx", voices="voices-v1.0.bin", **_):
        import onnxruntime as ort
        from kokoro_onnx import Kokoro
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(2, min(8, (os.cpu_count() or 4) // 2))
        sess = ort.InferenceSession(os.path.join(MODELS, model), opts, providers=["CPUExecutionProvider"])
        self.kokoro = Kokoro.from_session(sess, os.path.join(MODELS, voices))
        self.model_name = model
        self.lock = threading.Lock()
        # warm up with a short and a longer line: the first synthesis of each length is the slow one
        for warm in ("tudo certo", "pera aí, deixa eu dar uma olhada nisso rapidinho pra você"):
            self.kokoro.create(self.kokoro.tokenizer.phonemize(warm, "pt-br"), voice="pm_alex", is_phonemes=True)

    def voices(self):
        out = []
        for v in sorted(self.kokoro.get_voices()):
            lang = self.VOICE_LANG.get(v[0], "?")
            gender = {"f": "female", "m": "male"}.get(v[1:2], "?")
            out.append({"id": v, "native": lang, "gender": gender})
        return out

    def phonemes(self, text, lexicon=None, hint=None):
        pieces, base = langmix.spans(text, lexicon, hint)
        tok = self.kokoro.tokenizer
        out = []
        for lang, piece in pieces:
            lead = " " if piece[:1].isspace() and out else ""
            trail = " " if piece[-1:].isspace() else ""
            ph = tok.phonemize(piece.strip(), self.ESPEAK[lang]) if piece.strip() else ""
            out.append(lead + ph + trail)
        return "".join(out).strip(), pieces, base

    def stream(self, text, voice="pm_alex", speed=1.0, lexicon=None, hint=None, volume=1.0):
        """Kokoro makes a sentence in one go, so the stream is a single chunk."""
        pcm, _ = self.synthesize(text, voice, speed, lexicon, hint, volume)
        if pcm:
            yield pcm

    def synthesize(self, text, voice="pm_alex", speed=1.0, lexicon=None, hint=None, volume=1.0):
        from scipy.signal import resample_poly
        t0 = time.time()
        if voice not in self.kokoro.get_voices():
            voice = "pm_alex"
        with self.lock:
            ph, pieces, base = self.phonemes(text, lexicon, hint)
            if not ph:
                return b"", {"duration_ms": 0, "spans": [], "base": base, "ms": 0}
            samples, sr = self.kokoro.create(ph, voice=voice, speed=float(speed), is_phonemes=True)
        samples = np.asarray(samples, dtype=np.float32)
        fade = min(len(samples) // 2, int(sr * 0.006))
        if fade:
            ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
            samples[:fade] *= ramp
            samples[-fade:] *= ramp[::-1]
        up = resample_poly(samples, 48000, sr).astype(np.float32)
        pcm = np.clip(up * (32767.0 * float(volume)), -32768, 32767).astype("<i2")
        stereo = np.repeat(pcm, 2)
        info = {"duration_ms": int(len(pcm) / 48), "spans": [[l, p] for l, p in pieces], "base": base,
                "ms": int((time.time() - t0) * 1000)}
        return stereo.tobytes(), info


class E5OnnxEmbed:
    """multilingual-e5-small, quantised, on the CPU. Handles Portuguese and English in one space."""
    name = "e5_onnx"
    dim = 384

    def __init__(self, dir="e5", **_):
        import onnxruntime as ort
        from tokenizers import Tokenizer
        base = os.path.join(MODELS, dir)
        self.tok = Tokenizer.from_file(os.path.join(base, "tokenizer.json"))
        self.tok.enable_truncation(max_length=512)
        self.tok.enable_padding(pad_id=self.tok.token_to_id("<pad>") or 1, pad_token="<pad>")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, min(4, (os.cpu_count() or 4) // 2))
        self.sess = ort.InferenceSession(os.path.join(base, "onnx", "model_quantized.onnx"), opts,
                                         providers=["CPUExecutionProvider"])
        self.inputs = [i.name for i in self.sess.get_inputs()]
        self.model_name = "multilingual-e5-small"
        self.lock = threading.Lock()

    def embed(self, texts, kind="passage"):
        prefix = "query: " if kind == "query" else "passage: "
        out = []
        with self.lock:
            for i in range(0, len(texts), 16):
                enc = self.tok.encode_batch([prefix + (t or "") for t in texts[i:i + 16]])
                ids = np.array([e.ids for e in enc], dtype=np.int64)
                mask = np.array([e.attention_mask for e in enc], dtype=np.int64)
                feed = {"input_ids": ids, "attention_mask": mask}
                if "token_type_ids" in self.inputs:
                    feed["token_type_ids"] = np.zeros_like(ids)
                hidden = self.sess.run(None, {k: v for k, v in feed.items() if k in self.inputs})[0]
                m = mask[..., None].astype(np.float32)
                pooled = (hidden * m).sum(1) / np.clip(m.sum(1), 1e-9, None)
                pooled /= np.clip(np.linalg.norm(pooled, axis=1, keepdims=True), 1e-9, None)
                out.append(pooled.astype(np.float32))
        return np.concatenate(out) if out else np.zeros((0, self.dim), dtype=np.float32)


STT = {"openai_whisper": OpenAIWhisperSTT, "faster_whisper": FasterWhisperSTT}
def load_xtts(**cfg):
    """XTTS-v2 lives in its own file and environment; it is only imported when chosen."""
    from xtts_engine import XttsTTS
    return XttsTTS(**cfg)


load_xtts.name = "xtts"

def load_openai_tts(**cfg):
    """OpenAI's hosted voices: nothing to download, billed per use."""
    from openai_engine import OpenAITTS
    return OpenAITTS(**cfg)


load_openai_tts.name = "openai_tts"

def load_qwen3_tts(**cfg):
    """Qwen3-TTS 0.6B through the accelerated package; needs the .venv-qwen environment."""
    from qwen_engine import QwenTTS
    return QwenTTS(**cfg)


load_qwen3_tts.name = "qwen3_tts"

def load_elevenlabs(**cfg):
    """ElevenLabs' hosted voices: nothing to download, billed in credits."""
    from elevenlabs_engine import ElevenLabsTTS
    return ElevenLabsTTS(**cfg)


load_elevenlabs.name = "elevenlabs"

TTS = {"kokoro_onnx": KokoroOnnxTTS, "xtts": load_xtts, "openai_tts": load_openai_tts, "qwen3_tts": load_qwen3_tts,
       "elevenlabs": load_elevenlabs}
EMBED = {"e5_onnx": E5OnnxEmbed}
