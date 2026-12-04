"""Qwen3-TTS 0.6B text to speech (Apache-2.0), running on the GPU.

The stock `qwen-tts` package is far below realtime on this PC, so this uses `faster-qwen3-tts`,
which runs the same model through CUDA graphs and streams audio while it is generated.

Two kinds of model, picked by `speech.tts.model`:
  - CustomVoice (default, in models/qwen3-tts-0.6b-custom): nine built-in speakers. None of them
    is a native Portuguese speaker, so Portuguese can carry a slight foreign accent.
  - Base ("Qwen/Qwen3-TTS-12Hz-0.6B-Base"): no built-in speakers; every WAV in the `voices/`
    folder becomes a voice with that person's timbre and accent.

Needs the isolated environment in `.venv-qwen` (see README). The talking speed cannot be changed
on this engine.
"""
import os
import threading
import time

import numpy as np

import langmix
from engines import GPU
from xtts_engine import VOICES_DIR, Upsampler2x, slug, to_pcm

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL_MODEL = os.path.join(ROOT, "models", "qwen3-tts-0.6b-custom")
HUB_MODEL = "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"
LANGUAGES = {"pt": "Portuguese", "en": "English"}
GENDERS = {"aiden": "male", "dylan": "male", "eric": "male", "ryan": "male", "uncle_fu": "male",
           "ono_anna": "female", "serena": "female", "sohee": "female", "vivian": "female"}
MAX_FRAMES = 600  # 48 seconds: a sentence never needs more, and it stops a runaway generation


class QwenTTS:
    name = "qwen3_tts"
    device = "cuda"

    def __init__(self, model=None, temperature=0.9, top_p=1.0, top_k=50, repetition_penalty=1.05, chunk_size=8,
                 default_voice="ryan", **_):
        import torch
        from faster_qwen3_tts import FasterQwen3TTS

        # `model` may be left over from another engine ("tts-1", "xtts_v2"): only take a Qwen one
        if not model or (not os.path.isdir(model) and "qwen" not in model.lower()):
            model = LOCAL_MODEL if os.path.isdir(LOCAL_MODEL) else HUB_MODEL
        self.temperature = float(temperature)
        self.top_p = float(top_p)
        self.top_k = int(top_k)
        # the other engines use a much higher scale for this (XTTS: 6); here that would wreck the speech
        self.repetition_penalty = min(float(repetition_penalty), 1.3)
        self.chunk_size = max(2, int(chunk_size))  # frames per audio chunk; one frame is 80 ms
        self.lock = threading.Lock()
        with GPU:
            self.tts = FasterQwen3TTS.from_pretrained(model, device="cuda", dtype=torch.bfloat16)
            self.kind = self.tts.model.model.tts_model_type  # "custom_voice" or "base"
            self.model_name = os.path.basename(os.path.normpath(model)) if os.path.isdir(model) else model.split("/")[-1]
            self.speakers = sorted(s.lower() for s in (self.tts.model.get_supported_speakers() or [])) if self.kind == "custom_voice" else []
            self.default_voice = default_voice if default_voice in self.speakers else (self.speakers[0] if self.speakers else None)
            if self.kind == "custom_voice" or self.custom_files():
                # capturing the CUDA graphs and the first generation are slow: pay for both now
                for _chunk in self._generate("Tudo certo por aqui.", "Portuguese", None):
                    pass

    # ------------------------------------------------------------------ voices

    def custom_files(self):
        if not os.path.isdir(VOICES_DIR):
            return {}
        return {slug(os.path.splitext(f)[0]): os.path.join(VOICES_DIR, f) for f in sorted(os.listdir(VOICES_DIR)) if f.lower().endswith((".wav", ".flac", ".ogg"))}

    def voices(self):
        if self.kind == "custom_voice":
            return [{"id": s, "native": "pt+en", "gender": GENDERS.get(s, "?"), "kind": "Qwen built in"} for s in self.speakers]
        return [{"id": vid, "native": "pt+en", "gender": "?", "kind": "your own (from the voices folder)"} for vid in self.custom_files()]

    # ------------------------------------------------------------------ synthesis

    def _generate(self, text, language, voice):
        common = dict(text=text, language=language, max_new_tokens=MAX_FRAMES, temperature=self.temperature, top_k=self.top_k,
                      top_p=self.top_p, repetition_penalty=self.repetition_penalty, chunk_size=self.chunk_size)
        if self.kind == "custom_voice":
            vid = (voice or "").lower()
            return self.tts.generate_custom_voice_streaming(speaker=vid if vid in self.speakers else self.default_voice, **common)
        files = self.custom_files()
        if not files:
            raise RuntimeError("this Qwen model clones voices: put a WAV of someone speaking in the voices folder")
        vid = slug(voice or "")
        # timbre only (no transcript of the sample needed), which also keeps language switching clean
        return self.tts.generate_voice_clone_streaming(ref_audio=files.get(vid) or next(iter(files.values())), xvec_only=True, **common)

    def stream(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        """Yields 48 kHz stereo s16le chunks as they are generated."""
        pieces, base = langmix.spans(text, lexicon, hint)
        plain = "".join(p for _, p in pieces).strip()
        if not plain:
            return
        up = Upsampler2x()
        with self.lock:
            gen = self._generate(plain, LANGUAGES.get(base, "Portuguese"), voice)
            try:
                while True:
                    # the GPU is held only while one chunk is made, never while it is being sent:
                    # recognition can run between chunks, and never at the same instant
                    with GPU:
                        try:
                            wav, sr, _timing = next(gen)
                        except StopIteration:
                            break
                    wav = np.asarray(wav, dtype=np.float32).reshape(-1)
                    if not len(wav):
                        continue
                    if sr == 24000:
                        wav = up.feed(wav)
                    elif sr != 48000:
                        wav = np.interp(np.arange(0, len(wav), sr / 48000.0), np.arange(len(wav)), wav).astype(np.float32)
                    yield to_pcm(wav, volume)
            finally:
                with GPU:
                    gen.close()

    def synthesize(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        t0 = time.time()
        pieces, base = langmix.spans(text, lexicon, hint)
        pcm = b"".join(self.stream(text, voice, speed, lexicon, hint, volume))
        return pcm, {"duration_ms": len(pcm) // 192, "spans": [[l, p] for l, p in pieces], "base": base, "ms": int((time.time() - t0) * 1000)}
