"""XTTS-v2 text to speech (Coqui, non-commercial licence), running on the GPU.

One voice speaks Portuguese (Brazilian) and English. Audio is streamed as it is generated, so the
first sound is ready in a few hundred milliseconds.

Voices:
  - the 58 voices built into the model
  - your own: drop a 6 to 30 second WAV of someone speaking into the `voices/` folder next to
    this project and it appears as a voice named after the file. The accent follows the sample,
    so a Brazilian speaker gives a Brazilian voice.

Needs the isolated environment in `.venv` (see README) and `speech.tts.license_accepted: true`.
"""
import os
import re
import threading
import time
import unicodedata

import numpy as np

import langmix
from engines import GPU

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VOICES_DIR = os.path.join(ROOT, "voices")
MODEL = "tts_models/multilingual/multi-dataset/xtts_v2"
MAX_CHARS = {"pt": 200, "en": 240}


def slug(name):
    s = unicodedata.normalize("NFD", name).encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")


def to_pcm(samples, volume=1.0):
    """float mono at 48 kHz -> stereo s16le bytes."""
    pcm = np.clip(samples * (32767.0 * float(volume)), -32768, 32767).astype("<i2")
    return np.repeat(pcm, 2).tobytes()


class Upsampler2x:
    """24 kHz -> 48 kHz by linear interpolation, carrying the last sample across chunks."""

    def __init__(self):
        self.last = 0.0

    def feed(self, x):
        if not len(x):
            return x
        prev = np.concatenate(([self.last], x[:-1]))
        out = np.empty(len(x) * 2, dtype=np.float32)
        out[0::2] = (prev + x) * 0.5
        out[1::2] = x
        self.last = float(x[-1])
        return out


