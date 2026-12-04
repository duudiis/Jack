"""Splits mixed Portuguese/English text into language spans, so one voice can speak both.

A span is (lang, text) with lang in {"pt", "en"}. Sources of truth, strongest first:
  1. inline tags written by the model:  vamos <en>lock in</en> hoje
  2. the group lexicon (term -> lang, optional respelling in "say")
  3. spelling cues and runs of function words of the other language
Everything else takes the base language of the sentence.
"""
import re
import unicodedata

PT_WORDS = set("""
a o as os um uma uns umas de do da dos das em no na nos nas por pelo pela pelos pelas para pra pro com sem sob sobre
entre até desde e ou mas porém que se como quando onde porque pois já ainda também só muito muita muitos muitas pouco
mais menos bem mal sim não nem eu tu você vocês ele ela eles elas nós a gente me te lhe nos meu minha meus minhas teu
tua seu sua seus suas nosso nossa dele dela isso isto aquilo esse essa este esta aquele aquela aqui ali lá aí agora
hoje ontem amanhã depois antes sempre nunca talvez então tipo cara mano véi velho né tá tô tava tão vai vou vamos vamo
foi fui era é são sou está estão estou estava ser estar ter tem tenho tinha tem têm fazer faz fiz feito pode posso
quer quero queria sabe sei acho achei disse falou fala falar ver vi olha vem vir dar deu coisa gente dia vez tudo
nada alguém ninguém cada outro outra mesmo mesma qual quem quanto quanta todo toda todos todas bora beleza valeu
obrigado obrigada desculpa calma pera peraí nossa caramba mano demais legal massa bizarro
""".split())

EN_WORDS = set("""
the a an of in on at to for from with without by about into over under between until since and or but so because if
when where while that this these those there here now then today yesterday tomorrow always never maybe just very much
many more less well yes no not i you he she it we they me him her us them my your his its our their mine yours is are
am was were be been being have has had do does did done can could will would should shall may might must get got go
going went come came see saw look say said tell told know knew think thought want need like make made take took give
gave thing things people guy guys dude bro man day time way what who which how why all some any every each other same
really actually literally right okay ok yeah yep nope thanks thank sorry please wait let let's gonna wanna gotta
what's that's it's i'm you're don't doesn't didn't can't won't isn't aren't up out off down back good bad nice
cool game games play playing win lose team kill push rush clutch carry lock lag skill noob try hard chill vibe mood
bro bruh shit fuck damn lol wtf omg gg easy stream streaming update server queue rank ranked match round
""".split())

EN_ONLY = EN_WORDS - PT_WORDS
PT_ONLY = PT_WORDS - EN_WORDS

TAG_RE = re.compile(r"<(en|pt)>(.*?)</\1>", re.S | re.I)
TOKEN_RE = re.compile(r"[^\W\d_]+(?:['’\-][^\W\d_]+)*|\d+(?:[.,]\d+)*|[^\w]+|_+", re.U)
URL_RE = re.compile(r"https?://\S+|www\.\S+", re.I)
MD_RE = re.compile(r"[*_`#~|]+")
PT_CHARS = set("ãõáéíóúâêôàç")
EN_CUES = re.compile(r"(w|k|y|th|sh|ck|ee|oo|gh|ph|wh)", re.I)
EN_ENDINGS = ("ing", "tion", "ght", "ness", "ly", "ed")
PT_CUES = re.compile(r"(nh|lh|ão|ões|ção|qu[ei])", re.I)
PT_ENDINGS = ("mente", "inho", "inha", "ção", "ções", "ando", "endo", "indo", "ar", "er", "ir", "ou", "ei")


def clean(text):
    """Text as it should be spoken: no markdown, no links, no emoji, single spaces."""
    text = URL_RE.sub(" link ", text)
    text = re.sub(r"(?<![\w])[Ôô](?![\w])", "ou", text)
    # keep our own language tags, drop any other markup characters
    text = MD_RE.sub(" ", text)
    out = []
    for ch in text:
        cat = unicodedata.category(ch)
        if cat in ("So", "Sk", "Cs", "Co", "Cn") or ch in "‍️":
            continue
        out.append(ch)
    return re.sub(r"\s+", " ", "".join(out)).strip()


def is_word(tok):
    return bool(tok) and (tok[0].isalpha())


