import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyClip,
  ClipSelectionError,
  clipRangesFromWordSelection,
  hasWordTimings,
  isCaptionKept,
  lineTextAfterWordToggle,
  lineTextForWords,
} from "@/lib/reels/clip";
import { addWordTimings, AlignmentError, attachWords } from "@/lib/reels/align";
import { remapCaptionsToTrimmedTimeline, withoutWords, type Caption } from "@/lib/reels/remapCaptions";

const word = (text: string, startMs: number, endMs: number) => ({ text, startMs, endMs });

function line(text: string, words: ReturnType<typeof word>[]): Caption {
  return {
    text,
    startMs: words[0]!.startMs,
    endMs: words[words.length - 1]!.endMs,
    timestampMs: null,
    confidence: null,
    words,
  };
}

// Two lines on a 5s timeline; word edges are shared, as the aligner makes them.
const captions = [
  line("אממ שלום לכולם", [word("אממ", 200, 700), word("שלום", 700, 1200), word("לכולם", 1200, 1900)]),
  line(" היום נדבר על", [word("היום", 2100, 2600), word("נדבר", 2600, 3100), word("על", 3100, 3400)]),
];
const TOTAL = 5000;
const all = (value: boolean) => captions.map((c) => c.words!.map(() => value));

describe("clipRangesFromWordSelection", () => {
  it("returns null when every word is kept", () => {
    expect(clipRangesFromWordSelection(captions, all(true), TOTAL)).toBeNull();
  });

  it("refuses to cut everything, and choices that don't match the words", () => {
    expect(() => clipRangesFromWordSelection(captions, all(false), TOTAL)).toThrow(ClipSelectionError);
    expect(() => clipRangesFromWordSelection(captions, [[true, true, true]], TOTAL)).toThrow(ClipSelectionError);
    expect(() => clipRangesFromWordSelection(captions, [[true], [true, true, true]], TOTAL)).toThrow(ClipSelectionError);
  });

  it("cuts a word in the middle of a line exactly between its neighbours' edges", () => {
    const ranges = clipRangesFromWordSelection(captions, [[true, true, true], [true, false, true]], TOTAL);
    expect(ranges).toEqual([
      { startMs: 0, endMs: 2600 },
      { startMs: 3100, endMs: TOTAL },
    ]);
  });

  it("cuts an opening filler word together with the lead-in before it", () => {
    const ranges = clipRangesFromWordSelection(captions, [[false, true, true], [true, true, true]], TOTAL);
    expect(ranges).toEqual([{ startMs: 700, endMs: TOTAL }]);
  });

  it("cuts the last word together with whatever follows it", () => {
    const ranges = clipRangesFromWordSelection(captions, [[true, true, true], [true, true, false]], TOTAL);
    expect(ranges).toEqual([{ startMs: 0, endMs: 3100 }]);
  });

  it("joins neighbouring cut words across lines into one cut, pause included", () => {
    const ranges = clipRangesFromWordSelection(captions, [[true, true, false], [false, true, true]], TOTAL);
    expect(ranges).toEqual([
      { startMs: 0, endMs: 1200 },
      { startMs: 2600, endMs: TOTAL },
    ]);
  });

  it("keeps the pause between lines when only one side of it is cut", () => {
    const ranges = clipRangesFromWordSelection(captions, [[true, true, false], [true, true, true]], TOTAL);
    expect(ranges).toEqual([
      { startMs: 0, endMs: 1200 },
      { startMs: 1900, endMs: TOTAL },
    ]);
  });

  it("drops a kept sliver too short to be anything but a click", () => {
    const tight = [line("א ב ג", [word("א", 0, 500), word("ב", 500, 520), word("ג", 520, 1000)])];
    expect(() => clipRangesFromWordSelection(tight, [[false, true, false]], 1000)).toThrow(ClipSelectionError);
  });

  it("marks exactly the kept words as kept when the editor reopens", () => {
    const keep = [[false, true, true], [true, false, true]];
    const ranges = clipRangesFromWordSelection(captions, keep, TOTAL);
    expect(captions.map((c) => c.words!.map((w) => isCaptionKept(w, ranges)))).toEqual(keep);
  });
});

