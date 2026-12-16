import { describe, expect, it } from "vitest";
import {
  applyClip,
  ClipSelectionError,
  clipRangesFromSelection,
  isCaptionKept,
  trimmedRangeToSourceSegments,
} from "@/lib/reels/clip";
import { totalKeptDurationMs } from "@/lib/reels/segments";

const caption = (text: string, startMs: number, endMs: number) => ({
  text,
  startMs,
  endMs,
  timestampMs: null,
  confidence: null,
});

// Four sentences on a 20s silence-cut timeline, with gaps between them.
const captions = [
  caption("שאלה ראשונה", 1000, 4000),
  caption(" תשובה ראשונה", 4200, 8000),
  caption(" שאלה אחרונה", 9000, 12000),
  caption(" תשובה אחרונה", 12100, 18000),
];
const TOTAL = 20000;

describe("clipRangesFromSelection", () => {
  it("returns null when every line is kept, so the whole reel renders as before", () => {
    expect(clipRangesFromSelection(captions, [true, true, true, true], TOTAL)).toBeNull();
  });

  it("refuses to cut everything", () => {
    expect(() => clipRangesFromSelection(captions, [false, false, false, false], TOTAL)).toThrow(ClipSelectionError);
  });

  it("refuses a selection that doesn't line up with the captions", () => {
    expect(() => clipRangesFromSelection(captions, [true], TOTAL)).toThrow(ClipSelectionError);
  });

  it("keeps neighbouring lines as one stretch, pause included, with padding", () => {
    // Mom's case: keep only the last question and its answer.
    const ranges = clipRangesFromSelection(captions, [false, false, true, true], TOTAL);
    expect(ranges).toEqual([{ startMs: 9000 - 250, endMs: 18000 + 400 }]);
  });

  it("never pads into an unchecked neighbour", () => {
    // 4000→4200 and 12000→12100 are tighter than the padding.
    const ranges = clipRangesFromSelection(captions, [false, true, false, false], TOTAL);
    expect(ranges).toEqual([{ startMs: 4000, endMs: 8400 }]);
    const tight = clipRangesFromSelection(captions, [false, false, true, false], TOTAL)!;
    expect(tight[0]!.endMs).toBe(12100);
  });

  it("stays inside the video at both ends", () => {
    const ranges = clipRangesFromSelection([caption("a", 100, 19900)], [true], TOTAL);
    expect(ranges).toBeNull();
    const first = clipRangesFromSelection(
      [caption("a", 100, 1000), caption(" b", 5000, 19900)],
      [true, false],
      TOTAL,
    );
    expect(first).toEqual([{ startMs: 0, endMs: 1400 }]);
    const last = clipRangesFromSelection([caption("a", 100, 1000), caption(" b", 5000, 19900)], [false, true], TOTAL);
    expect(last).toEqual([{ startMs: 4750, endMs: 20000 }]);
  });

  it("gives separate stretches for separated lines", () => {
    const ranges = clipRangesFromSelection(captions, [true, false, true, false], TOTAL);
    expect(ranges).toEqual([
      { startMs: 750, endMs: 4200 },
      { startMs: 8750, endMs: 12100 },
    ]);
  });
});

describe("isCaptionKept", () => {
  it("shows the editor's checkboxes the way they were saved", () => {
    const keep = [false, true, false, true];
    const ranges = clipRangesFromSelection(captions, keep, TOTAL);
    expect(captions.map((c) => isCaptionKept(c, ranges))).toEqual(keep);
    expect(captions.every((c) => isCaptionKept(c, null))).toBe(true);
  });
});

describe("trimmedRangeToSourceSegments", () => {
  // Source 0–30s with silences cut at 5–8s and 15–20s: trimmed 0–5 ↔ source 0–5,
  // trimmed 5–12 ↔ source 8–15, trimmed 12–22 ↔ source 20–30.
  const keepSegments = [
    { startMs: 0, endMs: 5000 },
    { startMs: 8000, endMs: 15000 },
    { startMs: 20000, endMs: 30000 },
  ];

  it("maps a range inside one segment", () => {
    expect(trimmedRangeToSourceSegments({ startMs: 6000, endMs: 9000 }, keepSegments)).toEqual([
      { startMs: 9000, endMs: 12000 },
    ]);
  });

  it("splits a range across a silence cut", () => {
    expect(trimmedRangeToSourceSegments({ startMs: 3000, endMs: 14000 }, keepSegments)).toEqual([
      { startMs: 3000, endMs: 5000 },
      { startMs: 8000, endMs: 15000 },
      { startMs: 20000, endMs: 22000 },
    ]);
  });
});

describe("applyClip", () => {
  const keepSegments = [
    { startMs: 0, endMs: 10000 },
    { startMs: 15000, endMs: 25000 },
  ];

  it("leaves everything as is without a clip", () => {
    expect(applyClip(keepSegments, captions, null)).toEqual({ keepSegments, captions });
  });

  it("renders only the kept lines, with captions moved to the new start", () => {
    const clipRanges = clipRangesFromSelection(captions, [false, false, true, true], TOTAL);
    const clipped = applyClip(keepSegments, captions, clipRanges);

    // Trimmed 8750–18400 → source 8750–10000 then 15000–23400.
    expect(clipped.keepSegments).toEqual([
      { startMs: 8750, endMs: 10000 },
      { startMs: 15000, endMs: 23400 },
    ]);
    expect(clipped.captions.map((c) => c.text)).toEqual([" שאלה אחרונה", " תשובה אחרונה"]);
    expect(clipped.captions[0]!.startMs).toBe(250);
    // Video and captions end together.
    expect(totalKeptDurationMs(clipped.keepSegments)).toBe(18400 - 8750);
    expect(clipped.captions.at(-1)!.endMs).toBe(18000 - 8750);
  });
});