def base_language(text, hint=None):
    """Which language most of this text is in."""
    pt = en = 0
    for tok in TOKEN_RE.findall(text.lower()):
        if not is_word(tok):
            continue
        if any(c in PT_CHARS for c in tok):
            pt += 2
        if tok in PT_ONLY:
            pt += 1
        elif tok in EN_ONLY:
            en += 1
    if pt == en:
        return hint if hint in ("pt", "en") else "pt"
    return "pt" if pt > en else "en"


def word_language(tok, base):
    """Language of one word inside a sentence whose base language is known, or None to keep base."""
    low = tok.lower()
    if any(c in PT_CHARS for c in low):
        return "pt"
    if base == "pt":
        if low in PT_WORDS:
            return None
        if low in EN_ONLY:
            return "en"
        if len(low) >= 4 and not PT_CUES.search(low) and (EN_CUES.search(low) or low.endswith(EN_ENDINGS[:3])):
            return "en"
        return None
    if low in EN_WORDS:
        return None
    if low in PT_ONLY and len(low) > 2:
        return "pt"
    if len(low) >= 5 and (PT_CUES.search(low) or low.endswith(PT_ENDINGS[:6])) and not EN_CUES.search(low):
        return "pt"
    return None


def apply_lexicon(text, lexicon):
    """Wraps known group terms in their language tag, using the respelling if one is given."""
    if not lexicon:
        return text
    terms = sorted((t for t in lexicon if t and lexicon[t].get("lang") in ("pt", "en")), key=len, reverse=True)
    if not terms:
        return text
    # leave already-tagged spans alone
    parts, pos = [], 0
    for m in TAG_RE.finditer(text):
        parts.append((False, text[pos:m.start()]))
        parts.append((True, m.group(0)))
        pos = m.end()
    parts.append((False, text[pos:]))
    pattern = re.compile(r"(?<![\w])(" + "|".join(re.escape(t) for t in terms) + r")(?![\w])", re.I | re.U)

    def repl(m):
        entry = lexicon.get(m.group(1).lower()) or next(
            (lexicon[t] for t in terms if t.lower() == m.group(1).lower()), None)
        if not entry:
            return m.group(0)
        spoken = entry.get("say") or m.group(1)
        return f"<{entry['lang']}>{spoken}</{entry['lang']}>"

    return "".join(p if tagged else pattern.sub(repl, p) for tagged, p in parts)


def spans(text, lexicon=None, hint=None):
    """Returns [(lang, text), ...] covering the whole cleaned text, plus the base language."""
    text = apply_lexicon(clean(text), lexicon)
    untagged = TAG_RE.sub(" ", text)
    base = base_language(untagged, hint)
    out = []

    def push(lang, piece):
        if not piece:
            return
        if out and out[-1][0] == lang:
            out[-1] = (lang, out[-1][1] + piece)
        else:
            out.append((lang, piece))

    def free(segment):
        toks = TOKEN_RE.findall(segment)
        langs = [word_language(t, base) if is_word(t) else None for t in toks]
        # a lone short function word of the other language is usually a false alarm: need a cue
        # word next to it, or a word that is unmistakable on its own (length >= 4)
        for i, t in enumerate(toks):
            if langs[i] and langs[i] != base and len(t) < 4:
                near = [langs[j] for j in (i - 2, i + 2) if 0 <= j < len(toks)]
                if langs[i] not in near:
                    langs[i] = None
        for t, lang in zip(toks, langs):
            push(lang or base, t)

    pos = 0
    for m in TAG_RE.finditer(text):
        free(text[pos:m.start()])
        push(m.group(1).lower(), m.group(2))
        pos = m.end()
    free(text[pos:])
    # whitespace/punctuation-only spans join their neighbour so prosody is not broken
    merged = []
    for lang, piece in out:
        if merged and not any(c.isalnum() for c in piece):
            merged[-1] = (merged[-1][0], merged[-1][1] + piece)
        elif merged and merged[-1][0] == lang:
            merged[-1] = (lang, merged[-1][1] + piece)
        else:
            merged.append((lang, piece))
    return merged, base


if __name__ == "__main__":
    import sys
    for line in sys.argv[1:] or ["vamos fazer o deploy hoje, <en>lock in</en> galera", "that was bizarro, não acredito"]:
        print(line, "->", spans(line, {"bizarro": {"lang": "pt"}}))
