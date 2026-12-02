import { describe, expect, it } from "vitest";
import { createTikTokStyleCaptions, type Caption } from "@remotion/captions";
import { MAX_CAPTION_CHUNK_CHARS, splitCaptionText, splitCaptionsIntoChunks } from "@/lib/reels/captionChunks";

const longSentence =
  " אז קודם כל חשוב להבין שזה טיפול אסתטי, וכמו בכל טיפול אם הוא נעשה בצורה בטוחה הסיכונים יורדים, והסיכונים הם נדירים מאוד, כמו רגישות, נפיחות קלה, אדמומיות, ובמצבים נדירים מאוד גם זיהום.";

const caption = (text: string, startMs: number, endMs: number): Caption => ({
  text,
  startMs,
  endMs,
  timestampMs: null,
  confidence: null,
});

describe("splitCaptionText", () => {
  it("leaves a short sentence whole, even with a comma in it", () => {
    expect(splitCaptionText(" שלום רב, דוקטור.")).toEqual(["שלום רב, דוקטור."]);
  });

  it("splits a long sentence into chunks no longer than the limit, keeping every word in order", () => {
    const chunks = splitCaptionText(longSentence);
    expect(chunks.length).toBeGreaterThan(4);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(MAX_CAPTION_CHUNK_CHARS);
    expect(chunks.join(" ")).toBe(longSentence.trim());
  });

  it("doesn't leave a stray one-word chunk at the end", () => {
    const chunks = splitCaptionText("אחת שתיים שלוש ארבע חמש שש שבע שמונה תשע עשר");
    expect(chunks.at(-1)!.split(" ").length).toBeGreaterThan(1);
  });

  it("keeps a single word longer than the limit whole", () => {
    expect(splitCaptionText("א".repeat(40))).toEqual(["א".repeat(40)]);
  });

  it("returns nothing for empty text", () => {
    expect(splitCaptionText("   ")).toEqual([]);
  });
});

describe("splitCaptionsIntoChunks", () => {
  it("shares the sentence's time span across its chunks without gaps or overlap", () => {
    const chunks = splitCaptionsIntoChunks([caption(longSentence, 29_000, 48_000)]);
    expect(chunks[0]!.startMs).toBe(29_000);
    expect(chunks.at(-1)!.endMs).toBe(48_000);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i]!.startMs).toBe(chunks[i - 1]!.endMs);
      expect(chunks[i]!.endMs).toBeGreaterThan(chunks[i]!.startMs);
    }
  });

  it("gives every chunk its own caption page, none longer than the limit", () => {
    const captions = [caption(" שלום רב.", 9_000, 12_000), caption(longSentence, 12_000, 31_000)];
    const { pages } = createTikTokStyleCaptions({
      captions: splitCaptionsIntoChunks(captions),
      combineTokensWithinMilliseconds: 900,
    });
    expect(pages.length).toBe(splitCaptionsIntoChunks(captions).length);
    expect(pages[0]!.text).toBe("שלום רב.");
    for (const page of pages) expect(page.text.length).toBeLessThanOrEqual(MAX_CAPTION_CHUNK_CHARS);
  });
});
