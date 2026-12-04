"""File worker for Jack: edits pictures and GIFs, reads and edits documents, converts between types.

Run as:  python -I files.py <request.json>
The request is {"op": ..., ...}; one JSON object is printed on the last line of stdout:
{"ok": true, ...} or {"ok": false, "error": "a message fit to tell a person"}.

Everything here works on files people sent in chat, so nothing is executed: documents are only
parsed. Libraries: Pillow, pypdfium2, python-docx, openpyxl, python-pptx, onnxruntime (background
removal), PyAV (reading what an audio or video file is). Audio and video are converted with ffmpeg,
and a document becomes a PDF by being turned into a web page here and printed by Chrome; both of
those are run by the caller (src/files.js).
"""
import base64
import html as htmllib
import io
import json
import math
import os
import re
import sys

MAX_SIDE = 4096  # pictures larger than this are scaled down when opened
MAX_FRAMES = 240  # of an animation
ANIM_SIDE = 720  # animations are worked on at this size at most


class Problem(Exception):
    """An error whose message is meant to be read to the person."""


# ------------------------------------------------------------------ pictures


def open_image(path):
    from PIL import Image, ImageOps

    try:
        img = Image.open(path)
        img.seek(0)
        img = ImageOps.exif_transpose(img)  # phone photos carry their rotation as a tag
    except Exception as e:  # noqa: BLE001
        raise Problem(f"that is not a picture I can open ({e})")
    alpha = img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in (img.info or {}))
    img = img.convert("RGBA" if alpha else "RGB")
    if max(img.size) > MAX_SIDE:
        k = MAX_SIDE / max(img.size)
        img = img.resize((round(img.width * k), round(img.height * k)))
    return img


def open_frames(path):
    """The frames of an animated picture as (frames, durations in ms, loop count), or None for a still."""
    from PIL import Image

    try:
        im = Image.open(path)
    except Exception:  # noqa: BLE001
        return None
    n = getattr(im, "n_frames", 1)
    if n <= 1:
        return None
    k = min(1.0, ANIM_SIDE / max(im.size))
    frames, durations = [], []
    for i in range(min(n, MAX_FRAMES)):
        im.seek(i)
        f = im.convert("RGBA")
        if k < 1:
            f = f.resize((max(1, round(f.width * k)), max(1, round(f.height * k))), Image.LANCZOS)
        frames.append(f)
        durations.append(int(im.info.get("duration", 80) or 80))
    return frames, durations, int(im.info.get("loop", 0) or 0)


def rgba(value, default="red", alpha=255):
    from PIL import ImageColor

    text = str(value or default).strip()
    if re.fullmatch(r"[0-9a-fA-F]{6}([0-9a-fA-F]{2})?", text):
        text = "#" + text  # a hex colour written without its "#"
    try:
        c = ImageColor.getrgb(text)
    except ValueError:
        c = ImageColor.getrgb(default)
    return (c[0], c[1], c[2], c[3] if len(c) == 4 else alpha)


def font(size, name=None):
    from PIL import ImageFont

    for f in ([name] if name else []) + ["arialbd.ttf", "Arial Bold.ttf", "DejaVuSans-Bold.ttf", "arial.ttf"]:
        try:
            return ImageFont.truetype(f, max(8, int(size)))
        except OSError:
            continue
    return ImageFont.load_default(max(8, int(size)))


def num(o, key, default):
    try:
        return float(o.get(key, default))
    except (TypeError, ValueError):
        return float(default)


def area(img, o):
    """A region given in percent of the picture (x, y, w, h); the whole picture when left out."""
    W, H = img.size
    x, y = num(o, "x", 0), num(o, "y", 0)
    w, h = num(o, "w", 100 - x), num(o, "h", 100 - y)
    left, top = max(0, round(x / 100 * W)), max(0, round(y / 100 * H))
    right, bottom = min(W, round((x + w) / 100 * W)), min(H, round((y + h) / 100 * H))
    if right - left < 1 or bottom - top < 1:
        raise Problem("that region is empty: x, y, w and h are percentages of the picture (0 to 100)")
    return left, top, right, bottom


def point(img, x, y):
    return (round(float(x) / 100 * img.width), round(float(y) / 100 * img.height))


def stroke(img, o, default=0.7):
    return max(2, round(min(img.size) * num(o, "thickness", default) / 100))


_session = None


def remove_background(img, models):
    import numpy as np
    import onnxruntime as ort
    from PIL import Image

    global _session
    if _session is None:
        model = os.path.join(models, "rembg", "silueta.onnx")
        if not os.path.isfile(model):
            raise Problem("the background-removal model is missing (models/rembg/silueta.onnx)")
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        _session = ort.InferenceSession(model, opts, providers=["CPUExecutionProvider"])
    a = np.asarray(img.convert("RGB").resize((320, 320), Image.LANCZOS)).astype(np.float32)
    a /= max(float(a.max()), 1e-6)
    a = (a - np.array([0.485, 0.456, 0.406], dtype=np.float32)) / np.array([0.229, 0.224, 0.225], dtype=np.float32)
    pred = _session.run(None, {_session.get_inputs()[0].name: a.transpose(2, 0, 1)[None].astype(np.float32)})[0][0, 0]
    pred = (pred - pred.min()) / (pred.max() - pred.min() + 1e-8)
    mask = Image.fromarray((pred * 255).astype("uint8")).resize(img.size, Image.LANCZOS)
    out = img.convert("RGBA")
    out.putalpha(mask)
    return out


def draw_text(img, text, xy, size, fill, outline=None, anchor="la", name=None, max_width=None):
    from PIL import ImageDraw

    d = ImageDraw.Draw(img)
    f = font(size, name)
    lines = []
    for raw in str(text).split("\n"):
        line = ""
        for w in raw.split(" "):
            trial = (line + " " + w).strip()
            if max_width and line and d.textlength(trial, font=f) > max_width:
                lines.append(line)
                line = w
            else:
                line = trial
        lines.append(line)
    d.multiline_text(xy, "\n".join(lines), font=f, fill=fill, anchor=anchor, align="center" if anchor[0] == "m" else "left",
                     stroke_width=max(1, round(size / 14)) if outline else 0, stroke_fill=outline)


IMAGE_STEPS = "crop, resize, rotate, flip, rectangle, ellipse, line, arrow, paint, text, meme, highlight, blur, pixelate, grayscale, invert, brightness, contrast, saturation, sharpness, remove_background, background, circle, border, paste"
GIF_STEPS = "speed {factor}, reverse, trim {start, end} (seconds), drop {every}, loop {count}, frame {at} (seconds: take one still)"


