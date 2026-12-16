import { remapCaptionsToTrimmedTimeline, type Caption, type CaptionWord } from "./remapCaptions";
import { totalKeptDurationMs, type Interval } from "./segments";

/**
 * "Keep only part of the reel": in the review editor each transcript line
 * has a checkbox, and unchecking lines cuts those parts out of the video.
 *
 * The choice is stored as clip ranges on the silence-cut timeline that the
 * saved captions use, while the saved keepSegments and captions stay
 * complete. Nothing is thrown away, so a line unchecked by mistake can be
 * checked again and re-rendered.
 */

/** Kept before a sentence's first word and after its last, because whisper's
 * sentence timestamps are a little tight and a clipped syllable sounds cut. */
const LEAD_MS = 250;
const TAIL_MS = 400;

export class ClipSelectionError extends Error {}

/**
 * Turns the editor's checkboxes into clip ranges. Neighbouring kept lines
 * become one continuous range (the pause between them stays), and the
 * padding around a range never reaches into an unchecked line.
 *
 * Returns null when every line is kept: the whole reel, exactly as before,
 * including any footage before the first or after the last sentence.
 */
export function clipRangesFromSelection(captions: Caption[], keep: boolean[], totalMs: number): Interval[] | null {
  if (keep.length !== captions.length) {
    throw new ClipSelectionError(
      `Expected ${captions.length} keep choices, got ${keep.length}. Reload the page and try again.`,
    );
  }
  if (keep.every(Boolean)) return null;
  if (!keep.some(Boolean)) {
    throw new ClipSelectionError("Keep at least one line, or there's no video left to render.");
  }

  const ranges: Interval[] = [];
  let i = 0;
  while (i < captions.length) {
    if (!keep[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < captions.length && keep[j + 1]) j++;

    const first = captions[i]!;
    const last = captions[j]!;
    const lowerBound = i > 0 ? captions[i - 1]!.endMs : 0;
    const upperBound = j + 1 < captions.length ? captions[j + 1]!.startMs : totalMs;
    const startMs = Math.min(first.startMs, Math.max(lowerBound, first.startMs - LEAD_MS, 0));
    const endMs = Math.max(last.endMs, Math.min(upperBound, last.endMs + TAIL_MS, totalMs));
    ranges.push({ startMs: Math.max(0, startMs), endMs: Math.min(totalMs, endMs) });
    i = j + 1;
  }

  // Overlapping whisper timestamps can make two ranges touch; merge them.
  const merged: Interval[] = [];
  for (const range of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && range.startMs <= prev.endMs) prev.endMs = Math.max(prev.endMs, range.endMs);
    else if (range.endMs > range.startMs) merged.push({ ...range });
  }
  return merged;
}

/** Whether the editor should show a line as checked. */
export function isCaptionKept(caption: Pick<Caption, "startMs" | "endMs">, clipRanges: Interval[] | null): boolean {
  if (!clipRanges) return true;
  const mid = (caption.startMs + caption.endMs) / 2;
  return clipRanges.some((r) => mid >= r.startMs && mid <= r.endMs);
}

/**
 * Maps a range on the silence-cut timeline back to the stretches of the
 * source video it came from. One range can span several kept segments,
 * since silence cuts sit inside it.
 */
export function trimmedRangeToSourceSegments(range: Interval, keepSegments: Interval[]): Interval[] {
  const result: Interval[] = [];
  let cursor = 0;
  for (const segment of keepSegments) {
    const length = segment.endMs - segment.startMs;
    const from = Math.max(range.startMs, cursor);
    const to = Math.min(range.endMs, cursor + length);
    if (to > from) {
      result.push({ startMs: segment.startMs + (from - cursor), endMs: segment.startMs + (to - cursor) });
    }
    cursor += length;
  }
  return result;
}

/**
 * What actually gets rendered: the source segments for the kept ranges only,
 * and the kept lines' captions moved onto that shorter timeline.
 *
 * A line with word timings stays on screen while any of its words is kept,
 * timed from its first kept word to its last, so cutting a word out of the
 * middle of a line doesn't drop the whole caption.
 */
