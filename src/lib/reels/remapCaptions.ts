import { mapSourceTimeToTrimmedTime, type Interval } from "./segments";

/**
 * One word of a caption line, for cutting single words out in the review
 * editor (see clip.ts). The aligner (worker/align.py) places the edges
 * between words, so a word's endMs is the next word's startMs: cutting a
 * word removes exactly the stretch between its neighbours' edges.
 *
 * Text can be more than one whitespace token: a number or a Latin word has
 * no Hebrew letters to align, so it rides along with the word before it.
 */
export interface CaptionWord {
  text: string;
  startMs: number;
  endMs: number;
}

/** Matches @remotion/captions' Caption type — duplicated here rather than
 * imported so this module has zero dependency on Remotion to unit test —
 * plus the optional word timings, which never reach the composition. */
export interface Caption {
  text: string;
  startMs: number;
  endMs: number;
  timestampMs: number | null;
  confidence: number | null;
  /** Present on reels transcribed after word-level cutting shipped, when
   * the aligner succeeded. Covers the line's text in order. */
  words?: CaptionWord[];
}

/**
 * Re-projects captions (line-level timestamps from the transcript of the
 * RAW, untrimmed audio) onto the trimmed timeline that keepSegments
 * describes, so they land in sync with the cut footage instead of the
 * original. A caption whose midpoint falls entirely inside a removed
 * (silent) stretch is dropped — there's no corresponding moment left to
 * show it over. Word timings move with their line.
 *
 * `isShown` replaces that midpoint test, for a caller that knows better
 * which captions survive the cut (see applyClip).
 */
export function remapCaptionsToTrimmedTimeline(
  captions: Caption[],
  keepSegments: Interval[],
  isShown?: (caption: Caption) => boolean,
): Caption[] {
  const isKept = (ms: number) => keepSegments.some((s) => ms >= s.startMs && ms <= s.endMs);
  const map = (ms: number) => mapSourceTimeToTrimmedTime(ms, keepSegments);

  return captions
    .filter(isShown ?? ((c) => isKept((c.startMs + c.endMs) / 2)))
    .map((c) => ({
      ...c,
      startMs: map(c.startMs),
      endMs: map(c.endMs),
      timestampMs: c.timestampMs === null ? null : map(c.timestampMs),
      // Not filtered: a word squeezed to nothing still has to be there, or
      // the line's text would no longer match its words.
      ...(c.words ? { words: c.words.map((w) => ({ ...w, startMs: map(w.startMs), endMs: map(w.endMs) })) } : {}),
    }))
    .filter((c) => c.endMs > c.startMs);
}

/** What the composition gets: Remotion's caption shape, no word timings. */
export function withoutWords(captions: Caption[]): Omit<Caption, "words">[] {
  return captions.map(({ words: _words, ...caption }) => caption);
}