class XttsTTS:
    name = "xtts"
    device = "cuda"

    def __init__(self, license_accepted=False, device="cuda", temperature=0.85, top_p=0.9, top_k=60, repetition_penalty=6.0,
                 chunk_size=8, default_voice="Luis Moray", **_):
        # temperature / top_p / top_k: higher = livelier, more varied intonation (and, pushed too far,
        # the odd slurred word). repetition_penalty: lower lets the voice linger and stress naturally.
        if not license_accepted:
            raise RuntimeError("XTTS-v2 needs speech.tts.license_accepted: true in config.json (Coqui Public Model License, non-commercial)")
        os.environ["COQUI_TOS_AGREED"] = "1"
        import torch
        from TTS.tts.configs.xtts_config import XttsConfig
        from TTS.tts.models import xtts as xtts_module
        from TTS.tts.models.xtts import Xtts
        from TTS.utils.manage import ModelManager

        # reference audio is read with soundfile: torchaudio's own loader needs FFmpeg DLLs that are not on this PC
        def load_audio(path, sampling_rate):
            import soundfile as sf
            from scipy.signal import resample_poly
            wav, sr = sf.read(path, dtype="float32", always_2d=True)
            wav = wav.mean(axis=1)
            if sr != sampling_rate:
                g = np.gcd(int(sr), int(sampling_rate))
                wav = resample_poly(wav, sampling_rate // g, sr // g).astype(np.float32)
            return torch.from_numpy(np.clip(wav, -1.0, 1.0)).unsqueeze(0)

        xtts_module.load_audio = load_audio

        self.torch = torch
        self.device = device if torch.cuda.is_available() else "cpu"
        path, _, _ = ModelManager(progress_bar=False).download_model(MODEL)
        folder = path if os.path.isdir(path) else os.path.dirname(path)
        cfg = XttsConfig()
        cfg.load_json(os.path.join(folder, "config.json"))
        self.model = Xtts.init_from_config(cfg)
        self.model.load_checkpoint(cfg, checkpoint_dir=folder, eval=True)
        self.model.to(self.device)
        self.model_name = "xtts_v2"
        self.temperature = float(temperature)
        self.top_p = float(top_p)
        self.top_k = int(top_k)
        self.repetition_penalty = float(repetition_penalty)
        self.chunk_size = int(chunk_size)
        self.lock = threading.Lock()
        self.builtin = {slug(n): n for n in sorted(self.model.speaker_manager.speakers)}
        self.cloned = {}  # voice id -> (gpt_cond_latent, speaker_embedding, mtime)
        self.default_voice = slug(default_voice) if slug(default_voice) in self.builtin else next(iter(self.builtin))
        # first GPU call sets up kernels and is very slow: pay for it now
        for _chunk in self._generate("Tudo certo por aqui.", "pt", self.default_voice, 1.0):
            pass

    # ------------------------------------------------------------------ voices

    def custom_files(self):
        if not os.path.isdir(VOICES_DIR):
            return {}
        return {slug(os.path.splitext(f)[0]): os.path.join(VOICES_DIR, f) for f in sorted(os.listdir(VOICES_DIR)) if f.lower().endswith((".wav", ".flac", ".ogg"))}

    def voices(self):
        out = [{"id": vid, "native": "pt+en", "gender": "?", "kind": "your own (from the voices folder)"} for vid in self.custom_files()]
        out += [{"id": vid, "native": "pt+en", "gender": "?", "kind": f"built in ({name})"} for vid, name in self.builtin.items()]
        return out

    def latents(self, voice):
        vid = slug(voice or "")
        files = self.custom_files()
        if vid in files:
            mtime = os.path.getmtime(files[vid])
            if vid not in self.cloned or self.cloned[vid][2] != mtime:
                with GPU:
                    gpt, emb = self.model.get_conditioning_latents(audio_path=[files[vid]], max_ref_length=30, gpt_cond_len=10)
                self.cloned[vid] = (gpt, emb, mtime)
            return self.cloned[vid][:2]
        name = self.builtin.get(vid) or self.builtin[self.default_voice]
        sp = self.model.speaker_manager.speakers[name]
        return sp["gpt_cond_latent"], sp["speaker_embedding"]

    # ------------------------------------------------------------------ synthesis

    def prepare(self, text, lexicon=None, hint=None):
        """Plain text and its main language. The whole sentence is spoken in one language mode, so an
        English word inside a Portuguese sentence comes out the way a Brazilian would say it."""
        pieces, base = langmix.spans(text, lexicon, hint)
        plain = "".join(p for _, p in pieces).strip()
        # XTTS tends to read a final full stop out loud ("ponto", "dot"): drop it, keep ? and !
        plain = re.sub(r"[.…]+\s*$", "", plain).strip()
        return plain, base, pieces

    def _generate(self, text, lang, voice, speed):
        gpt, emb = self.latents(voice)
        return self.model.inference_stream(
            text, lang, gpt, emb, stream_chunk_size=self.chunk_size, temperature=self.temperature, top_p=self.top_p,
            top_k=self.top_k, repetition_penalty=self.repetition_penalty, speed=float(speed),
            enable_text_splitting=len(text) > MAX_CHARS.get(lang, 200))

    def stream(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        """Yields 48 kHz stereo s16le chunks as they are generated."""
        plain, base, _ = self.prepare(text, lexicon, hint)
        if not plain:
            return
        up = Upsampler2x()
        with self.lock:
            with GPU:
                gen = self._generate(plain, base, voice, speed)
            try:
                while True:
                    # the GPU is held only while one chunk is made, never while it is being sent:
                    # recognition can run between chunks, and never at the same instant
                    with GPU:
                        try:
                            chunk = next(gen)
                        except StopIteration:
                            break
                        wav = chunk.detach().float().cpu().numpy().reshape(-1)
                    yield to_pcm(up.feed(wav), volume)
            finally:
                with GPU:
                    gen.close()

    def synthesize(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        t0 = time.time()
        plain, base, pieces = self.prepare(text, lexicon, hint)
        pcm = b"".join(self.stream(text, voice, speed, lexicon, hint, volume))
        return pcm, {"duration_ms": len(pcm) // 192, "spans": [[l, p] for l, p in pieces], "base": base, "ms": int((time.time() - t0) * 1000)}