export function applyClip(
  keepSegments: Interval[],
  captions: Caption[],
  clipRanges: Interval[] | null,
): { keepSegments: Interval[]; captions: Caption[] } {
  if (!clipRanges || clipRanges.length === 0) return { keepSegments, captions };
  const totalMs = totalKeptDurationMs(keepSegments);
  const ranges = clipRanges
    .map((r) => ({ startMs: Math.max(0, r.startMs), endMs: Math.min(totalMs, r.endMs) }))
    .filter((r) => r.endMs > r.startMs);

  // A line with words is shown while any of its words is kept, from its
  // first kept word to its last; its midpoint may well sit in a cut word.
  const shownCaptions = captions.flatMap((caption) => {
    if (!caption.words?.length) return [caption];
    const kept = caption.words.filter((w) => isCaptionKept(w, ranges));
    if (kept.length === 0) return [];
    return [{ ...caption, startMs: kept[0]!.startMs, endMs: kept[kept.length - 1]!.endMs }];
  });

  return {
    keepSegments: ranges.flatMap((r) => trimmedRangeToSourceSegments(r, keepSegments)),
    captions: remapCaptionsToTrimmedTimeline(shownCaptions, ranges, (c) =>
      c.words?.length ? true : isCaptionKept(c, ranges),
    ),
  };
}

// --- Cutting single words -------------------------------------------------

/** Word-level cutting needs every line to have its words; otherwise the
 * editor falls back to whole lines. */
export function hasWordTimings(captions: Caption[]): captions is (Caption & { words: CaptionWord[] })[] {
  return captions.length > 0 && captions.every((c) => Array.isArray(c.words) && c.words.length > 0);
}

/** Kept pieces shorter than this are dropped: a sliver of a few frames
 * between two cuts would only be heard as a click. */
const MIN_KEPT_MS = 40;

/**
 * Turns the editor's word choices (one boolean per word, per line) into
 * clip ranges. Each unticked word's stretch is cut. The bit before the
 * first word goes with the first word and the bit after the last word with
 * the last one, so cutting an opening "אממ" also cuts the breath before it.
 * A gap between two words (only there when a line's caption was cleared)
 * is cut only when both words around it are.
 *
 * Returns null when every word is kept.
 */
export function clipRangesFromWordSelection(
  captions: Caption[],
  keepWords: boolean[][],
  totalMs: number,
): Interval[] | null {
  if (!hasWordTimings(captions)) {
    throw new ClipSelectionError("This reel has no word timings. Reload the page and try again.");
  }
  if (keepWords.length !== captions.length || captions.some((c, i) => keepWords[i]!.length !== c.words.length)) {
    throw new ClipSelectionError("The word choices don't match this reel's transcript. Reload the page and try again.");
  }
  const words = captions.flatMap((c) => c.words);
  const keep = keepWords.flat();
  if (keep.every(Boolean)) return null;
  if (!keep.some(Boolean)) {
    throw new ClipSelectionError("Keep at least one word, or there's no video left to render.");
  }

  const removed: Interval[] = [];
  for (let i = 0; i < words.length; i++) {
    if (keep[i]) continue;
    const startMs = i === 0 ? 0 : words[i]!.startMs;
    const endMs = i === words.length - 1 ? totalMs : words[i]!.endMs;
    const prev = removed[removed.length - 1];
    if (prev && i > 0 && !keep[i - 1]) prev.endMs = Math.max(prev.endMs, endMs);
    else removed.push({ startMs, endMs });
  }

  const kept: Interval[] = [];
  let cursor = 0;
  for (const cut of removed) {
    if (cut.startMs - cursor >= MIN_KEPT_MS) kept.push({ startMs: cursor, endMs: cut.startMs });
    cursor = Math.max(cursor, cut.endMs);
  }
  if (totalMs - cursor >= MIN_KEPT_MS) kept.push({ startMs: cursor, endMs: totalMs });
  if (kept.length === 0) {
    throw new ClipSelectionError("Keep at least one word, or there's no video left to render.");
  }
  return kept;
}

/** The text a line shows when its words follow the ticks: the kept words,
 * or every word when none is kept (the line is then cut out of the video
 * whole, and its caption isn't shown, but its text stays for later). */
export function lineTextForWords(words: Pick<CaptionWord, "text">[], keep: boolean[]): string {
  const kept = words.filter((_, i) => keep[i]);
  return (kept.length > 0 ? kept : words).map((w) => w.text.trim()).join(" ");
}

const normalizeSpaces = (text: string) => text.trim().replace(/\s+/g, " ");

/**
 * A line's text after its word ticks change. It follows the words only
 * while it still says exactly what they did: once someone has edited a
 * line by hand, their text is left alone.
 */
export function lineTextAfterWordToggle(
  currentText: string,
  words: Pick<CaptionWord, "text">[],
  keepBefore: boolean[],
  keepAfter: boolean[],
): string {
  if (normalizeSpaces(currentText) !== normalizeSpaces(lineTextForWords(words, keepBefore))) return currentText;
  return lineTextForWords(words, keepAfter);
}
