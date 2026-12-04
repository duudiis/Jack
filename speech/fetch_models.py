"""Downloads the model files the bot needs, once. Safe to re-run: skips what is already there.

  kokoro-v1.0.onnx + voices-v1.0.bin   ~340 MB   -> models/           (text to speech)
  multilingual-e5-small (quantized)    ~135 MB   -> models/e5/        (memory search)
  Whisper large-v3-turbo               ~1.6 GB   -> ~/.cache/whisper  (speech to text; shared cache)
"""
import os, sys, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(ROOT, "models")
KOKORO_BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"


def fetch(url, dest):
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return False
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    print(f"downloading {os.path.basename(dest)} ...", flush=True)
    with urllib.request.urlopen(url) as r, open(tmp, "wb") as f:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    os.replace(tmp, dest)
    return True


def kokoro():
    for name in ("kokoro-v1.0.onnx", "voices-v1.0.bin"):
        fetch(KOKORO_BASE + name, os.path.join(MODELS, name))


def e5():
    from huggingface_hub import hf_hub_download
    dest = os.path.join(MODELS, "e5")
    for name in ("onnx/model_quantized.onnx", "tokenizer.json"):
        if not os.path.exists(os.path.join(dest, name)):
            print(f"downloading e5 {name} ...", flush=True)
            hf_hub_download("Xenova/multilingual-e5-small", name, local_dir=dest)


def whisper_model(name="turbo"):
    import whisper
    root = os.path.join(os.path.expanduser("~"), ".cache", "whisper")
    url = whisper._MODELS[name]
    if not os.path.exists(os.path.join(root, os.path.basename(url))):
        print(f"downloading whisper {name} ...", flush=True)
        whisper._download(url, root, False)


if __name__ == "__main__":
    what = sys.argv[1:] or ["kokoro", "e5", "whisper"]
    if "kokoro" in what: kokoro()
    if "e5" in what: e5()
    if "whisper" in what: whisper_model()
    print("models ready", flush=True)
