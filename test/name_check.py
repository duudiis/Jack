"""Which name does speech recognition catch most reliably?

Speaks each candidate inside Portuguese and English sentences, with several voices, and counts how
often the transcript contains the name spelled as expected. Needs the speech service running.

  python test/name_check.py Max Jack Logan ...
"""
import json
import re
import sys
import urllib.parse
import urllib.request

import numpy as np

BASE = "http://127.0.0.1:8177"
sys.stdout.reconfigure(encoding="utf-8")

PT = ["{n}, que horas são?", "Ô {n}, toca uma música aí.", "Pergunta pro {n} quem ganhou.", "Cala a boca, {n}.",
      "Eu acho que o {n} tá errado, mano."]
EN = ["Hey {n}, what time is it?", "{n}, who won the game last night?", "Ask {n} about it.", "Shut up, {n}."]
PT_VOICES = ["pm_alex", "pf_dora", "pm_santa"]
EN_VOICES = ["am_michael", "af_heart", "bm_george"]


def post(path, data, raw=False):
    body = data if isinstance(data, (bytes, bytearray)) else json.dumps(data).encode("utf-8")
    with urllib.request.urlopen(urllib.request.Request(BASE + path, data=body, method="POST"), timeout=120) as r:
        return r.read() if raw else json.loads(r.read())


def hear(text, voice, name_lang):
    # a Portuguese speaker saying an English name: phonemes of the name follow name_lang
    pcm = post("/tts", {"text": text, "voice": voice}, raw=True)
    stereo = np.frombuffer(pcm, dtype="<i2").reshape(-1, 2)[:, 0].astype(np.float32)
    mono = stereo[: len(stereo) // 3 * 3].reshape(-1, 3).mean(axis=1).astype("<i2")
    return post("/stt?opts=" + urllib.parse.quote(json.dumps({"langs": ["pt", "en"]})), mono.tobytes()).get("text", "")


def main():
    names = sys.argv[1:] or ["Jack", "Max", "Logan"]
    rows = []
    for name in names:
        hits = total = 0
        misses = {}
        for sentences, voices, tag in ((PT, PT_VOICES, True), (EN, EN_VOICES, False)):
            for s in sentences:
                for v in voices:
                    # in Portuguese sentences, say the name both as English and as a Brazilian would read it
                    variants = [s.format(n=f"<en>{name}</en>"), s.format(n=name)] if tag else [s.format(n=name)]
                    for text in variants:
                        heard = hear(text, v, "en")
                        total += 1
                        if re.search(rf"\b{re.escape(name)}\b", heard, re.I):
                            hits += 1
                        else:
                            m = re.sub(r"[^\w ]", "", heard)
                            misses[m] = misses.get(m, 0) + 1
        rows.append((hits / total, name, hits, total, misses))
        print(f"{name:10s} {hits}/{total}", flush=True)
    print("\nranking:")
    for rate, name, hits, total, misses in sorted(rows, reverse=True):
        worst = sorted(misses.items(), key=lambda kv: -kv[1])[:3]
        print(f"  {name:10s} {rate:5.0%}   misheard as: {[w for w, _ in worst]}")


if __name__ == "__main__":
    main()
