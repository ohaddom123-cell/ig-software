"""Word timings for the reel editor's word-level cutting.

Forced alignment: the transcript's sentences (from whisper.cpp) are lined up
against the audio with a Hebrew wav2vec2 CTC model, which says, for every
20ms of audio, how likely each Hebrew letter is. The best path through the
known letters gives each word its start and end.

Called by src/lib/reels/align.ts inside the reel worker:

    python3 -I worker/align.py --site DIR --model DIR --wav audio.wav \
        --lines lines.json --out words.json

lines.json: [{"text", "startMs", "endMs"}, ...] (whisper's lines, source
timeline). words.json: {"lines": [[{"text", "startMs", "endMs"}, ...], ...],
"stats": {...}}, one list per input line, whose texts joined with spaces are
the line's text. A word's endMs is the next word's startMs: the edge between
two words is where a cut goes.

Exits non-zero, with the reason on stderr, when the alignment can't be
trusted; the worker then falls back to cutting whole lines.
"""

import argparse
import json
import os
import sys
import time
import unicodedata
import wave

SAMPLE_RATE = 16000
HOP = 320  # samples per model frame: 20ms
FRAME_MS = 1000 * HOP / SAMPLE_RATE
CHUNK = 20 * SAMPLE_RATE  # audio per model call, so memory stays flat on long reels
CONTEXT = SAMPLE_RATE  # extra audio on each side of a chunk, for the model's context
MAX_TRELLIS_CELLS = 400_000_000
# A line's words must land within this much of whisper's own timing for the
# line, or the alignment went astray (e.g. whisper heard words that aren't there).
MAX_LINE_DRIFT_MS = 2500
# Where between two words the cut goes, as a fraction of the gap from the
# end of one word's letters to the start of the next's. The model tends to
# mark a word's first letter late, so the edge sits nearer the earlier word.
# Chosen with the cut test in worker/README.md.
EDGE_FRACTION = 0.25
EDGE_PAD_MS = 100  # before the first word and after the last


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(3)


def read_wav(path, np):
    with wave.open(path) as w:
        if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != SAMPLE_RATE:
            fail(f"expected 16kHz mono 16-bit audio, got {w.getframerate()}Hz x{w.getnchannels()} {8 * w.getsampwidth()}-bit")
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768