describe("applyClip with word cuts", () => {
  const keepSegments = [{ startMs: 0, endMs: TOTAL }];

  it("keeps a line whose middle word was cut, timed from its kept words", () => {
    const ranges = clipRangesFromWordSelection(captions, [[true, true, true], [true, false, true]], TOTAL);
    const result = applyClip(keepSegments, captions, ranges);
    expect(result.keepSegments).toEqual([
      { startMs: 0, endMs: 2600 },
      { startMs: 3100, endMs: TOTAL },
    ]);
    expect(result.captions.map((c) => c.text)).toEqual(["אממ שלום לכולם", " היום נדבר על"]);
    // 2100..3400 minus the 500ms cut.
    expect(result.captions[1]).toMatchObject({ startMs: 2100, endMs: 2900 });
  });

  it("drops a line whose words were all cut", () => {
    const ranges = clipRangesFromWordSelection(captions, [[false, false, false], [true, true, true]], TOTAL);
    const result = applyClip(keepSegments, captions, ranges);
    expect(result.captions.map((c) => c.text)).toEqual([" היום נדבר על"]);
    expect(result.captions[0]!.startMs).toBe(2100 - 1900);
  });
});

describe("line text following the word ticks", () => {
  const words = captions[0]!.words!;

  it("shows the kept words, or the whole line when none is kept", () => {
    expect(lineTextForWords(words, [false, true, true])).toBe("שלום לכולם");
    expect(lineTextForWords(words, [false, false, false])).toBe("אממ שלום לכולם");
  });

  it("follows the ticks while the text is untouched", () => {
    expect(lineTextAfterWordToggle(" אממ  שלום לכולם", words, [true, true, true], [false, true, true])).toBe(
      "שלום לכולם",
    );
    expect(lineTextAfterWordToggle("שלום לכולם", words, [false, true, true], [true, true, true])).toBe(
      "אממ שלום לכולם",
    );
  });

  it("leaves text edited by hand alone", () => {
    expect(lineTextAfterWordToggle("שלום לכולם!", words, [true, true, true], [false, true, true])).toBe(
      "שלום לכולם!",
    );
  });
});

describe("word timings in stored captions", () => {
  it("needs words on every line for word-level cutting", () => {
    expect(hasWordTimings(captions)).toBe(true);
    expect(hasWordTimings([captions[0]!, { ...captions[1]!, words: undefined }])).toBe(false);
    expect(hasWordTimings([])).toBe(false);
  });

  it("moves words with their line onto the silence-cut timeline", () => {
    const result = remapCaptionsToTrimmedTimeline(captions, [
      { startMs: 0, endMs: 2000 },
      { startMs: 2500, endMs: TOTAL },
    ]);
    expect(result[1]!.words).toEqual([word("היום", 2000, 2100), word("נדבר", 2100, 2600), word("על", 2600, 2900)]);
  });

  it("never sends word timings to the composition", () => {
    expect(withoutWords(captions).every((c) => !("words" in c))).toBe(true);
  });
});

describe("attachWords", () => {
  const plain = captions.map(({ words: _words, ...c }) => c);
  const output = { lines: captions.map((c) => c.words) };

  it("attaches words that match each line's text", () => {
    expect(attachWords(plain, output)).toEqual(captions);
  });

  it("accepts a number riding along with the word before it", () => {
    const withNumber = [{ ...plain[0]!, text: "בשנת 2024 היה" }];
    const result = attachWords(withNumber, { lines: [[word("בשנת 2024", 0, 900), word("היה", 900, 1200)]] });
    expect(result[0]!.words).toHaveLength(2);
  });

  it("rejects words that don't spell the line, go backwards, or are missing", () => {
    expect(() => attachWords(plain, { lines: [captions[0]!.words] })).toThrow(AlignmentError);
    expect(() =>
      attachWords(plain, { lines: [captions[0]!.words, [word("היום", 2100, 2600), word("על", 3100, 3400)]] }),
    ).toThrow(AlignmentError);
    expect(() =>
      attachWords(plain, { lines: [captions[0]!.words, [word("היום", 100, 2600), ...captions[1]!.words!.slice(1)]] }),
    ).toThrow(AlignmentError);
    expect(() => attachWords(plain, { lines: [captions[0]!.words, []] })).toThrow(AlignmentError);
    expect(() => attachWords(plain, null)).toThrow(AlignmentError);
  });
});

describe("addWordTimings", () => {
  it("leaves captions as they are when the aligner isn't installed", async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), "no-aligner-"));
    const previous = process.env.ALIGNER_DIR;
    process.env.ALIGNER_DIR = empty;
    try {
      const plain = captions.map(({ words: _words, ...c }) => c);
      expect(await addWordTimings("/nonexistent.wav", plain)).toEqual(plain);
    } finally {
      if (previous === undefined) delete process.env.ALIGNER_DIR;
      else process.env.ALIGNER_DIR = previous;
      await fs.rm(empty, { recursive: true, force: true });
    }
  });
});