def apply_step(img, o, req):
    """One editing step on one picture (or one frame of an animation)."""
    from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageOps

    op = str(o["op"]).lower().replace("-", "_").replace(" ", "_")
    W, H = img.size
    if op == "crop":
        return img.crop(area(img, o))
    if op == "resize":
        if o.get("scale"):
            size = (round(W * float(o["scale"])), round(H * float(o["scale"])))
        elif o.get("width") and o.get("height"):
            size = (int(o["width"]), int(o["height"]))
        elif o.get("width"):
            size = (int(o["width"]), round(H * int(o["width"]) / W))
        elif o.get("height"):
            size = (round(W * int(o["height"]) / H), int(o["height"]))
        else:
            raise Problem("resize needs a width, a height (pixels) or a scale")
        if min(size) < 1 or max(size) > MAX_SIDE:
            raise Problem(f"that size is out of range (1 to {MAX_SIDE} pixels a side)")
        return img.resize(size, Image.LANCZOS)
    if op == "rotate":
        return img.rotate(-num(o, "degrees", 90), expand=True, resample=Image.BICUBIC)  # clockwise, as people mean it
    if op == "flip":
        return ImageOps.flip(img) if str(o.get("direction", "horizontal")).startswith("v") else ImageOps.mirror(img)
    if op in ("rectangle", "ellipse", "highlight"):
        box = area(img, o)
        layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        shape = d.ellipse if op == "ellipse" else d.rectangle
        if op == "highlight":
            shape(box, fill=rgba(o.get("color"), "yellow", 96))
        elif o.get("fill"):
            shape(box, fill=rgba(o.get("fill") if isinstance(o.get("fill"), str) else o.get("color")), outline=rgba(o.get("color")), width=stroke(img, o))
        else:
            shape(box, outline=rgba(o.get("color")), width=stroke(img, o))
        return Image.alpha_composite(img.convert("RGBA"), layer)
    if op in ("line", "arrow"):
        a, b = point(img, num(o, "x1", 10), num(o, "y1", 10)), point(img, num(o, "x2", 90), num(o, "y2", 90))
        t = stroke(img, o)
        img = img.convert("RGBA")
        d = ImageDraw.Draw(img)
        d.line([a, b], fill=rgba(o.get("color")), width=t)
        if op == "arrow":
            ang, head = math.atan2(b[1] - a[1], b[0] - a[0]), t * 4.5
            d.polygon([b, (b[0] - head * math.cos(ang - 0.45), b[1] - head * math.sin(ang - 0.45)), (b[0] - head * math.cos(ang + 0.45), b[1] - head * math.sin(ang + 0.45))], fill=rgba(o.get("color")))
        return img
    if op in ("paint", "polyline", "draw"):
        pts = [point(img, p[0], p[1]) for p in (o.get("points") or []) if isinstance(p, (list, tuple)) and len(p) >= 2]
        if len(pts) < 2:
            raise Problem('paint needs "points": a list of [x, y] pairs in percent')
        img = img.convert("RGBA")
        d = ImageDraw.Draw(img)
        if o.get("fill"):
            d.polygon(pts, fill=rgba(o.get("fill") if isinstance(o.get("fill"), str) else o.get("color")))
        d.line(pts + ([pts[0]] if o.get("closed") else []), fill=rgba(o.get("color")), width=stroke(img, o, 1.2), joint="curve")
        return img
    if op == "text":
        centred = bool(o.get("center", False))
        outline = rgba(o.get("outline"), "black") if o.get("outline", True) else None
        img = img.convert("RGBA")
        draw_text(img, o.get("text", ""), point(img, num(o, "x", 50 if centred else 5), num(o, "y", 5)), H * num(o, "size", 6) / 100, rgba(o.get("color"), "white"), outline, "ma" if centred else "la", max_width=W * 0.94)
        return img
    if op == "meme":
        img = img.convert("RGBA")
        for text, y, anchor in ((o.get("top"), 0.03, "ma"), (o.get("bottom"), 0.97, "md")):
            if text:
                size = max(14, min(H * 0.11, W * 1.7 / max(8, len(str(text)) ** 0.75)))
                draw_text(img, str(text).upper(), (W // 2, round(H * y)), size, (255, 255, 255, 255), (0, 0, 0, 255), anchor, name="impact.ttf", max_width=W * 0.94)
        return img
    if op in ("blur", "pixelate"):
        box = area(img, o)
        part = img.crop(box)
        if op == "blur":
            part = part.filter(ImageFilter.GaussianBlur(max(1.0, min(img.size) * num(o, "amount", 2.5) / 100)))
        else:
            cells = max(4, round(num(o, "cells", 14)))
            part = part.resize((max(1, cells), max(1, round(cells * part.height / max(1, part.width)))), Image.BILINEAR).resize(part.size, Image.NEAREST)
        img = img.copy()
        img.paste(part, box[:2])
        return img
    if op == "grayscale":
        alpha = img.getchannel("A") if img.mode == "RGBA" else None
        out = ImageOps.grayscale(img).convert("RGBA" if alpha else "RGB")
        if alpha:
            out.putalpha(alpha)
        return out
    if op == "invert":
        out = ImageOps.invert(img.convert("RGB"))
        if img.mode == "RGBA":
            out.putalpha(img.getchannel("A"))
        return out
    if op in ("brightness", "contrast", "saturation", "sharpness"):
        enh = {"brightness": ImageEnhance.Brightness, "contrast": ImageEnhance.Contrast, "saturation": ImageEnhance.Color, "sharpness": ImageEnhance.Sharpness}[op]
        return enh(img).enhance(max(0.0, min(4.0, num(o, "factor", 1.3))))
    if op == "remove_background":
        return remove_background(img, req.get("models") or "")
    if op == "background":
        return Image.alpha_composite(Image.new("RGBA", img.size, rgba(o.get("color"), "white")), img.convert("RGBA")).convert("RGB")
    if op == "circle":
        side = min(W, H)
        img = img.convert("RGBA").crop(((W - side) // 2, (H - side) // 2, (W + side) // 2, (H + side) // 2))
        mask = Image.new("L", (side * 4, side * 4), 0)
        ImageDraw.Draw(mask).ellipse((0, 0, side * 4 - 1, side * 4 - 1), fill=255)
        img.putalpha(mask.resize((side, side), Image.LANCZOS))
        return img
    if op == "border":
        return ImageOps.expand(img.convert("RGBA"), border=stroke(img, o, 2), fill=rgba(o.get("color"), "white"))
    if op == "paste":
        if not o.get("path"):
            raise Problem("paste needs a second picture")
        other = open_image(o["path"]).convert("RGBA")
        w = max(1, round(W * num(o, "w", 30) / 100))
        other = other.resize((w, max(1, round(other.height * w / other.width))), Image.LANCZOS)
        if o.get("opacity") is not None:
            other.putalpha(other.getchannel("A").point(lambda v: round(v * max(0.0, min(1.0, float(o["opacity"]))))))
        layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
        layer.paste(other, point(img, num(o, "x", 0), num(o, "y", 0)))
        return Image.alpha_composite(img.convert("RGBA"), layer)
    raise Problem(f'there is no step called "{o["op"]}". Steps: {IMAGE_STEPS}. On an animated GIF also: {GIF_STEPS}')


def checkerboard(img):
    """A cut-out laid on a grey checkerboard: what "transparent" looks like, for the copy he looks at."""
    from PIL import Image, ImageDraw

    cell = max(8, min(img.size) // 40)
    board = Image.new("RGB", img.size, (205, 205, 205))
    d = ImageDraw.Draw(board)
    for y in range(0, img.height, cell):
        for x in range((y // cell % 2) * cell, img.width, cell * 2):
            d.rectangle((x, y, x + cell - 1, y + cell - 1), fill=(160, 160, 160))
    board.paste(img, mask=img.getchannel("A"))
    return board


def save_animation(frames, durations, loop, out, ext):
    if ext == "webp":
        frames[0].save(out, "WEBP", save_all=True, append_images=frames[1:], duration=durations, loop=loop, quality=80)
    else:
        frames[0].save(out, "GIF", save_all=True, append_images=frames[1:], duration=durations, loop=loop, disposal=2, optimize=False)


def image_edit(req):
    from PIL import Image

    ops = [o for o in (req.get("ops") or [])]
    for o in ops:
        if not isinstance(o, dict) or not o.get("op"):
            raise Problem('each step needs an "op"')
    anim = None if req.get("still") else open_frames(req["src"])
    want = str(req.get("format") or "").lower().lstrip(".")
    done = []
    if anim:
        frames, durations, loop = anim
        still = None
        for o in ops:
            op = str(o["op"]).lower().replace("-", "_").replace(" ", "_")
            if still is not None:
                still = apply_step(still, o, req)
            elif op == "speed":
                k = max(0.1, min(10.0, num(o, "factor", 2)))
                durations = [max(20, round(d / k)) for d in durations]
            elif op == "reverse":
                frames, durations = frames[::-1], durations[::-1]
            elif op == "trim":
                t, keep = 0, []
                start, end = num(o, "start", 0) * 1000, (num(o, "end", 1e9)) * 1000
                for i, d in enumerate(durations):
                    if t + d > start and t < end:
                        keep.append(i)
                    t += d
                if not keep:
                    raise Problem(f"nothing is left: the animation is {sum(durations) / 1000:.1f} seconds long")
                frames, durations = [frames[i] for i in keep], [durations[i] for i in keep]
            elif op == "drop":
                n = max(2, int(num(o, "every", 2)))
                kept = list(range(0, len(frames), n))
                durations = [sum(durations[i:i + n]) for i in kept]
                frames = [frames[i] for i in kept]
            elif op == "loop":
                loop = max(0, int(num(o, "count", 0)))
            elif op == "frame":
                t, at, pick = 0, num(o, "at", 0) * 1000, len(frames) - 1
                for i, d in enumerate(durations):
                    if t + d > at:
                        pick = i
                        break
                    t += d
                still = frames[pick]
            else:
                frames = [apply_step(f, o, req) for f in frames]
            done.append(op)
        if still is None:
            ext = want if want in ("gif", "webp") else "gif"
            out = f'{req["out"]}.{ext}'
            save_animation(frames, durations, loop, out, ext)
            # four frames side by side, so the whole animation can be judged at a glance
            picks = [frames[round(i * (len(frames) - 1) / 3)] for i in range(4)] if len(frames) >= 4 else frames
            sheet = Image.new("RGB", (sum(f.width for f in picks), max(f.height for f in picks)), (205, 205, 205))
            x = 0
            for f in picks:
                sheet.paste(checkerboard(f) if f.getchannel("A").getextrema()[0] < 255 else f.convert("RGB"), (x, 0))
                x += f.width
            preview = f'{req["out"]}-preview.jpg'
            sheet.save(preview, "JPEG", quality=85)
            return {"path": out, "width": frames[0].width, "height": frames[0].height, "steps": done, "preview": preview, "frames": len(frames), "seconds": round(sum(durations) / 1000, 1)}
        img = still
    else:
        img = open_image(req["src"])
        for o in ops:
            op = str(o["op"]).lower().replace("-", "_").replace(" ", "_")
            if op in ("speed", "reverse", "trim", "drop", "loop", "frame"):
                raise Problem(f'"{op}" is for animated GIFs, and this picture is a still')
            img = apply_step(img, o, req)
            done.append(op)
    # keep transparency when there is any, otherwise a JPEG, which stays small enough to post
    transparent = img.mode == "RGBA" and img.getchannel("A").getextrema()[0] < 255
    ext = want if want in ("png", "jpg", "webp") else ("png" if transparent else "jpg")
    out = f'{req["out"]}.{ext}'
    if ext == "jpg":
        img.convert("RGB").save(out, "JPEG", quality=92)
    else:
        img.save(out, "WEBP" if ext == "webp" else "PNG")
    result = {"path": out, "width": img.width, "height": img.height, "steps": done, "transparent": transparent}
    if transparent:
        result["preview"] = f'{req["out"]}-preview.jpg'
        checkerboard(img).save(result["preview"], "JPEG", quality=88)
    return result


# ------------------------------------------------------------------ reading documents

TEXT_EXT = {"txt", "md", "csv", "tsv", "json", "xml", "yaml", "yml", "ini", "cfg", "log", "srt", "vtt", "py", "js", "ts", "jsx", "tsx", "java", "c", "h", "cpp", "cs", "go", "rs", "rb", "php", "lua", "sql", "sh", "bat", "ps1", "css", "toml", "tex", "env", "rtf"}
IMAGE_EXT = {"png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "ico", "avif", "tga", "jp2", "qoi", "icns", "apng", "ppm", "pcx", "dds"}
MEDIA_EXT = {"mp3", "wav", "ogg", "opus", "m4a", "flac", "aac", "wma", "aiff", "amr", "ac3", "mp2", "weba", "mp4", "mov", "mkv", "webm", "avi", "m4v", "flv", "wmv", "mpeg", "mpg", "3gp", "ts"}


def ext_of(req):
    return (req.get("ext") or os.path.splitext(req.get("src") or "")[1]).lower().lstrip(".")


def read_text(path):
    data = open(path, "rb").read()
    for enc in ("utf-8-sig", "utf-16", "latin-1"):
        try:
            return data.decode(enc)
        except (UnicodeDecodeError, UnicodeError):
            continue
    return data.decode("utf-8", "replace")


def page_list(spec, total):
    """ "1-3,5" -> [0, 1, 2, 4]; everything when empty."""
    if not spec:
        return list(range(total))
    out = []
    for part in str(spec).replace(" ", "").split(","):
        m = re.fullmatch(r"(\d+)(?:-(\d+))?", part)
        if not m:
            raise Problem(f'"{spec}" is not a page range; write it like "1-3,5"')
        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
        out += [p - 1 for p in range(a, b + 1) if 1 <= p <= total]
    if not out:
        raise Problem(f"there are no such pages: the document has {total}")
    return out


def docx_blocks(d):
    """The paragraphs and tables of a Word document, in the order they appear."""
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    for child in d.element.body.iterchildren():
        tag = child.tag.rsplit("}", 1)[-1]
        if tag == "p":
            yield Paragraph(child, d)
        elif tag == "tbl":
            yield Table(child, d)


def docx_text(path):
    import docx

    d = docx.Document(path)
    out = []
    for block in docx_blocks(d):
        if hasattr(block, "rows"):
            for row in block.rows:
                out.append(" | ".join(c.text.strip().replace("\n", " ") for c in row.cells))
            continue
        style = (block.style.name or "").lower() if block.style is not None else ""
        pictures = len(block._element.findall(".//{http://schemas.openxmlformats.org/drawingml/2006/main}blip"))
        text = block.text.strip()
        if not text and not pictures:
            continue
        m = re.match(r"heading (\d)", style)
        mark = "#" * int(m.group(1)) + " " if m else "# " if style == "title" else "- " if "list" in style else ""
        out.append(mark + text + (" [picture]" * pictures))
    return "\n".join(out)


def xlsx_text(path, sheet=None, max_rows=400):
    import openpyxl

    values = openpyxl.load_workbook(path, data_only=True, read_only=True)
    formulas = openpyxl.load_workbook(path, data_only=False, read_only=True)
    names = values.sheetnames
    if sheet and str(sheet) not in names:
        low = {n.lower(): n for n in names}
        if str(sheet).lower() not in low:
            raise Problem(f'there is no sheet called "{sheet}". Sheets: {", ".join(names)}')
        sheet = low[str(sheet).lower()]
    ws, wf = values[sheet or names[0]], formulas[sheet or names[0]]
    out = [f'Sheets: {", ".join(names)}. Showing "{ws.title}" ({ws.max_row} rows, {ws.max_column} columns). Each row: its number, then cell=value; a formula follows its value in braces (a formula with no value has not been calculated yet: Excel does that when the file is opened).']
    for n, (row, frow) in enumerate(zip(ws.iter_rows(), wf.iter_rows()), 1):
        if n > max_rows:
            out.append(f"[{ws.max_row - max_rows} more rows]")
            break
        cells = []
        for c, f in zip(row, frow):
            if c.value is None and f.value is None:
                continue
            formula = f.value if isinstance(f.value, str) and f.value.startswith("=") else None
            shown = c.value if c.value is not None else ("" if formula else f.value)
            cells.append(f'{f.coordinate}={shown}{" {" + formula + "}" if formula else ""}')
        if cells:
            out.append(f'{n}: {"; ".join(cells)}')
    return "\n".join(out)


def pptx_text(path):
    from pptx import Presentation

    out = []
    for i, slide in enumerate(Presentation(path).slides, 1):
        texts = [sh.text_frame.text.strip() for sh in slide.shapes if sh.has_text_frame and sh.text_frame.text.strip()]
        pictures = sum(1 for sh in slide.shapes if sh.shape_type == 13)
        out.append(f"--- slide {i} ---\n" + "\n".join(texts) + (f"\n[{pictures} picture(s)]" if pictures else ""))
    return "\n".join(out)


def odt_text(path):
    from odf import teletype, text as odftext
    from odf.opendocument import load

    doc = load(path)
    return "\n".join(teletype.extractText(p) for p in doc.getElementsByType(odftext.P))


def doc_read(req):
    path, ext = req["src"], ext_of(req)
    info, text, images = "", "", []
    if ext == "pdf":
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(path)
        pages = page_list(req.get("pages"), len(pdf))
        parts = [f"--- page {p + 1} ---\n" + pdf[p].get_textpage().get_text_range().strip() for p in pages]
        text = "\n".join(parts)
        info = f"PDF, {len(pdf)} page(s)"
        letters = sum(len(x) for x in parts) - 20 * len(parts)
        if req.get("render") or letters < 40 * len(pages):
            # no text to speak of (a scan, or a page that is all picture): show the pages themselves
            for p in pages[:3]:
                out = f'{req["out"]}-p{p + 1}.jpg'
                pdf[p].render(scale=1.6).to_pil().convert("RGB").save(out, "JPEG", quality=85)
                images.append(out)
            if letters < 40 * len(pages):
                info += "; it has little or no text in it (probably a scan), so the first pages are shown as pictures"
    elif ext == "docx":
        text, info = docx_text(path), "Word document"
    elif ext in ("xlsx", "xlsm"):
        text, info = xlsx_text(path, req.get("sheet")), "Excel workbook"
    elif ext == "pptx":
        text, info = pptx_text(path), "PowerPoint presentation"
    elif ext == "odt":
        text, info = odt_text(path), "OpenDocument text"
    elif ext in ("html", "htm"):
        from bs4 import BeautifulSoup

        text, info = BeautifulSoup(read_text(path), "lxml").get_text("\n", strip=True), "web page"
    elif ext in IMAGE_EXT:
        img = open_image(path)
        return {"info": f"a picture, {img.width}x{img.height}: look at it with view_image, edit it with edit_image", "text": "", "length": 0, "images": []}
    elif ext in MEDIA_EXT:
        import av

        with av.open(path) as c:
            streams = [f"{s.type} ({s.codec_context.name}{', ' + str(s.codec_context.width) + 'x' + str(s.codec_context.height) if s.type == 'video' else ''})" for s in c.streams]
            seconds = float(c.duration or 0) / 1_000_000
        return {"info": f'{"video" if any(s.startswith("video") for s in streams) else "audio"} file, {int(seconds // 60)}:{int(seconds % 60):02d} long; streams: {", ".join(streams)}; convert_file changes its format', "text": "", "length": 0, "images": []}
    elif ext in ("doc", "xls", "ppt"):
        raise Problem(f"that is the old .{ext} format, which I cannot open. Ask for it saved as .{ext}x")
    else:
        data = open(path, "rb").read(4096)
        if ext in TEXT_EXT or (data and sum(b < 9 or 13 < b < 32 for b in data) / len(data) < 0.02):
            text, info = read_text(path), f".{ext or 'text'} file"
        else:
            raise Problem(f"that is a .{ext or 'binary'} file I do not know how to read")
    start = max(0, int(req.get("from") or 0))
    limit = max(200, int(req.get("max") or 6000))
    return {"info": info, "text": text[start:start + limit], "length": len(text), "images": images}


# ------------------------------------------------------------------ editing documents

HELP = {
    "docx": """Word (.docx) steps. Text may carry **bold** and *italic*. Sizes are in points, lengths in centimetres, colours are names or hex.
Fonts ("font" in append, format and set_style): any font of Windows by name, or any Google Fonts family (Montserrat, Lora, Playfair Display, Inter...), which is carried inside the PDF made from the document.
- append {text, style, bold, italic, underline, size, color, font, align, after | before}: add text at the end, or right after / before the paragraph containing the given words. style: paragraph | title | heading 1..4 | bullet | numbered | quote. align: left | center | right | justify. Several lines make several paragraphs.
- image {file, width, align, caption, after | before}: put a picture in (width in cm, default 12).
- table {rows, header, widths, align, after | before}: rows is a list of rows of cells; header true makes the first row bold and shaded; widths in cm.
- page_break {after}: start a new page.
- replace {find, with}: change words wherever they appear.
- format {containing | all, style, bold, italic, underline, size, color, font, align, highlight, space_after, line_spacing}: restyle the paragraphs containing the given words, or every paragraph with all true.
- delete {containing}: remove the paragraphs containing the given words.
- set_style {name, font, size, color, bold, italic, space_after, line_spacing}: change a style for the whole document (name: Normal, Heading 1, Title...). The way to make a document consistent in one step.
- margins {all | top, bottom, left, right}; orientation {landscape: true | false}.
- header {text, align}; footer {text, align}; page_numbers {align}.""",
    "xlsx": """Excel (.xlsx) steps. "sheet" is optional everywhere (default: the first sheet).
- set {cell, value} or {cells: {"B2": 10, "B3": "=SUM(B1:B2)"}}: values and formulas.
- append_row {values} or {rows: [[...], [...]]}; delete_rows {row, count}.
- format {range, bold, italic, underline, size, color, fill, align, valign, wrap, number_format, border}: range like "A1:D1". fill is the background colour; number_format like "0.00", "R$ #,##0.00", "0%", "dd/mm/yyyy"; border true draws thin borders.
- width {columns: {"A": 20, "B": 12}}; autofit (widths from the content); height {row, height}.
- merge {range}; unmerge {range}; freeze {cell} (rows above and columns left of it stay in view); filter {range}.
- image {file, cell, width}: put a picture with its corner at that cell (width in pixels).
- chart {type, data, title, cell, x_title, y_title}: type bar | column | line | pie | scatter; data is a range such as "A1:B6" whose first column is the labels and first row the series names.
- add_sheet {name}; rename_sheet {sheet, name}; delete_sheet {sheet}.""",
    "pptx": """PowerPoint (.pptx) steps. Positions and sizes (x, y, w, h) are percentages of the slide. Text may carry **bold**.
A deck looks good when every slide comes from one theme and carries one idea: a theme step first, a cover, then slides that vary their layout (a picture here, numbers there, a quote), a few short lines each, a picture on most of them, and a closing slide.
Fonts: any font of Windows by name, or any Google Fonts family (Montserrat, Poppins, Inter, Playfair Display, Lora, Oswald, Bebas Neue, Raleway...): a Google font is carried inside the PDF made from the deck, while the .pptx itself shows it only where it is installed, so hand a deck with one over as a PDF.
- theme {name, accent, accent2, background, surface, text, muted, font, heading_font, footer, page_numbers}: the look of the whole deck; put it first. name: paper (warm, light) | midnight (dark blue) | ocean (light, teal) | forest (dark green) | sunset (light, orange) | grape (dark purple) | mono (black and white) | sand (beige). Any colour or font can be overridden; footer is a short line at the bottom of every slide; page_numbers true numbers them.
- slide {layout, title, ...}: add a slide. Layouts and what they take:
  cover {title, subtitle, image}: the opening slide; with an image it fills the slide behind the title.
  section {title, kicker, subtitle}: a full-colour slide that opens a part of the deck.
  content {title, text | bullets, image, image_side, caption}: title and a few lines; an image sits beside the text (image_side: right | left).
  image {image, title, caption}: a picture filling the slide, with the title over it.
  two_columns {title, left, right}: each side is {heading, text | bullets}.
  cards {title, cards}: 2 to 4 cards side by side, each {heading, text, image}.
  stats {title, stats, text}: 2 to 4 big numbers, each {value, label}.
  quote {quote, by}; closing {title, subtitle, image}; blank.
  Every slide also takes notes (speaker notes) and background (a colour for that slide).
- text {slide, text, x, y, w, h, size, color, bold, italic, font, align, valign}: a free text box (slide numbers start at 1; without slide, the last one).
- shape {slide, kind, x, y, w, h, fill, opacity, outline}: rect | rounded | oval | line, for accents and frames.
- image {slide, file, x, y, w, h, fit, rounded}: a picture; with h it fills that frame (fit: cover, the default) or sits inside it (contain); rounded true rounds its corners.
- background {slide, color | image}; replace {find, with}; delete_slide {slide}; move_slide {slide, to}.""",
    "pdf": """PDF steps.
- keep_pages {pages: "1-3,5"}; delete_pages {pages}; rotate {pages, degrees}.
- merge {files}: append other PDFs, or pictures (each becomes a page).""",
    "text": """Text file steps (txt, md, csv, json, code): replace {find, with}; append {text}; write {text: the whole new content}.""",
}


def colour(value):
    from docx.shared import RGBColor

    c = rgba(value, "black")
    return RGBColor(c[0], c[1], c[2])


def hexcolour(value):
    c = rgba(value, "black")
    return f"{c[0]:02X}{c[1]:02X}{c[2]:02X}"


ALIGN = {"left": 0, "center": 1, "centre": 1, "right": 2, "justify": 3, "justified": 3}


def docx_style_name(d, style):
    s = str(style or "paragraph").lower().strip()
    m = re.match(r"heading\s*(\d)?", s)
    name = f"Heading {m.group(1) or 1}" if m else {"title": "Title", "bullet": "List Bullet", "bullets": "List Bullet", "numbered": "List Number", "number": "List Number", "quote": "Quote", "paragraph": "Normal", "normal": "Normal", "text": "Normal"}.get(s)
    if name is None:
        name = next((st.name for st in d.styles if st.name.lower() == s), "Normal")
    return name


def docx_runs(p, text, o):
    """Writes text into a paragraph, turning **bold** and *italic* into real formatting."""
    from docx.shared import Pt

    for part in re.split(r"(\*\*[^*]+\*\*|\*[^*]+\*)", str(text)):
        if not part:
            continue
        bold = part.startswith("**") and part.endswith("**") and len(part) > 4
        italic = not bold and part.startswith("*") and part.endswith("*") and len(part) > 2
        r = p.add_run(part[2:-2] if bold else part[1:-1] if italic else part)
        if bold or o.get("bold"):
            r.bold = True
        if italic or o.get("italic"):
            r.italic = True
        if o.get("underline"):
            r.underline = True
        if o.get("size"):
            r.font.size = Pt(float(o["size"]))
        if o.get("color"):
            r.font.color.rgb = colour(o["color"])
        if o.get("font"):
            r.font.name = str(o["font"])
        if o.get("highlight"):
            from docx.enum.text import WD_COLOR_INDEX

            r.font.highlight_color = WD_COLOR_INDEX.YELLOW


def docx_par_format(p, o):
    from docx.shared import Pt

    if o.get("align") and str(o["align"]).lower() in ALIGN:
        p.alignment = ALIGN[str(o["align"]).lower()]
    if o.get("space_after") is not None:
        p.paragraph_format.space_after = Pt(float(o["space_after"]))
    if o.get("space_before") is not None:
        p.paragraph_format.space_before = Pt(float(o["space_before"]))
    if o.get("line_spacing") is not None:
        p.paragraph_format.line_spacing = float(o["line_spacing"])


def docx_anchor(d, o):
    """The paragraph named by "after" or "before", and which side of it new content goes."""
    for side in ("after", "before"):
        if o.get(side):
            for p in d.paragraphs:
                if str(o[side]) in p.text:
                    return p, side
            raise Problem(f'no paragraph contains "{o[side]}"')
    return None, None


def docx_new_paragraph(d, o, cursor):
    """A new empty paragraph: at the end, or next to the anchor. `cursor` keeps several in order."""
    from docx.oxml import OxmlElement
    from docx.text.paragraph import Paragraph

    anchor, side = cursor.get("anchor"), cursor.get("side")
    if anchor is None:
        return d.add_paragraph()
    el = OxmlElement("w:p")
    if side == "before":
        anchor._p.addprevious(el)
    else:
        anchor._p.addnext(el)
        cursor["anchor"] = Paragraph(el, anchor._parent)  # the next one goes after this one
    return Paragraph(el, anchor._parent)


def shade(cell, fill):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    cell._tc.get_or_add_tcPr().append(shd)


def add_page_number(p):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    r = p.add_run()
    for kind, text in (("begin", None), (None, "PAGE"), ("end", None)):
        if kind:
            el = OxmlElement("w:fldChar")
            el.set(qn("w:fldCharType"), kind)
        else:
            el = OxmlElement("w:instrText")
            el.set(qn("xml:space"), "preserve")
            el.text = text
        r._r.append(el)


def docx_replace(d, find, repl):
    """Replaces text in paragraphs and table cells. Formatting of the first run of a paragraph is kept."""
    count = 0

    def fix(p):
        nonlocal count
        if find in p.text:
            n = p.text.count(find)
            new = p.text.replace(find, repl)
            for r in p.runs[1:]:
                r.text = ""
            if p.runs:
                p.runs[0].text = new
            else:
                p.add_run(new)
            count += n

    for p in d.paragraphs:
        fix(p)
    for t in d.tables:
        for row in t.rows:
            for cell in row.cells:
                for p in cell.paragraphs:
                    fix(p)
    return count


def edit_docx(path, ops, out):
    import docx
    from docx.shared import Cm, Pt

    d = docx.Document(path) if path else docx.Document()
    notes = []
    for o in ops:
        op = str(o.get("op", "")).lower()
        anchor, side = docx_anchor(d, o) if op in ("append", "insert", "heading", "image", "table", "page_break", "list") else (None, None)
        cursor = {"anchor": anchor, "side": side}
        if op in ("append", "insert", "heading", "list"):
            style = docx_style_name(d, "heading " + str(o.get("level", 1)) if op == "heading" else o.get("style") or ("numbered" if op == "list" and o.get("numbered") else "bullet" if op == "list" else "paragraph"))
            lines = o.get("items") if op == "list" and isinstance(o.get("items"), list) else str(o.get("text", "")).split("\n")
            for line in lines:
                p = docx_new_paragraph(d, o, cursor)
                try:
                    p.style = d.styles[style]
                except KeyError:
                    pass
                docx_runs(p, line, o)
                docx_par_format(p, o)
            notes.append(f"added {len(lines)} {style.lower()} paragraph(s)")
        elif op == "image":
            if not o.get("path"):
                raise Problem("image needs a picture file")
            p = docx_new_paragraph(d, o, cursor)
            p.add_run().add_picture(o["path"], width=Cm(max(1.0, min(17.0, num(o, "width", 12)))))
            p.alignment = ALIGN.get(str(o.get("align", "center")).lower(), 1)
            if o.get("caption"):
                c = docx_new_paragraph(d, o, cursor)
                docx_runs(c, str(o["caption"]), {"italic": True, "size": 9})
                c.alignment = p.alignment
            notes.append("added a picture")
        elif op == "table":
            rows = [r for r in (o.get("rows") or []) if isinstance(r, list)]
            if not rows:
                raise Problem('table needs "rows": a list of rows, each a list of cells')
            t = d.add_table(rows=len(rows), cols=max(len(r) for r in rows))
            t.style = "Table Grid"
            for i, r in enumerate(rows):
                for j, v in enumerate(r):
                    cell = t.cell(i, j)
                    cell.text = ""
                    docx_runs(cell.paragraphs[0], str(v), {"bold": True} if o.get("header") and i == 0 else {})
                    if o.get("header") and i == 0:
                        shade(cell, hexcolour(o.get("header_color", "#D9E2F3")))
            for j, w in enumerate(o.get("widths") or []):
                for row in t.rows:
                    if j < len(row.cells):
                        row.cells[j].width = Cm(float(w))
            if o.get("align") and str(o["align"]).lower() in ALIGN:
                t.alignment = ALIGN[str(o["align"]).lower()]
            if anchor is not None:
                (anchor._p.addprevious if side == "before" else anchor._p.addnext)(t._tbl)
            notes.append(f"added a table of {len(rows)} rows")
        elif op == "page_break":
            from docx.enum.text import WD_BREAK

            docx_new_paragraph(d, o, cursor).add_run().add_break(WD_BREAK.PAGE)
            notes.append("added a page break")
        elif op == "replace":
            n = docx_replace(d, str(o.get("find", "")), str(o.get("with", "")))
            notes.append(f'replaced "{o.get("find")}" {n} time(s)')
        elif op == "format":
            hits = [p for p in d.paragraphs if p.text.strip() and (o.get("all") or str(o.get("containing", "\0")) in p.text)]
            for p in hits:
                if o.get("style"):
                    try:
                        p.style = d.styles[docx_style_name(d, o["style"])]
                    except KeyError:
                        pass
                docx_par_format(p, o)
                for r in p.runs:
                    for key in ("bold", "italic", "underline"):
                        if key in o:
                            setattr(r, key, bool(o[key]))
                    if o.get("size"):
                        r.font.size = Pt(float(o["size"]))
                    if o.get("color"):
                        r.font.color.rgb = colour(o["color"])
                    if o.get("font"):
                        r.font.name = str(o["font"])
                    if "highlight" in o:
                        from docx.enum.text import WD_COLOR_INDEX

                        r.font.highlight_color = WD_COLOR_INDEX.YELLOW if o["highlight"] else None
            notes.append(f"restyled {len(hits)} paragraph(s)")
        elif op == "delete":
            gone = [p for p in d.paragraphs if str(o.get("containing", "\0")) in p.text]
            for p in gone:
                p._element.getparent().remove(p._element)
            notes.append(f"removed {len(gone)} paragraph(s)")
        elif op == "set_style":
            name = docx_style_name(d, o.get("name", "Normal"))
            st = d.styles[name]
            if o.get("font"):
                st.font.name = str(o["font"])
            if o.get("size"):
                st.font.size = Pt(float(o["size"]))
            if o.get("color"):
                st.font.color.rgb = colour(o["color"])
            for key in ("bold", "italic"):
                if key in o:
                    setattr(st.font, key, bool(o[key]))
            if o.get("space_after") is not None:
                st.paragraph_format.space_after = Pt(float(o["space_after"]))
            if o.get("line_spacing") is not None:
                st.paragraph_format.line_spacing = float(o["line_spacing"])
            if o.get("align") and str(o["align"]).lower() in ALIGN:
                st.paragraph_format.alignment = ALIGN[str(o["align"]).lower()]
            notes.append(f'changed the style "{name}"')
        elif op == "margins":
            for s in d.sections:
                for side_name in ("top", "bottom", "left", "right"):
                    v = o.get(side_name, o.get("all"))
                    if v is not None:
                        setattr(s, f"{side_name}_margin", Cm(float(v)))
            notes.append("set the margins")
        elif op == "orientation":
            from docx.enum.section import WD_ORIENT

            for s in d.sections:
                wide = bool(o.get("landscape", True))
                if (s.page_width > s.page_height) != wide:
                    s.page_width, s.page_height = s.page_height, s.page_width
                s.orientation = WD_ORIENT.LANDSCAPE if wide else WD_ORIENT.PORTRAIT
            notes.append("set the page orientation")
        elif op in ("header", "footer", "page_numbers"):
            for s in d.sections:
                part = s.header if op == "header" else s.footer
                p = part.paragraphs[0] if part.paragraphs else part.add_paragraph()
                if op == "page_numbers":
                    add_page_number(p)
                    p.alignment = ALIGN.get(str(o.get("align", "center")).lower(), 1)
                else:
                    p.text = ""
                    docx_runs(p, str(o.get("text", "")), o)
                    docx_par_format(p, o)
            notes.append(f"set the {op.replace('_', ' ')}")
        else:
            raise Problem(f'a Word document has no step called "{o.get("op")}".\n{HELP["docx"]}')
    d.save(out)
    return notes


def edit_xlsx(path, ops, out):
    import openpyxl
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter

    wb = openpyxl.load_workbook(path) if path else openpyxl.Workbook()
    notes = []

    def sheet_of(o):
        name = o.get("sheet")
        if not name:
            return wb.active
        match = {n.lower(): n for n in wb.sheetnames}.get(str(name).lower())
        if not match:
            raise Problem(f'there is no sheet called "{name}". Sheets: {", ".join(wb.sheetnames)}')
        return wb[match]

    def cells_of(ws, rng):
        try:
            block = ws[str(rng).upper()]
        except Exception:  # noqa: BLE001
            raise Problem(f'"{rng}" is not a range; write it like A1:D1')
        if not isinstance(block, tuple):
            return [block]
        return [c for row in block for c in (row if isinstance(row, tuple) else (row,))]

    for o in ops:
        op = str(o.get("op", "")).lower()
        if op == "set":
            ws = sheet_of(o)
            cells = o.get("cells") or {str(o.get("cell", "")): o.get("value")}
            for ref, value in cells.items():
                if not re.fullmatch(r"[A-Za-z]{1,3}\d{1,7}", str(ref)):
                    raise Problem(f'"{ref}" is not a cell; write it like B7')
                ws[str(ref).upper()] = value
            notes.append(f'set {", ".join(str(k).upper() for k in cells)} in "{ws.title}"')
        elif op == "append_row":
            ws = sheet_of(o)
            for row in (o.get("rows") or [o.get("values") or []]):
                ws.append(list(row))
            notes.append(f'added row(s) to "{ws.title}"')
        elif op == "delete_rows":
            ws = sheet_of(o)
            ws.delete_rows(int(o.get("row", 1)), int(o.get("count", 1)))
            notes.append(f'deleted {int(o.get("count", 1))} row(s) from "{ws.title}"')
        elif op == "format":
            ws = sheet_of(o)
            cells = cells_of(ws, o.get("range", "A1"))
            thin = Side(style="thin", color="999999")
            for c in cells:
                f = c.font
                c.font = Font(name=o.get("font", f.name), size=float(o["size"]) if o.get("size") else f.size, bold=bool(o["bold"]) if "bold" in o else f.bold, italic=bool(o["italic"]) if "italic" in o else f.italic,
                              underline=("single" if o["underline"] else None) if "underline" in o else f.underline, color=hexcolour(o["color"]) if o.get("color") else f.color)
                if o.get("fill"):
                    c.fill = PatternFill("solid", fgColor=hexcolour(o["fill"]))
                if o.get("align") or o.get("valign") or "wrap" in o:
                    c.alignment = Alignment(horizontal=str(o["align"]).lower() if o.get("align") else c.alignment.horizontal, vertical={"middle": "center"}.get(str(o.get("valign", "")).lower(), o.get("valign")) if o.get("valign") else c.alignment.vertical,
                                            wrap_text=bool(o["wrap"]) if "wrap" in o else c.alignment.wrap_text)
                if o.get("number_format"):
                    c.number_format = str(o["number_format"])
                if o.get("border"):
                    c.border = Border(left=thin, right=thin, top=thin, bottom=thin)
            notes.append(f'formatted {o.get("range")} in "{ws.title}"')
        elif op == "width":
            ws = sheet_of(o)
            cols = o.get("columns") or {str(o.get("column", "A")): o.get("width", 15)}
            for col, w in cols.items():
                ws.column_dimensions[str(col).upper()].width = float(w)
            notes.append("set column widths")
        elif op == "autofit":
            ws = sheet_of(o)
            for col in ws.columns:
                longest = max((len(str(c.value)) for c in col if c.value is not None), default=0)
                ws.column_dimensions[get_column_letter(col[0].column)].width = max(8, min(60, longest + 2))
            notes.append(f'fitted the column widths of "{ws.title}"')
        elif op == "height":
            sheet_of(o).row_dimensions[int(o.get("row", 1))].height = float(o.get("height", 20))
            notes.append("set a row height")
        elif op in ("merge", "unmerge"):
            ws = sheet_of(o)
            (ws.merge_cells if op == "merge" else ws.unmerge_cells)(str(o.get("range", "")).upper())
            notes.append(f'{op}d {o.get("range")}')
        elif op == "freeze":
            sheet_of(o).freeze_panes = str(o.get("cell", "A2")).upper()
            notes.append(f'froze the panes at {o.get("cell", "A2")}')
        elif op == "filter":
            ws = sheet_of(o)
            ws.auto_filter.ref = str(o.get("range") or ws.dimensions).upper()
            notes.append("added filter buttons")
        elif op == "image":
            from openpyxl.drawing.image import Image as XImage

            if not o.get("path"):
                raise Problem("image needs a picture file")
            ws = sheet_of(o)
            pic = XImage(o["path"])
            if o.get("width"):
                k = float(o["width"]) / pic.width
                pic.width, pic.height = round(pic.width * k), round(pic.height * k)
            ws.add_image(pic, str(o.get("cell", "A1")).upper())
            notes.append(f'put a picture at {o.get("cell", "A1")}')
        elif op == "chart":
            from openpyxl.chart import BarChart, LineChart, PieChart, Reference, ScatterChart, Series

            ws = sheet_of(o)
            kind = str(o.get("type", "column")).lower()
            m = re.fullmatch(r"([A-Z]{1,3})(\d+):([A-Z]{1,3})(\d+)", str(o.get("data", "")).upper())
            if not m:
                raise Problem('chart needs "data": a range like A1:B6 (first column the labels, first row the series names)')
            from openpyxl.utils import column_index_from_string

            c1, r1, c2, r2 = column_index_from_string(m.group(1)), int(m.group(2)), column_index_from_string(m.group(3)), int(m.group(4))
            if c2 <= c1 or r2 <= r1:
                raise Problem("a chart needs at least two columns (labels, values) and two rows (names, values)")
            labels = Reference(ws, min_col=c1, min_row=r1 + 1, max_row=r2)
            if kind == "pie":
                chart = PieChart()
                chart.add_data(Reference(ws, min_col=c1 + 1, min_row=r1, max_row=r2), titles_from_data=True)
                chart.set_categories(labels)
            elif kind == "scatter":
                chart = ScatterChart()
                for col in range(c1 + 1, c2 + 1):
                    chart.series.append(Series(Reference(ws, min_col=col, min_row=r1, max_row=r2), labels, title_from_data=True))
            else:
                chart = LineChart() if kind == "line" else BarChart()
                if kind == "bar":
                    chart.type = "bar"
                chart.add_data(Reference(ws, min_col=c1 + 1, max_col=c2, min_row=r1, max_row=r2), titles_from_data=True)
                chart.set_categories(labels)
            chart.title = o.get("title")
            if kind != "pie":
                chart.x_axis.title, chart.y_axis.title = o.get("x_title"), o.get("y_title")
            chart.width, chart.height = float(o.get("width", 16)), float(o.get("height", 9))
            ws.add_chart(chart, str(o.get("cell") or f"{get_column_letter(c2 + 2)}{r1}").upper())
            notes.append(f"added a {kind} chart")
        elif op == "add_sheet":
            wb.create_sheet(str(o.get("name", "Sheet"))[:31])
            notes.append(f'added the sheet "{o.get("name")}"')
        elif op == "rename_sheet":
            sheet_of(o).title = str(o.get("name", "Sheet"))[:31]
            notes.append("renamed a sheet")
        elif op == "delete_sheet":
            if len(wb.sheetnames) < 2:
                raise Problem("a workbook needs at least one sheet")
            wb.remove(sheet_of(o))
            notes.append("deleted a sheet")
        else:
            raise Problem(f'an Excel workbook has no step called "{o.get("op")}".\n{HELP["xlsx"]}')
    wb.save(out)
    return notes


#            background  surface   text      muted     accent    accent 2  headings   body
THEMES = {
    "paper": ("FBF7F0", "FFFFFF", "2B2623", "7A716A", "C8553D", "2F5D62", "Georgia", "Segoe UI"),
    "midnight": ("0F172A", "1E293B", "F1F5F9", "94A3B8", "38BDF8", "F472B6", "Segoe UI Semibold", "Segoe UI"),
    "ocean": ("F3F8FB", "FFFFFF", "0B2A3C", "5B7686", "0E7C9B", "F2A541", "Segoe UI Semibold", "Segoe UI"),
    "forest": ("12241C", "1C3329", "EEF3EC", "A3B5A6", "9BD17A", "E9C46A", "Georgia", "Segoe UI"),
    "sunset": ("FFF5EC", "FFFFFF", "3A1F2B", "8A6A72", "E4572E", "7D3C98", "Georgia", "Segoe UI"),
    "grape": ("1B1530", "2A2147", "F3EEFF", "B3A7D1", "B794F6", "F6AD55", "Segoe UI Semibold", "Segoe UI"),
    "mono": ("FFFFFF", "F4F4F5", "111111", "6B7280", "111111", "E11D48", "Segoe UI Semibold", "Segoe UI"),
    "sand": ("F2EBDD", "FAF6EC", "3B332A", "857A6B", "B5651D", "3F6B5E", "Georgia", "Segoe UI"),
}
THEME_KEYS = ("background", "surface", "text", "muted", "accent", "accent2", "heading_font", "font")


def make_theme(o, base=None):
    name = str(o.get("name") or (base or {}).get("name") or "paper").lower().strip()
    if name not in THEMES:
        raise Problem(f'there is no theme called "{name}". Themes: {", ".join(THEMES)}')
    t = dict(base or {}) if base and not o.get("name") else {}
    for key, value in zip(THEME_KEYS, THEMES[name]):
        t.setdefault(key, value)
    t["name"] = name
    for key in THEME_KEYS[:6]:
        if o.get(key):
            t[key] = hexcolour(o[key])
    for key in THEME_KEYS[6:]:
        if o.get(key):
            t[key] = str(o[key])
    for key in ("footer", "page_numbers"):
        if key in o:
            t[key] = o[key]
    return t


def is_dark(hexvalue):
    r, g, b = (int(hexvalue[i : i + 2], 16) for i in (0, 2, 4))
    return (0.299 * r + 0.587 * g + 0.114 * b) < 140


def bold_parts(text):
    """ "a **b** c" -> [("a ", False), ("b", True), (" c", False)] """
    out = []
    for i, part in enumerate(re.split(r"\*\*(.+?)\*\*", str(text))):
        if part:
            out.append((part, i % 2 == 1))
    return out or [("", False)]


def edit_pptx(path, ops, out):
    import math

    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
    from pptx.oxml.ns import qn
    from pptx.util import Emu, Inches, Pt

    if path:
        prs = Presentation(path)
    else:
        prs = Presentation()
        prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)  # 16:9
    W, H = prs.slide_width, prs.slide_height
    notes = []
    # the look of the deck travels with the file, so slides added later match the ones already there
    T = None
    try:
        kept = prs.core_properties.comments or ""
        if kept.startswith("theme "):
            T = json.loads(kept[6:])
    except Exception:  # noqa: BLE001
        T = None
    T = make_theme(T) if T else make_theme({})

    def rgb(v):
        return RGBColor.from_string(hexcolour(v))

    def emu(x, y, w, h):
        return Emu(int(W * x / 100)), Emu(int(H * y / 100)), Emu(int(W * w / 100)), Emu(int(H * h / 100))

    def slide_of(o):
        n = int(o.get("slide", len(prs.slides)))
        if not 1 <= n <= len(prs.slides):
            raise Problem(f"there is no slide {n}: the presentation has {len(prs.slides)}")
        return prs.slides[n - 1]

    def block(s, x, y, w, h, fill=None, opacity=1.0, kind="rect", outline=None, radius=0.08):
        shape = {"rounded": MSO_SHAPE.ROUNDED_RECTANGLE, "oval": MSO_SHAPE.OVAL, "circle": MSO_SHAPE.OVAL}.get(kind, MSO_SHAPE.RECTANGLE)
        sh = s.shapes.add_shape(shape, *emu(x, y, w, h))
        sh.shadow.inherit = False
        if fill:
            sh.fill.solid()
            sh.fill.fore_color.rgb = rgb(fill)
            if opacity < 1:
                clr = sh._element.spPr.find(qn("a:solidFill")).find(qn("a:srgbClr"))
                clr.append(clr.makeelement(qn("a:alpha"), {"val": str(int(max(0.0, opacity) * 100000))}))
        else:
            sh.fill.background()
        if outline:
            sh.line.color.rgb = rgb(outline)
            sh.line.width = Pt(1.25)
        else:
            sh.line.fill.background()
        if kind == "rounded":
            sh.adjustments[0] = radius
        return sh

    def write(s, x, y, w, h, paras, valign="top"):
        """paras: [{text, size, color, bold, italic, font, align, after, spacing, bullet}]"""
        tb = s.shapes.add_textbox(*emu(x, y, w, h))
        tf = tb.text_frame
        tf.word_wrap = True
        tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
        tf.vertical_anchor = {"middle": MSO_ANCHOR.MIDDLE, "bottom": MSO_ANCHOR.BOTTOM}.get(valign, MSO_ANCHOR.TOP)
        first = True
        for para in paras:
            if not str(para.get("text", "")).strip():
                continue
            p = tf.paragraphs[0] if first else tf.add_paragraph()
            first = False
            p.alignment = {"center": PP_ALIGN.CENTER, "centre": PP_ALIGN.CENTER, "right": PP_ALIGN.RIGHT, "justify": PP_ALIGN.JUSTIFY}.get(str(para.get("align", "left")).lower(), PP_ALIGN.LEFT)
            p.space_after = Pt(para.get("after", 0))
            p.line_spacing = para.get("spacing", 1.12)
            parts = bold_parts(para["text"])
            if para.get("bullet"):
                parts = [("•  ", "bullet")] + parts
            for text, strong in parts:
                r = p.add_run()
                r.text = text
                f = r.font
                f.size = Pt(para.get("size", 20))
                f.name = para.get("font", T["font"])
                f.bold = bool(para.get("bold")) or strong is True
                f.italic = bool(para.get("italic"))
                f.color.rgb = rgb(T["accent"] if strong == "bullet" else para.get("color", T["text"]))
        return tb

    def fit(lines, size, w, h, floor=12, spacing=1.15, gap=0):
        """The largest size up to `size` at which the lines fit a box of w by h percent (an estimate)."""
        width_pt, height_pt = W / 12700 * w / 100, H / 12700 * h / 100
        lines = [str(line) for line in lines if str(line).strip()] or [""]
        while size > floor:
            per_line = max(6, width_pt / (size * 0.54))
            rows = sum(max(1, math.ceil(len(line) / per_line)) for line in lines)
            if rows * size * spacing + gap * (len(lines) - 1) <= height_pt:
                break
            size -= 1
        return size

    def picture(s, file, x, y, w, h=None, how="cover", rounded=False):
        if not file:
            raise Problem("that step needs a picture file")
        left, top, bw, bh = emu(x, y, w, h if h is not None else 10)
        if h is None:
            pic = s.shapes.add_picture(file, left, top, width=bw)
        else:
            pic = s.shapes.add_picture(file, left, top)
            iw, ih = pic.image.size
            box, img = bw / bh, iw / ih
            if str(how).lower() == "contain":
                pw, ph = (bw, int(bw / img)) if img > box else (int(bh * img), bh)
                pic.left, pic.top, pic.width, pic.height = left + (bw - pw) // 2, top + (bh - ph) // 2, pw, ph
            else:  # fill the frame, cutting what does not fit
                if img > box:
                    pic.crop_left = pic.crop_right = (1 - box / img) / 2
                else:
                    pic.crop_top = pic.crop_bottom = (1 - img / box) / 2
                pic.left, pic.top, pic.width, pic.height = left, top, bw, bh
        if rounded:
            pic.auto_shape_type = MSO_SHAPE.ROUNDED_RECTANGLE
            geom = pic._element.spPr.find(qn("a:prstGeom"))
            av = geom.find(qn("a:avLst"))
            if av is None:
                av = geom.makeelement(qn("a:avLst"), {})
                geom.append(av)
            for g in list(av):
                av.remove(g)
            av.append(av.makeelement(qn("a:gd"), {"name": "adj", "fmla": "val 4500"}))
        return pic

    def paint(s, colour):
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = rgb(colour)

    def heading(s, title, x=7, w=86, colour=None):
        """The accent bar and title at the top of a slide; returns where the body starts (percent)."""
        if not title:
            return 12
        block(s, x, 9, 5, 0.9, T["accent"])
        size = fit([title], 34, w, 15, floor=22)
        write(s, x, 11.5, w, 15, [{"text": title, "size": size, "bold": True, "font": T["heading_font"], "color": colour or T["text"], "spacing": 1.0}])
        return 29

    def body(o, size, w, h, colour=None):
        """Paragraphs for a text or bullets setting, sized to fit their box."""
        bullets = isinstance(o.get("bullets"), list)
        lines = [str(x) for x in o["bullets"]] if bullets else [x for x in str(o.get("text") or "").split("\n") if x.strip()]
        size = fit(lines, size, w - (3 if bullets else 0), h, floor=13, gap=10)
        return [{"text": line, "size": size, "bullet": bullets, "after": 10, "color": colour or T["text"]} for line in lines]

    def footer(s):
        if T.get("footer"):
            write(s, 7, 93.2, 60, 4, [{"text": str(T["footer"]), "size": 11, "color": T["muted"]}])
        if T.get("page_numbers"):
            write(s, 83, 93.2, 10, 4, [{"text": str(len(prs.slides)), "size": 11, "color": T["muted"], "align": "right"}])

    for o in ops:
        op = str(o.get("op", "")).lower()
        if op == "theme":
            T = make_theme(o, T)
            # kept small (file properties hold 255 characters): the theme's name and what differs from it
            packed = {"name": T["name"], **{k: (f"#{T[k]}" if k in THEME_KEYS[:6] else T[k]) for k, v in zip(THEME_KEYS, THEMES[T["name"]]) if T[k] != v}}
            if T.get("footer"):
                packed["footer"] = str(T["footer"])[:80]
            if T.get("page_numbers"):
                packed["page_numbers"] = True
            text = "theme " + json.dumps(packed, separators=(",", ":"))
            prs.core_properties.comments = text if len(text) <= 255 else "theme " + json.dumps({"name": T["name"]}, separators=(",", ":"))
            notes.append(f'theme "{T["name"]}"' + (" (slides made before it keep their look)" if len(prs.slides) else ""))
        elif op == "slide":
            given = str(o.get("layout") or "").lower().strip().replace("-", "_").replace(" ", "_")
            layout = {"title": "cover", "picture": "image", "photo": "image", "columns": "two_columns", "two_column": "two_columns", "end": "closing", "thanks": "closing", "numbers": "stats", "": ""}.get(given, given)
            if not layout:
                layout = "cards" if o.get("cards") else "stats" if o.get("stats") else "quote" if o.get("quote") else "two_columns" if o.get("left") or o.get("right") else "cover" if not len(prs.slides) and not (o.get("bullets") or o.get("text")) else "content"
            if layout not in ("cover", "section", "content", "image", "two_columns", "cards", "stats", "quote", "closing", "blank"):
                raise Problem(f'there is no slide layout called "{given}". Layouts: cover, section, content, image, two_columns, cards, stats, quote, closing, blank')
            s = prs.slides.add_slide(prs.slide_layouts[6])  # blank: everything is placed here, so it looks the same everywhere
            paint(s, o.get("background") or T["background"])
            pic, title = o.get("path"), str(o.get("title") or "")
            if layout in ("cover", "closing"):
                on_pic = bool(pic)
                if on_pic:
                    picture(s, pic, 0, 0, 100, 100)
                    block(s, 0, 0, 100, 100, "000000", 0.52)
                else:
                    block(s, 68, -28, 46, 82, T["accent"], 0.13, "oval")
                    block(s, 84, 58, 30, 54, T["accent2"], 0.10, "oval")
                fg, sub = ("FFFFFF", "E5E7EB") if on_pic else (T["text"], T["muted"])
                align = "center" if layout == "closing" else "left"
                block(s, 46.5 if align == "center" else 7, 27, 7, 1.1, T["accent"])
                size = fit([title], 54 if layout == "cover" else 46, 80, 30, floor=28, spacing=1.05)
                write(s, 10 if align == "center" else 7, 31, 80, 52, [
                    {"text": title, "size": size, "bold": True, "font": T["heading_font"], "color": fg, "align": align, "after": 16, "spacing": 1.02},
                    {"text": o.get("subtitle") or o.get("text") or "", "size": 22, "color": sub, "align": align, "spacing": 1.25},
                ])
            elif layout == "section":
                paint(s, o.get("background") or T["accent"])
                # white on a dark colour; on a light one, whichever of the theme's text and background is dark
                fg = "FFFFFF" if is_dark(hexcolour(o.get("background") or T["accent"])) else (T["text"] if is_dark(T["text"]) else T["background"])
                block(s, 70, -30, 50, 90, "FFFFFF", 0.10, "oval")
                write(s, 7, 20, 72, 60, [
                    {"text": str(o.get("kicker") or "").upper(), "size": 15, "bold": True, "color": fg, "after": 14},
                    {"text": title, "size": fit([title], 48, 72, 34, floor=28, spacing=1.05), "bold": True, "font": T["heading_font"], "color": fg, "after": 14, "spacing": 1.02},
                    {"text": o.get("subtitle") or o.get("text") or "", "size": 20, "color": fg},
                ], valign="middle")
            elif layout == "content":
                left_pic = str(o.get("image_side", "right")).lower() == "left"
                tx, tw = ((53, 40) if left_pic else (7, 42)) if pic else (7, 86)
                y = heading(s, title, tx, tw)
                write(s, tx, y, tw, 88 - y, body(o, 22 if pic else 24, tw, 88 - y))
                if pic:
                    picture(s, pic, 7 if left_pic else 53, 11, 40, 78, rounded=True)
                    if o.get("caption"):
                        write(s, 7 if left_pic else 53, 90, 40, 4, [{"text": str(o["caption"]), "size": 11, "color": T["muted"], "italic": True, "align": "center"}])
            elif layout == "image":
                if not pic:
                    raise Problem("an image slide needs its picture: image")
                picture(s, pic, 0, 0, 100, 100)
                cap = str(o.get("caption") or o.get("text") or "")
                if title or cap:
                    block(s, 0, 62, 100, 38, "000000", 0.58)
                    write(s, 7, 66, 86, 28, [
                        {"text": title, "size": fit([title], 36, 86, 13, floor=24), "bold": True, "font": T["heading_font"], "color": "FFFFFF", "after": 8, "spacing": 1.02},
                        {"text": cap, "size": fit([cap], 18, 86, 12, floor=13), "color": "E5E7EB", "spacing": 1.2},
                    ])
            elif layout == "two_columns":
                y = heading(s, title)
                block(s, 49.9, y + 1, 0.12, 86 - y, T["muted"], 0.45)
                for x, col in ((7, o.get("left")), (53, o.get("right"))):
                    col = col if isinstance(col, dict) else {"text": str(col or "")}
                    head = [{"text": str(col.get("heading") or ""), "size": 22, "bold": True, "color": T["accent"], "after": 10}]
                    write(s, x, y, 40, 88 - y, head + body(col, 20, 40, 80 - y))
            elif layout == "cards":
                y = heading(s, title)
                cards = [c for c in (o.get("cards") or []) if isinstance(c, dict)][:4]
                if len(cards) < 2:
                    raise Problem("a cards slide needs 2 to 4 cards: cards: [{heading, text, image}]")
                gap = 2.4
                cw, ch = (86 - gap * (len(cards) - 1)) / len(cards), 88 - y
                with_pics = any(c.get("path") for c in cards)
                for i, c in enumerate(cards):
                    cx = 7 + i * (cw + gap)
                    block(s, cx, y, cw, ch, T["surface"], kind="rounded", radius=0.045, outline=None if is_dark(T["background"]) else "E7E2DA")
                    ty = y + 3
                    if c.get("path"):
                        picture(s, c["path"], cx + 1.1, y + 2, cw - 2.2, ch * 0.44, rounded=True)
                    elif with_pics:
                        block(s, cx + 1.1, y + 2, cw - 2.2, ch * 0.44, T["accent"], 0.14, "rounded", radius=0.05)
                    if with_pics:
                        ty = y + 2 + ch * 0.44 + 3
                    room = y + ch - ty - 3
                    text = str(c.get("text") or "")
                    write(s, cx + 1.8, ty, cw - 3.6, room, [
                        {"text": str(c.get("heading") or ""), "size": fit([str(c.get("heading") or "")], 20, cw - 3.6, 9, floor=14), "bold": True, "font": T["heading_font"], "after": 8, "spacing": 1.05},
                        {"text": text, "size": fit([text], 16, cw - 3.6, room - 11, floor=11), "color": T["muted"] if not is_dark(T["background"]) else T["text"], "spacing": 1.2},
                    ])
            elif layout == "stats":
                y = heading(s, title)
                stats = [c for c in (o.get("stats") or []) if isinstance(c, dict)][:4]
                if len(stats) < 2:
                    raise Problem("a stats slide needs 2 to 4 stats: stats: [{value, label}]")
                gap = 2.4
                cw = (86 - gap * (len(stats) - 1)) / len(stats)
                top = y + (88 - y - 40) / 2
                for i, c in enumerate(stats):
                    cx = 7 + i * (cw + gap)
                    block(s, cx, top, cw, 40, T["surface"], kind="rounded", radius=0.07, outline=None if is_dark(T["background"]) else "E7E2DA")
                    value = str(c.get("value") or "")
                    one_line = int(min(56, max(20, (W / 12700 * (cw - 3) / 100) / (max(1, len(value)) * 0.66))))
                    write(s, cx + 1.5, top + 3, cw - 3, 34, [
                        {"text": value, "size": one_line, "bold": True, "font": T["heading_font"], "color": T["accent"], "align": "center", "after": 6, "spacing": 1.0},
                        {"text": str(c.get("label") or ""), "size": 16, "color": T["muted"], "align": "center", "spacing": 1.2},
                    ], valign="middle")
                if o.get("text"):
                    write(s, 7, top + 44, 86, 10, [{"text": str(o["text"]), "size": 16, "color": T["muted"], "align": "center"}])
            elif layout == "quote":
                quote = str(o.get("quote") or o.get("text") or title)
                write(s, 7, 6, 20, 30, [{"text": "“", "size": 150, "bold": True, "font": "Georgia", "color": T["accent"], "spacing": 0.9}])
                write(s, 12, 26, 76, 46, [{"text": quote, "size": fit([quote], 34, 76, 44, floor=18, spacing=1.25), "italic": True, "font": T["heading_font"], "spacing": 1.25}], valign="middle")
                if o.get("by"):
                    write(s, 12, 76, 76, 8, [{"text": f'— {o["by"]}', "size": 18, "color": T["muted"]}])
            if layout in ("content", "two_columns", "cards", "stats", "quote"):
                footer(s)
            if o.get("notes"):
                s.notes_slide.notes_text_frame.text = str(o["notes"])
            notes.append(f"added slide {len(prs.slides)} ({layout})")
        elif op == "text":
            s = slide_of(o)
            x, y, w, h = num(o, "x", 10), num(o, "y", 10), num(o, "w", 80), num(o, "h", 20)
            write(s, x, y, w, h, [
                {"text": line, "size": float(o.get("size", 20)), "bold": o.get("bold"), "italic": o.get("italic"), "font": o.get("font") or T["font"], "color": o.get("color") or T["text"], "align": o.get("align", "left"), "after": 6}
                for line in str(o.get("text", "")).split("\n")
            ], valign=str(o.get("valign", "top")).lower())
            notes.append("added a text box")
        elif op == "shape":
            kind = str(o.get("kind", "rect")).lower()
            h = num(o, "h", 0.4 if kind == "line" else 20)
            block(slide_of(o), num(o, "x", 10), num(o, "y", 10), num(o, "w", 20), h, o.get("fill") or T["accent"], float(o.get("opacity", 1)), "rect" if kind == "line" else kind, o.get("outline"))
            notes.append(f"added a {kind}")
        elif op == "image":
            if not o.get("path"):
                raise Problem("image needs a picture file")
            picture(slide_of(o), o["path"], num(o, "x", 10), num(o, "y", 20), num(o, "w", 50), num(o, "h", 0) or None, o.get("fit", "cover"), bool(o.get("rounded")))
            notes.append("added a picture")
        elif op == "background":
            s = slide_of(o)
            if o.get("path"):
                pic = picture(s, o["path"], 0, 0, 100, 100)
                tree = s.shapes._spTree
                tree.remove(pic._element)
                tree.insert(2, pic._element)  # behind everything else on the slide
            else:
                paint(s, o.get("color", "white"))
            notes.append("set a slide background")
        elif op == "replace":
            n = 0
            for s in prs.slides:
                for sh in s.shapes:
                    if sh.has_text_frame:
                        for p in sh.text_frame.paragraphs:
                            for r in p.runs:
                                if str(o.get("find", "\0")) in r.text:
                                    n += r.text.count(str(o["find"]))
                                    r.text = r.text.replace(str(o["find"]), str(o.get("with", "")))
            notes.append(f'replaced "{o.get("find")}" {n} time(s)')
        elif op in ("delete_slide", "move_slide"):
            n = int(o.get("slide", len(prs.slides)))
            ids = prs.slides._sldIdLst
            if not 1 <= n <= len(ids):
                raise Problem(f"there is no slide {n}: the presentation has {len(ids)}")
            el = ids[n - 1]
            ids.remove(el)
            if op == "move_slide":
                ids.insert(max(0, min(len(ids), int(o.get("to", 1)) - 1)), el)
            notes.append(f"{'moved' if op == 'move_slide' else 'deleted'} slide {n}")
        else:
            raise Problem(f'a presentation has no step called "{o.get("op")}".\n{HELP["pptx"]}')
    if not len(prs.slides):
        raise Problem("a presentation needs at least one slide: add one with a slide step")
    prs.save(out)
    return notes


def image_as_pdf(path, out):
    from PIL import Image

    img = open_image(path)
    flat = Image.new("RGB", img.size, (255, 255, 255))
    flat.paste(img, mask=img.getchannel("A") if img.mode == "RGBA" else None)
    flat.save(out, "PDF", resolution=150)
    return out


def edit_pdf(path, ops, out, scratch):
    import pypdfium2 as pdfium

    if not path:
        raise Problem("a PDF cannot be started from nothing here: build a Word document and convert it, or convert pictures to PDF")
    src = pdfium.PdfDocument(path)
    order, turns, extra, notes = list(range(len(src))), {}, [], []
    for o in ops:
        op = str(o.get("op", "")).lower()
        if op == "keep_pages":
            order = page_list(o.get("pages"), len(src))
            notes.append(f'kept pages {o.get("pages")}')
        elif op == "delete_pages":
            drop = set(page_list(o.get("pages"), len(src)))
            order = [p for p in order if p not in drop]
            notes.append(f'removed pages {o.get("pages")}')
        elif op == "rotate":
            for p in page_list(o.get("pages"), len(src)):
                turns[p] = (turns.get(p, 0) + int(num(o, "degrees", 90))) % 360
            notes.append(f'rotated pages {o.get("pages") or "all"} by {int(num(o, "degrees", 90))} degrees')
        elif op == "merge":
            extra += list(o.get("paths") or [])
            notes.append(f'appended {len(o.get("paths") or [])} more file(s)')
        else:
            raise Problem(f'a PDF has no step called "{o.get("op")}".\n{HELP["pdf"]}')
    if not order and not extra:
        raise Problem("that would leave the PDF with no pages")
    new = pdfium.PdfDocument.new()
    if order:
        new.import_pages(src, order)
    for i, p in enumerate(order):
        if turns.get(p):
            page = new[i]
            page.set_rotation((page.get_rotation() + turns[p]) % 360)
    for n, other in enumerate(extra):
        if os.path.splitext(other)[1].lower().lstrip(".") in IMAGE_EXT:
            other = image_as_pdf(other, f"{scratch}-merge{n}.pdf")  # a picture becomes a page
        new.import_pages(pdfium.PdfDocument(other))
    new.save(out)
    return notes


def doc_edit(req):
    path, ext, ops = req.get("src"), ext_of(req), [o for o in (req.get("ops") or []) if isinstance(o, dict)]
    kind = "docx" if ext == "docx" else "xlsx" if ext in ("xlsx", "xlsm") else "pptx" if ext == "pptx" else "pdf" if ext == "pdf" else "text" if (ext in TEXT_EXT or ext in ("html", "htm")) else None
    if kind is None:
        raise Problem(f"I can edit Word (.docx), Excel (.xlsx), PowerPoint (.pptx), PDF and text files, not .{ext or 'that'}")
    if any(str(o.get("op", "")).lower() == "help" for o in ops):
        return {"help": HELP[kind]}
    out = f'{req["out"]}.{ext}'
    if kind == "docx":
        notes = edit_docx(path, ops, out)
    elif kind == "xlsx":
        notes = edit_xlsx(path, ops, out)
    elif kind == "pptx":
        notes = edit_pptx(path, ops, out)
    elif kind == "pdf":
        notes = edit_pdf(path, ops, out, req["out"])
    else:
        text, notes = (read_text(path) if path else ""), []
        for o in ops:
            op = str(o.get("op", "")).lower()
            if op == "replace":
                n = text.count(str(o.get("find", "\0")))
                text = text.replace(str(o.get("find", "\0")), str(o.get("with", "")))
                notes.append(f'replaced "{o.get("find")}" {n} time(s)')
            elif op == "append":
                text = text + ("" if not text or text.endswith("\n") else "\n") + str(o.get("text", "")) + "\n"
                notes.append("added text at the end")
            elif op == "write":
                text = str(o.get("text", ""))
                notes.append("wrote the content")
            else:
                raise Problem(f'a text file has no step called "{o.get("op")}".\n{HELP["text"]}')
        with open(out, "w", encoding="utf-8", newline="") as f:
            f.write(text)
    return {"path": out, "notes": notes or ["saved as it was"]}


# ------------------------------------------------------------------ documents as web pages (printed to PDF by Chrome)

esc = htmllib.escape


def data_uri(blob, content_type="image/png"):
    return f"data:{content_type};base64,{base64.b64encode(blob).decode('ascii')}"


def docx_html(path):
    import docx
    from docx.oxml.ns import qn

    d = docx.Document(path)
    sec = d.sections[0]
    cm = lambda v: f"{(v or 0) / 360000:.2f}cm"  # noqa: E731
    normal = d.styles["Normal"].font
    base = f'font-family: "{normal.name or "Calibri"}", Calibri, Arial, sans-serif; font-size: {normal.size.pt if normal.size else 11}pt;'

    def font_css(f):
        css = []
        if f is None:
            return css
        if f.bold:
            css.append("font-weight:bold")
        if f.italic:
            css.append("font-style:italic")
        if f.underline:
            css.append("text-decoration:underline")
        if f.size:
            css.append(f"font-size:{f.size.pt}pt")
        if f.name:
            css.append(f'font-family:"{f.name}"')
        try:
            if f.color is not None and f.color.rgb is not None:
                css.append(f"color:#{f.color.rgb}")
        except Exception:  # noqa: BLE001
            pass
        if getattr(f, "highlight_color", None):
            css.append("background:#fff200")
        return css

    def run_html(r):
        out = ""
        for br in r._element.findall(qn("w:br")):
            if br.get(qn("w:type")) == "page":
                out += '<span style="display:block;page-break-after:always"></span>'
        for blip in r._element.findall(".//" + qn("a:blip")):
            part = d.part.related_parts.get(blip.get(qn("r:embed")))
            if part is None:
                continue
            extent = r._element.find(".//" + qn("wp:extent"))
            width = f' style="width:{int(extent.get("cx")) / 360000:.2f}cm"' if extent is not None else ""
            out += f'<img src="{data_uri(part.blob, part.content_type)}"{width}>'
        text = esc(r.text).replace("\n", "<br>").replace("\t", "&emsp;")
        css = font_css(r.font)
        return out + (f'<span style="{";".join(css)}">{text}</span>' if css and text else text)

    def par_html(p):
        style = p.style.name if p.style is not None else "Normal"
        low = style.lower()
        m = re.match(r"heading (\d)", low)
        tag = f"h{m.group(1)}" if m else "h1" if low == "title" else "li" if "list" in low else "blockquote" if "quote" in low else "p"
        css = font_css(p.style.font) if p.style is not None and tag == "p" else []
        align = p.alignment if p.alignment is not None else (p.style.paragraph_format.alignment if p.style is not None else None)
        if align is not None:
            css.append("text-align:" + {0: "left", 1: "center", 2: "right", 3: "justify"}.get(int(align), "left"))
        pf = p.paragraph_format
        if pf.space_after is not None:
            css.append(f"margin-bottom:{pf.space_after.pt}pt")
        if pf.space_before is not None:
            css.append(f"margin-top:{pf.space_before.pt}pt")
        if isinstance(pf.line_spacing, float):
            css.append(f"line-height:{pf.line_spacing * 1.2:.2f}")
        inner = "".join(run_html(r) for r in p.runs) or "&nbsp;"
        return tag, f'<{tag}{" class=title" if low == "title" else ""} style="{";".join(css)}">{inner}</{tag}>', ("ol" if "number" in low else "ul") if tag == "li" else None

    body, open_list = [], None
    for block in docx_blocks(d):
        if hasattr(block, "rows"):
            if open_list:
                body.append(f"</{open_list}>")
                open_list = None
            rows = []
            for row in block.rows:
                cells = []
                for c in row.cells:
                    shd = c._tc.find(".//" + qn("w:shd"))
                    fill = shd.get(qn("w:fill")) if shd is not None else None
                    cells.append(f'<td style="{"background:#" + fill if fill and fill != "auto" else ""}">{"".join(par_html(p)[1] for p in c.paragraphs)}</td>')
                rows.append("<tr>" + "".join(cells) + "</tr>")
            body.append("<table>" + "".join(rows) + "</table>")
            continue
        _tag, htm, lst = par_html(block)
        if lst != open_list:
            if open_list:
                body.append(f"</{open_list}>")
            if lst:
                body.append(f"<{lst}>")
            open_list = lst
        body.append(htm)
    if open_list:
        body.append(f"</{open_list}>")
    css = f"""@page {{ size: {cm(sec.page_width)} {cm(sec.page_height)}; margin: {cm(sec.top_margin)} {cm(sec.right_margin)} {cm(sec.bottom_margin)} {cm(sec.left_margin)}; }}
body {{ {base} line-height: 1.3; margin: 0; }}
p {{ margin: 0 0 8pt 0; }} h1 {{ font-size: 20pt; }} h2 {{ font-size: 16pt; }} h3 {{ font-size: 13pt; }} h1, h2, h3, h4 {{ margin: 12pt 0 6pt 0; page-break-after: avoid; }}
h1.title {{ font-size: 26pt; }} blockquote {{ margin: 6pt 24pt; font-style: italic; }}
table {{ border-collapse: collapse; width: 100%; margin: 6pt 0 10pt 0; }} td {{ border: 1px solid #777; padding: 3pt 5pt; vertical-align: top; }} td p {{ margin: 0; }}
img {{ max-width: 100%; }} ul, ol {{ margin: 0 0 8pt 0; }} li {{ margin: 0; }}"""
    return f"<!doctype html><html><head><meta charset=utf-8><style>{css}</style></head><body>{''.join(body)}</body></html>"


def docx_edges(path):
    """What a Word document prints at the top and bottom of every page: {header, footer, page_numbers}."""
    import docx

    d = docx.Document(path)
    sec = d.sections[0]
    text = lambda part: " ".join(p.text.strip() for p in part.paragraphs if p.text.strip())  # noqa: E731
    numbered = any("PAGE" in (el.text or "") for part in (sec.header, sec.footer) for el in part._element.iter() if el.tag.endswith("}instrText"))
    return {"header": text(sec.header), "footer": text(sec.footer), "page_numbers": numbered}


def xlsx_html(path):
    import datetime

    import openpyxl
    from openpyxl.utils import get_column_letter

    wb = openpyxl.load_workbook(path, data_only=True)
    parts = []
    for ws in wb.worksheets:
        if ws.max_row * ws.max_column > 60000:
            raise Problem(f'the sheet "{ws.title}" is too big to print')
        merged, covered = {}, set()
        for rng in ws.merged_cells.ranges:
            merged[(rng.min_row, rng.min_col)] = (rng.max_row - rng.min_row + 1, rng.max_col - rng.min_col + 1)
            covered |= {(r, c) for r in range(rng.min_row, rng.max_row + 1) for c in range(rng.min_col, rng.max_col + 1)} - {(rng.min_row, rng.min_col)}
        cols = "".join(f'<col style="width:{(ws.column_dimensions[get_column_letter(c)].width or 9) * 7 + 5:.0f}px">' for c in range(1, ws.max_column + 1))
        rows = []
        for row in ws.iter_rows():
            cells = []
            for c in row:
                if (c.row, c.column) in covered:
                    continue
                v = c.value
                if isinstance(v, float):
                    nf = c.number_format or ""
                    v = f"{v * 100:.0f}%" if "%" in nf else f"{v:,.2f}" if "0.00" in nf else f"{v:g}"
                elif isinstance(v, (datetime.datetime, datetime.date)):
                    v = v.strftime("%d/%m/%Y")
                css = []
                if c.font is not None:
                    if c.font.bold:
                        css.append("font-weight:bold")
                    if c.font.italic:
                        css.append("font-style:italic")
                    if c.font.color is not None and isinstance(c.font.color.rgb, str) and len(c.font.color.rgb) == 8:
                        css.append(f"color:#{c.font.color.rgb[2:]}")
                    if c.font.size:
                        css.append(f"font-size:{c.font.size}pt")
                if c.fill is not None and c.fill.fill_type == "solid" and isinstance(c.fill.fgColor.rgb, str) and len(c.fill.fgColor.rgb) == 8:
                    css.append(f"background:#{c.fill.fgColor.rgb[2:]}")
                horizontal = c.alignment.horizontal if c.alignment is not None else None
                css.append(f"text-align:{horizontal if horizontal in ('left', 'center', 'right') else 'right' if isinstance(c.value, (int, float)) else 'left'}")
                span = merged.get((c.row, c.column))
                cells.append(f'<td{f" rowspan={span[0]} colspan={span[1]}" if span else ""} style="{";".join(css)}">{"" if v is None else esc(str(v))}</td>')
            rows.append("<tr>" + "".join(cells) + "</tr>")
        parts.append(f"<h2>{esc(ws.title)}</h2><table><colgroup>{cols}</colgroup>{''.join(rows)}</table>")
    css = "@page { size: A4 landscape; margin: 1.2cm; } body { font: 10pt Calibri, Arial, sans-serif; margin: 0; } h2 { font-size: 13pt; margin: 0 0 6pt 0; } table { border-collapse: collapse; margin-bottom: 18pt; page-break-inside: auto; } td { border: 1px solid #b5b5b5; padding: 2pt 5pt; white-space: nowrap; } h2:not(:first-child) { page-break-before: always; }"
    return f"<!doctype html><html><head><meta charset=utf-8><style>{css}</style></head><body>{''.join(parts)}</body></html>"


def pptx_html(path):
    """Every slide as a page: shapes, pictures (with their cropping) and text where the file puts them."""
    from pptx import Presentation
    from pptx.oxml.ns import qn

    prs = Presentation(path)
    k = 1280 / prs.slide_width
    Hpx = round(prs.slide_height * k)
    px = lambda emu: f"{(emu or 0) * k:.1f}px"  # noqa: E731

    def fill_of(sh):
        try:
            if sh.fill.type != 1:
                return None
            c = str(sh.fill.fore_color.rgb)
            a = 1.0
            solid = sh._element.spPr.find(qn("a:solidFill"))
            alpha = solid[0].find(qn("a:alpha")) if solid is not None and len(solid) else None
            if alpha is not None:
                a = int(alpha.get("val")) / 100000
            return f"rgba({int(c[0:2], 16)},{int(c[2:4], 16)},{int(c[4:6], 16)},{a:.3f})"
        except Exception:  # noqa: BLE001
            return None

    def corners(sh):
        try:
            geom = sh._element.spPr.find(qn("a:prstGeom"))
            kind = geom.get("prst") if geom is not None else "rect"
            if kind == "ellipse":
                return "border-radius:50%;"
            if kind == "roundRect":
                adj = 16667
                gd = geom.find(qn("a:avLst") + "/" + qn("a:gd"))
                if gd is not None and gd.get("fmla", "").startswith("val "):
                    adj = int(gd.get("fmla")[4:])
                return f"border-radius:{min(sh.width, sh.height) * k * adj / 100000:.1f}px;"
        except Exception:  # noqa: BLE001
            pass
        return ""

    def text_of(sh, title=False):
        tf = sh.text_frame
        if not tf.text.strip():
            return ""
        paras = []
        for p in tf.paragraphs:
            runs = []
            for r in p.runs:
                f = r.font
                css = [f"font-size:{(f.size.pt if f.size else (40 if title else 18)) * 1.3333:.1f}px"]
                if f.name:
                    css.append(f"font-family:'{f.name}','Segoe UI',Calibri,Arial,sans-serif")
                if f.bold or (title and f.bold is None):
                    css.append("font-weight:bold")
                if f.italic:
                    css.append("font-style:italic")
                try:
                    if f.color is not None and f.color.type is not None and f.color.rgb is not None:
                        css.append(f"color:#{f.color.rgb}")
                except Exception:  # noqa: BLE001
                    pass
                runs.append(f'<span style="{";".join(css)}">{esc(r.text)}</span>')
            align = {1: "left", 2: "center", 3: "right", 4: "justify"}.get(int(p.alignment) if p.alignment is not None else 0, "center" if title else "left")
            after = p.space_after.pt if p.space_after is not None else 0
            spacing = p.line_spacing if isinstance(p.line_spacing, float) else 1.2
            paras.append(f'<div style="text-align:{align};line-height:{spacing * 1.08:.2f};margin:0 0 {after * 1.3333:.1f}px {(p.level or 0) * 28}px;white-space:pre-wrap">{"".join(runs) or "&nbsp;"}</div>')
        try:
            anchor = int(tf.vertical_anchor) if tf.vertical_anchor is not None else (1 if sh.shape_type == 17 else 3)
        except Exception:  # noqa: BLE001
            anchor = 1
        just = {3: "center", 4: "flex-end"}.get(anchor, "flex-start")
        pad = f"{px(tf.margin_top)} {px(tf.margin_right)} {px(tf.margin_bottom)} {px(tf.margin_left)}"
        return f'<div style="position:absolute;inset:0;display:flex;flex-direction:column;justify-content:{just};padding:{pad};box-sizing:border-box">{"".join(paras)}</div>'

    slides = []
    for slide in prs.slides:
        bg = "#ffffff"
        try:
            if slide.background.fill.type == 1:
                bg = f"#{slide.background.fill.fore_color.rgb}"
        except Exception:  # noqa: BLE001
            pass
        items = []
        for sh in slide.shapes:
            try:
                pos = f"position:absolute;left:{px(sh.left)};top:{px(sh.top)};width:{px(sh.width)};height:{px(sh.height)};"
                if sh.shape_type == 13:
                    cl, cr, ct, cb = sh.crop_left, sh.crop_right, sh.crop_top, sh.crop_bottom
                    fw, fh = 1 / max(0.01, 1 - cl - cr), 1 / max(0.01, 1 - ct - cb)
                    img = f'<img style="position:absolute;left:{-cl * fw * 100:.3f}%;top:{-ct * fh * 100:.3f}%;width:{fw * 100:.3f}%;height:{fh * 100:.3f}%" src="{data_uri(sh.image.blob, sh.image.content_type)}">'
                    items.append(f'<div style="{pos}overflow:hidden;{corners(sh)}">{img}</div>')
                    continue
                title = sh.is_placeholder and sh.placeholder_format.type in (1, 3)
                fill = fill_of(sh)
                line = ""
                try:
                    if sh.line.fill.type == 1:
                        line = f"border:{max(1.0, (sh.line.width or 12700) * k):.1f}px solid #{sh.line.color.rgb};box-sizing:border-box;"
                except Exception:  # noqa: BLE001
                    pass
                inner = text_of(sh, title) if sh.has_text_frame else ""
                if fill or line or inner:
                    items.append(f'<div style="{pos}{f"background:{fill};" if fill else ""}{line}{corners(sh)}">{inner}</div>')
            except Exception:  # noqa: BLE001
                continue  # a kind of shape this cannot draw
        slides.append(f'<div class="slide" style="background:{bg}">{"".join(items)}</div>')
    css = f"@page {{ size: 1280px {Hpx}px; margin: 0; }} body {{ margin: 0; font-family: 'Segoe UI', Calibri, Arial, sans-serif; color: #111; }} .slide {{ position: relative; width: 1280px; height: {Hpx}px; overflow: hidden; page-break-after: always; }}"
    return f"<!doctype html><html><head><meta charset=utf-8><style>{css}</style></head><body>{''.join(slides)}</body></html>"


PAGE_CSS = "@page { size: A4; margin: 2cm; } body { font: 11pt Calibri, Arial, sans-serif; line-height: 1.4; margin: 0; } pre, code { font: 9.5pt Consolas, monospace; white-space: pre-wrap; } table { border-collapse: collapse; } td, th { border: 1px solid #999; padding: 3pt 6pt; } img { max-width: 100%; } h1, h2, h3 { page-break-after: avoid; }"


def with_fonts(page, fonts_dir):
    """Puts the fetched fonts a page names inside it, so the PDF printed from it carries them."""
    if not fonts_dir or not os.path.isdir(fonts_dir):
        return page
    faces, low = [], page.lower()
    for slug in os.listdir(fonts_dir):
        folder = os.path.join(fonts_dir, slug)
        try:
            with open(os.path.join(folder, "family.txt"), encoding="utf-8") as f:
                family = f.read().strip()
        except OSError:
            continue
        if not family or family.lower() not in low:
            continue
        for name in os.listdir(folder):
            m = re.fullmatch(r"(normal|italic)-(\d+)\.(woff2?|ttf)", name)
            if not m:
                continue
            with open(os.path.join(folder, name), "rb") as f:
                blob = base64.b64encode(f.read()).decode()
            kind = "truetype" if m.group(3) == "ttf" else m.group(3)
            faces.append(f"@font-face{{font-family:'{family}';font-style:{m.group(1)};font-weight:{m.group(2)};src:url(data:font/{m.group(3)};base64,{blob}) format('{kind}')}}")
    if not faces:
        return page
    css = "".join(faces)
    return page.replace("<style>", "<style>" + css, 1) if "<style>" in page else page.replace("<head>", f"<head><style>{css}</style>", 1)


def to_html(req):
    """Turns a document into one self-contained web page, which Chrome then prints to PDF."""
    path, ext = req["src"], ext_of(req)
    if ext == "docx":
        page = docx_html(path)
    elif ext in ("xlsx", "xlsm"):
        page = xlsx_html(path)
    elif ext == "pptx":
        page = pptx_html(path)
    elif ext == "md":
        import markdown

        page = f"<!doctype html><html><head><meta charset=utf-8><style>{PAGE_CSS}</style></head><body>{markdown.markdown(read_text(path), extensions=['tables', 'fenced_code'])}</body></html>"
    elif ext in ("csv", "tsv"):
        import csv

        text = read_text(path)
        delim = "\t" if ext == "tsv" else (";" if text[:2000].count(";") > text[:2000].count(",") else ",")
        rows = "".join("<tr>" + "".join(f"<td>{esc(v)}</td>" for v in row) + "</tr>" for row in csv.reader(io.StringIO(text), delimiter=delim))
        page = f"<!doctype html><html><head><meta charset=utf-8><style>{PAGE_CSS} @page {{ size: A4 landscape; margin: 1.2cm; }}</style></head><body><table>{rows}</table></body></html>"
    elif ext in ("html", "htm"):
        page = read_text(path)
    elif ext in TEXT_EXT or ext == "odt":
        text = odt_text(path) if ext == "odt" else read_text(path)
        page = f"<!doctype html><html><head><meta charset=utf-8><style>{PAGE_CSS}</style></head><body><pre>{esc(text)}</pre></body></html>"
    else:
        raise Problem(f"I do not have a way to lay out a .{ext or 'file'} as pages")
    page = with_fonts(page, req.get("fonts"))
    out = f'{req["out"]}.html'
    with open(out, "w", encoding="utf-8") as f:
        f.write(page)
    return {"path": out, **(docx_edges(path) if ext == "docx" else {})}


# ------------------------------------------------------------------ conversion

PICTURE_OUT = {"png": "PNG", "jpg": "JPEG", "webp": "WEBP", "gif": "GIF", "bmp": "BMP", "ico": "ICO", "icns": "ICNS", "tiff": "TIFF", "tga": "TGA", "avif": "AVIF", "jp2": "JPEG2000", "qoi": "QOI", "pdf": "PDF", "apng": "PNG"}


def convert(req):
    from PIL import Image

    path, ext, to = req["src"], ext_of(req), str(req["to"]).lower().lstrip(".")
    to = {"jpeg": "jpg", "tif": "tiff", "text": "txt", "excel": "xlsx", "word": "docx"}.get(to, to)
    base = req["out"]
    more = [p for p in (req.get("more") or [])]
    one = lambda p: {"paths": [p]}  # noqa: E731

    if ext in IMAGE_EXT or more:
        if to not in PICTURE_OUT:
            raise Problem(f'a picture can become {", ".join(sorted(PICTURE_OUT))}, not {to}')
        out = f"{base}.{to}"
        paths = [path] + more
        if len(paths) > 1:
            # several pictures become one file: the frames of an animation, or the pages of a PDF
            if to not in ("gif", "webp", "apng", "pdf", "tiff"):
                raise Problem("several pictures together can become a gif, webp or apng animation, or a pdf (one page each)")
            imgs = [open_image(p) for p in paths]
            if to == "pdf":
                flat = [Image.alpha_composite(Image.new("RGBA", i.size, (255, 255, 255, 255)), i.convert("RGBA")).convert("RGB") for i in imgs]
                flat[0].save(out, "PDF", save_all=True, append_images=flat[1:], resolution=150)
                return one(out)
            k = min(1.0, ANIM_SIDE / max(imgs[0].size))
            size = (round(imgs[0].width * k), round(imgs[0].height * k))
            frames = [i.convert("RGBA").resize(size, Image.LANCZOS) for i in imgs]
            ms = max(20, int(float(req.get("frame_ms") or 500)))
            if to == "tiff":
                frames[0].save(out, "TIFF", save_all=True, append_images=frames[1:])
            elif to == "apng":
                out = f"{base}.png"
                frames[0].save(out, "PNG", save_all=True, append_images=frames[1:], duration=ms, loop=0)
            else:
                save_animation(frames, [ms] * len(frames), 0, out, to)
            return {"paths": [out], "note": f"{len(frames)} frames, {ms} ms each"}
        src = Image.open(path)
        if getattr(src, "is_animated", False) and to in ("gif", "webp", "apng"):
            if to == "apng":
                out = f"{base}.png"
            src.save(out, save_all=True)
            return one(out)
        img = open_image(path)
        if to in ("jpg", "bmp", "pdf", "jp2"):
            flat = Image.new("RGB", img.size, (255, 255, 255))
            flat.paste(img, mask=img.getchannel("A") if img.mode == "RGBA" else None)
            img = flat
        if to in ("ico", "icns"):
            img = img.convert("RGBA")
            side = max(img.size)
            square = Image.new("RGBA", (side, side), (0, 0, 0, 0))
            square.paste(img, ((side - img.width) // 2, (side - img.height) // 2))
            img = square.resize((256, 256) if to == "ico" else (512, 512), Image.LANCZOS)
        if to == "apng":
            out = f"{base}.png"
        img.save(out, PICTURE_OUT[to], **({"quality": 92} if to in ("jpg", "webp", "avif") else {}))
        return one(out)
    if ext == "pdf":
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(path)
        texts = lambda: [pdf[p].get_textpage().get_text_range().strip() for p in range(len(pdf))]  # noqa: E731
        if to in ("txt", "md"):
            out = f"{base}.{to}"
            with open(out, "w", encoding="utf-8") as f:
                f.write("\n\n".join(texts()))
            return one(out)
        if to == "docx":
            import docx

            d = docx.Document()
            for i, page in enumerate(texts()):
                if i:
                    d.add_page_break()
                for line in page.split("\n"):
                    if line.strip():
                        d.add_paragraph(line.strip())
            out = f"{base}.docx"
            d.save(out)
            return {"paths": [out], "note": "the words only: a PDF does not keep its layout as something Word can rebuild"}
        if to in ("png", "jpg", "webp"):
            pages = page_list(req.get("pages"), len(pdf))[:8]
            paths = []
            for p in pages:
                out = f"{base}-page{p + 1}.{to}"
                pdf[p].render(scale=2).to_pil().convert("RGB").save(out, PICTURE_OUT[to], **({"quality": 90} if to != "png" else {}))
                paths.append(out)
            return {"paths": paths, "note": f"the PDF has {len(pdf)} pages; converted {len(paths)}" if len(pdf) > len(paths) else ""}
        raise Problem("a PDF can become txt, docx (its words) or pictures of its pages (png, jpg, webp)")
    if ext == "docx" and to in ("txt", "md"):
        out = f"{base}.{to}"
        with open(out, "w", encoding="utf-8") as f:
            f.write(docx_text(path))
        return one(out)
    if ext in ("xlsx", "xlsm") and to in ("csv", "tsv", "txt", "json"):
        import csv

        import openpyxl

        wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
        ws = wb[req["sheet"]] if req.get("sheet") in wb.sheetnames else wb[wb.sheetnames[0]]
        out = f"{base}.{to}"
        rows = [["" if v is None else v for v in row] for row in ws.iter_rows(values_only=True)]
        if to == "json":
            head = [str(h) for h in rows[0]] if rows else []
            with open(out, "w", encoding="utf-8") as f:
                json.dump([dict(zip(head, r)) for r in rows[1:]], f, ensure_ascii=False, indent=2, default=str)
        else:
            with open(out, "w", encoding="utf-8-sig", newline="") as f:
                csv.writer(f, delimiter="\t" if to != "csv" else ",").writerows(rows)
        return {"paths": [out], "note": f'sheet "{ws.title}"' + (f'; the workbook has {len(wb.sheetnames)} sheets' if len(wb.sheetnames) > 1 else "")}
    if ext in ("csv", "tsv", "json") and to == "xlsx":
        import csv

        import openpyxl

        wb = openpyxl.Workbook()
        text = read_text(path)
        if ext == "json":
            data = json.loads(text)
            if not isinstance(data, list) or not data or not isinstance(data[0], dict):
                raise Problem("that JSON is not a list of records, so it has no obvious table shape")
            keys = list(dict.fromkeys(k for row in data if isinstance(row, dict) for k in row))
            wb.active.append(keys)
            for row in data:
                wb.active.append([row.get(k) if not isinstance(row.get(k), (dict, list)) else json.dumps(row.get(k), ensure_ascii=False) for k in keys])
        else:
            delim = "\t" if ext == "tsv" else (";" if text[:2000].count(";") > text[:2000].count(",") else ",")
            for row in csv.reader(io.StringIO(text), delimiter=delim):
                wb.active.append([float(v) if re.fullmatch(r"-?\d+(\.\d+)?", v.strip()) and not (len(v.strip()) > 1 and v.strip()[0] == "0" and "." not in v) else v for v in row])
        out = f"{base}.xlsx"
        wb.save(out)
        return one(out)
    if ext == "pptx" and to in ("txt", "md"):
        out = f"{base}.{to}"
        with open(out, "w", encoding="utf-8") as f:
            f.write(pptx_text(path))
        return one(out)
    if ext == "odt" and to in ("txt", "md", "docx"):
        text = odt_text(path)
        out = f"{base}.{to}"
        if to == "docx":
            import docx

            d = docx.Document()
            for line in text.split("\n"):
                d.add_paragraph(line)
            d.save(out)
        else:
            with open(out, "w", encoding="utf-8") as f:
                f.write(text)
        return one(out)
    if ext in ("txt", "md") and to == "docx":
        import docx

        d = docx.Document()
        for line in read_text(path).split("\n"):
            m = re.match(r"(#{1,4})\s+(.*)", line)
            if m:
                d.add_heading(m.group(2), level=len(m.group(1)))
            elif re.match(r"\s*[-*]\s+", line):
                docx_runs(d.add_paragraph(style="List Bullet"), re.sub(r"^\s*[-*]\s+", "", line), {})
            elif re.match(r"\s*\d+[.)]\s+", line):
                docx_runs(d.add_paragraph(style="List Number"), re.sub(r"^\s*\d+[.)]\s+", "", line), {})
            elif line.strip():
                docx_runs(d.add_paragraph(), line, {})
        out = f"{base}.docx"
        d.save(out)
        return one(out)
    if ext == "md" and to in ("html", "htm"):
        import markdown

        out = f"{base}.html"
        with open(out, "w", encoding="utf-8") as f:
            f.write(f"<!doctype html><html><head><meta charset=utf-8></head><body>{markdown.markdown(read_text(path), extensions=['tables', 'fenced_code'])}</body></html>")
        return one(out)
    if ext in ("docx", "xlsx", "xlsm", "pptx") and to in ("html", "htm"):
        return {"paths": [to_html(req)["path"]]}
    if ext in ("html", "htm") and to in ("txt", "md"):
        from bs4 import BeautifulSoup

        out = f"{base}.{to}"
        with open(out, "w", encoding="utf-8") as f:
            f.write(BeautifulSoup(read_text(path), "lxml").get_text("\n", strip=True))
        return one(out)
    if ext in TEXT_EXT and to in TEXT_EXT:
        out = f"{base}.{to}"
        with open(out, "w", encoding="utf-8", newline="") as f:
            f.write(read_text(path))
        return one(out)
    raise Problem(f"I do not have a way to turn .{ext or 'that file'} into .{to}")


def picture_ready(req):
    """A picture in a form every kind of document accepts: a plain JPEG (PNG when it has transparency), not huge."""
    img = open_image(req["src"])
    side = int(req.get("max_side", 1920))
    if max(img.size) > side:
        k = side / max(img.size)
        img = img.resize((round(img.width * k), round(img.height * k)))
    if img.mode == "RGBA" and img.getchannel("A").getextrema()[0] < 255:
        out = f'{req["out"]}.png'
        img.save(out, "PNG", optimize=True)
    else:
        out = f'{req["out"]}.jpg'
        img.convert("RGB").save(out, "JPEG", quality=85, optimize=True)
    return {"path": out, "width": img.width, "height": img.height}


OPS = {"image_edit": image_edit, "doc_read": doc_read, "doc_edit": doc_edit, "convert": convert, "to_html": to_html, "picture_ready": picture_ready}


def main():
    try:
        with open(sys.argv[1], encoding="utf-8") as f:
            req = json.load(f)
        result = {"ok": True, **OPS[req["op"]](req)}
    except Problem as e:
        result = {"ok": False, "error": str(e)}
    except Exception as e:  # noqa: BLE001
        result = {"ok": False, "error": f"{type(e).__name__}: {e}"}
    sys.stdout.write("\n" + json.dumps(result) + "\n")


if __name__ == "__main__":
    main()
