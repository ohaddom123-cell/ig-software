import { remapCaptionsToTrimmedTimeline, type Caption } from "./remapCaptions";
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
  return {
    keepSegments: ranges.flatMap((r) => trimmedRangeToSourceSegments(r, keepSegments)),
    captions: remapCaptionsToTrimmedTimeline(captions, ranges),
  };
}