def emissions(audio, model, feature_extractor, torch, np):
    """Per-frame log-probabilities over the vocabulary for the whole clip,
    computed in chunks with a second of context on each side."""
    out = []
    for core_start in range(0, len(audio), CHUNK):
        core_end = min(len(audio), core_start + CHUNK)
        in_start = max(0, core_start - CONTEXT)
        in_end = min(len(audio), core_end + CONTEXT)
        piece = audio[in_start:in_end]
        if len(piece) < 400:
            piece = np.pad(piece, (0, 400 - len(piece)))
        inputs = feature_extractor(piece, sampling_rate=SAMPLE_RATE, return_tensors="pt").input_values
        with torch.inference_mode():
            logits = model(inputs).logits[0].float()
        log_probs = torch.log_softmax(logits, dim=-1).numpy()
        first = (core_start - in_start) // HOP
        count = -(-(core_end - core_start) // HOP)
        out.append(log_probs[first : first + count])
    return np.concatenate(out)


def letters_of(token, letter_ids):
    decomposed = unicodedata.normalize("NFD", token)
    return [letter_ids[c] for c in decomposed if c in letter_ids]


def build_units(lines, letter_ids):
    """Splits each line into words. A token with no Hebrew letters (a number,
    a Latin word) can't be aligned, so it joins the word before it, or the
    word after it at the start of a line. A line with no Hebrew at all
    becomes a single unaligned unit."""
    units = []
    for index, line in enumerate(lines):
        line_units = []
        pending = []  # unaligned tokens at the start of the line
        for token in line["text"].split():
            ids = letters_of(token, letter_ids)
            if ids:
                line_units.append({"line": index, "tokens": pending + [token], "ids": ids, "trailing": False})
                pending = []
            elif line_units:
                line_units[-1]["tokens"].append(token)
                line_units[-1]["trailing"] = True
            else:
                pending.append(token)
        if not line_units and pending:
            line_units.append({"line": index, "tokens": pending, "ids": [], "trailing": True})
        units.extend(line_units)
    return units


def align(em, units, blank, sep, np):
    """CTC forced alignment, one pass over the whole transcript: the best
    path through the letters in order, where each frame either moves on to
    the next letter or stays on the current one (as a blank, or as the same
    letter held longer). Sets each aligned unit's first and last frame."""
    tokens = [sep]
    spans = []
    for unit in units:
        if not unit["ids"]:
            spans.append(None)
            continue
        start = len(tokens)
        tokens.extend(unit["ids"])
        spans.append((start, len(tokens) - 1))
        tokens.append(sep)

    T, N = em.shape[0], len(tokens)
    if T < N:
        fail(f"audio too short for its transcript ({T} frames, {N} letters)")
    if T * N > MAX_TRELLIS_CELLS:
        fail(f"too long to align in memory ({T} frames x {N} letters)")

    tok = np.array(tokens)
    # Staying on a token costs whichever is likelier: a blank, or the token again.
    stay = np.maximum(em[:, blank][:, None], em[:, tok])
    trellis = np.full((T, N), -np.inf, dtype=np.float32)
    # Row t is the best score after frames 0..t-1, so frame t isn't charged yet.
    trellis[:, 0] = np.concatenate([[0], np.cumsum(stay[:-1, 0])])
    for t in range(T - 1):
        trellis[t + 1, 1:] = np.maximum(trellis[t, 1:] + stay[t, 1:], trellis[t, :-1] + em[t, tok[1:]])

    j = N - 1
    t = int(np.argmax(trellis[:, j]))
    first, last = {}, {}
    while t > 0 and j > 0:
        stayed = trellis[t - 1, j] + stay[t - 1, j]
        changed = trellis[t - 1, j - 1] + em[t - 1, tokens[j]]
        first[j] = t - 1
        last.setdefault(j, t - 1)
        if changed > stayed:
            j -= 1
        t -= 1

    for unit, span in zip(units, spans):
        if span is None:
            continue
        if span[0] not in first or span[1] not in first:
            fail("alignment did not reach every word")
        unit["s"] = first[span[0]] * FRAME_MS
        unit["e"] = (last.get(span[1], first[span[1]]) + 1) * FRAME_MS


def place_unaligned(units, lines):
    """Gives a unit with no Hebrew letters the time between its aligned
    neighbours, within its own line's timing."""
    for i, unit in enumerate(units):
        if "s" in unit:
            continue
        line = lines[unit["line"]]
        prev_e = next((u["e"] for u in reversed(units[:i]) if "e" in u), 0.0)
        next_s = next((u["s"] for u in units[i + 1 :] if "s" in u), None)
        lo = max(prev_e, float(line["startMs"]))
        hi = float(line["endMs"]) if next_s is None else min(next_s, float(line["endMs"]))
        if hi < lo:
            lo = hi = prev_e if next_s is None else min(max(prev_e, lo), next_s)
        unit["s"], unit["e"] = lo, hi


def check_drift(units, lines):
    for unit in units:
        if not unit["ids"]:
            continue
        line = lines[unit["line"]]
        mid = (unit["s"] + unit["e"]) / 2
        if mid < line["startMs"] - MAX_LINE_DRIFT_MS or mid > line["endMs"] + MAX_LINE_DRIFT_MS:
            fail(
                f"line {unit['line'] + 1}: '{' '.join(unit['tokens'])}' aligned at {mid:.0f}ms, "
                f"outside {line['startMs']}-{line['endMs']}ms"
            )


def edges(units, duration_ms):
    """Puts the cut point between each pair of neighbouring words. Words
    keep their order, so the edges never go backwards."""
    cuts = [max(0.0, units[0]["s"] - EDGE_PAD_MS)]
    for prev, nxt in zip(units, units[1:]):
        gap_start, gap_end = prev["e"], max(prev["e"], nxt["s"])
        # A number or Latin word at the end of `prev` was spoken in the gap.
        fraction = 1 - EDGE_FRACTION if prev["trailing"] else EDGE_FRACTION
        cuts.append(max(cuts[-1], gap_start + fraction * (gap_end - gap_start)))
    cuts.append(max(cuts[-1], min(duration_ms, units[-1]["e"] + EDGE_PAD_MS)))
    return cuts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--site", required=True, help="folder with the Python packages")
    parser.add_argument("--model", required=True, help="folder with the wav2vec2 model files")
    parser.add_argument("--wav", required=True)
    parser.add_argument("--lines", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    sys.path.insert(0, args.site)
    import numpy as np
    import torch
    from transformers import Wav2Vec2FeatureExtractor, Wav2Vec2ForCTC

    started = time.time()
    with open(args.lines, encoding="utf-8") as f:
        lines = json.load(f)
    audio = read_wav(args.wav, np)
    duration_ms = 1000 * len(audio) / SAMPLE_RATE

    with open(f"{args.model}/vocab.json", encoding="utf-8") as f:
        vocab = json.load(f)
    blank, sep = vocab["[PAD]"], vocab["|"]
    letter_ids = {k: v for k, v in vocab.items() if len(k) == 1 and k != "|"}

    units = build_units(lines, letter_ids)
    if not any(u["ids"] for u in units):
        fail("no Hebrew words to align")

    torch.set_num_threads(os.cpu_count() or 1)  # the worker has nothing else to do
    feature_extractor = Wav2Vec2FeatureExtractor.from_pretrained(args.model, local_files_only=True)
    model = Wav2Vec2ForCTC.from_pretrained(args.model, local_files_only=True, use_safetensors=True).eval()
    loaded = time.time()

    em = emissions(audio, model, feature_extractor, torch, np)
    computed = time.time()
    align(em, units, blank, sep, np)
    place_unaligned(units, lines)
    check_drift(units, lines)
    cuts = edges(units, duration_ms)

    out_lines = [[] for _ in lines]
    for i, unit in enumerate(units):
        out_lines[unit["line"]].append(
            {"text": " ".join(unit["tokens"]), "startMs": round(cuts[i]), "endMs": round(cuts[i + 1])}
        )
    for index, words in enumerate(out_lines):
        if not words:
            fail(f"line {index + 1} has no words")

    stats = {
        "words": len(units),
        "audioMs": round(duration_ms),
        "loadMs": round(1000 * (loaded - started)),
        "modelMs": round(1000 * (computed - loaded)),
        "alignMs": round(1000 * (time.time() - computed)),
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump({"lines": out_lines, "stats": stats}, f, ensure_ascii=False)
    print(json.dumps(stats))


if __name__ == "__main__":
    main()
