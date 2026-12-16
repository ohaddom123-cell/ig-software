import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTikTokStyleCaptions } from "@remotion/captions";
import { db } from "@/db/client";
import { reelItems } from "@/db/schema";
import { createTestClient } from "./helpers";
import { applyCaptionEdits, CaptionEditError, requestCaptionRerender } from "@/lib/reels/editCaptions";
import { claimNextReelJob } from "@/lib/reels/jobQueue";

const caption = (text: string, startMs: number, endMs: number) => ({
  text,
  startMs,
  endMs,
  timestampMs: null,
  confidence: null,
});

// Shaped like transcribeToCaptions output: whole sentences, the first trimmed,
// the rest keeping whisper's leading space.
const saved = [caption("שלום לכולם", 0, 2000), caption(" זה שוק", 2000, 4500), caption(" תודה רבה", 4500, 6000)];

async function readyReel(overrides: Partial<typeof reelItems.$inferInsert> = {}) {
  const client = await createTestClient();
  const [row] = await db
    .insert(reelItems)
    .values({
      clientId: client.id,
      rawFootageUrl: "https://example.com/raw.mp4",
      status: "ready_for_review",
      keepSegments: [{ startMs: 0, endMs: 6000 }],
      captions: saved,
      outputStorageKey: "client/reel-1.mp4",
      claimedBy: "old-worker",
      retryCount: 2,
      ...overrides,
    })
    .returning();
  return row!;
}

describe("applyCaptionEdits", () => {
  it("replaces text but keeps each caption's timing and leading space", () => {
    const edited = applyCaptionEdits(saved, ["שלום לכולם", "זה שוק מטורף", "תודה רבה"]);
    expect(edited[1]).toEqual(caption(" זה שוק מטורף", 2000, 4500));
    expect(edited.map((c) => [c.startMs, c.endMs])).toEqual([
      [0, 2000],
      [2000, 4500],
      [4500, 6000],
    ]);
  });

  it("still renders one on-screen page per caption after editing", () => {
    const edited = applyCaptionEdits(saved, ["  שלום  ", "זה שוק", "תודה רבה"]);
    const { pages } = createTikTokStyleCaptions({ captions: edited, combineTokensWithinMilliseconds: 900 });
    expect(pages).toHaveLength(3);
  });

  it("drops captions whose text was cleared", () => {
    const edited = applyCaptionEdits(saved, ["שלום לכולם", "זה שוק", "   "]);
    expect(edited.map((c) => c.text)).toEqual(["שלום לכולם", " זה שוק"]);
  });

  it("rejects a list that doesn't line up with the saved captions", () => {
    expect(() => applyCaptionEdits(saved, ["only one"])).toThrow(CaptionEditError);
  });
});

describe("requestCaptionRerender", () => {
  it("saves the edits and puts the reel back in the worker's queue", async () => {
    const reel = await readyReel();

    const row = await requestCaptionRerender(reel.id, { texts: ["שלום לכולם", "זה שוק מטורף", ""] });

    expect(row.status).toBe("uploaded");
    expect(row.captions!.map((c) => c.text)).toEqual(["שלום לכולם", " זה שוק מטורף"]);
    expect(row.keepSegments).toEqual(reel.keepSegments);
    expect(row.outputStorageKey).toBe("client/reel-1.mp4");
    expect(row.retryCount).toBe(0);

    const claimed = await claimNextReelJob("worker-b");
    expect(claimed?.id).toBe(reel.id);
  });

  it("refuses a reel that isn't ready for review", async () => {
    const reel = await readyReel({ status: "approved" });
    await expect(requestCaptionRerender(reel.id, { texts: ["a", "b", "c"] })).rejects.toMatchObject({ status: 409 });

    const [unchanged] = await db.select().from(reelItems).where(eq(reelItems.id, reel.id));
    expect(unchanged!.captions).toEqual(saved);
  });

  it("refuses a reel with no saved captions", async () => {
    const reel = await readyReel({ captions: null });
    await expect(requestCaptionRerender(reel.id, { texts: [] })).rejects.toMatchObject({ status: 409 });
  });

  it("returns 404 for an unknown reel", async () => {
    await expect(
      requestCaptionRerender("00000000-0000-0000-0000-000000000000", { texts: [] }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("requestCaptionRerender: keeping part of the reel and a title", () => {
  it("saves which lines to keep and the title, keeping the full transcript", async () => {
    const reel = await readyReel();

    const row = await requestCaptionRerender(reel.id, {
      texts: ["שלום לכולם", "זה שוק", "תודה רבה"],
      keep: [false, true, true],
      title: "  איך   בוחרים יחצ״ן?  ",
    });

    expect(row.status).toBe("uploaded");
    expect(row.title).toBe("איך בוחרים יחצ״ן?");
    expect(row.clipRanges).toEqual([{ startMs: 2000, endMs: 6000 }]);
    // Nothing is thrown away, so the first line can be checked again later.
    expect(row.captions).toHaveLength(3);
    expect(row.keepSegments).toEqual(reel.keepSegments);
  });

  it("keeps the earlier cut and title when they aren't sent", async () => {
    const reel = await readyReel({ clipRanges: [{ startMs: 2000, endMs: 6000 }], title: "כותרת" });
    const row = await requestCaptionRerender(reel.id, { texts: ["שלום לכולם", "זה שוק", "תודה רבה"] });
    expect(row.clipRanges).toEqual([{ startMs: 2000, endMs: 6000 }]);
    expect(row.title).toBe("כותרת");
  });

  it("checking every line again brings the whole reel back", async () => {
    const reel = await readyReel({ clipRanges: [{ startMs: 2000, endMs: 6000 }] });
    const row = await requestCaptionRerender(reel.id, {
      texts: ["שלום לכולם", "זה שוק", "תודה רבה"],
      keep: [true, true, true],
    });
    expect(row.clipRanges).toBeNull();
  });

  it("refuses to cut every line, and leaves the reel untouched", async () => {
    const reel = await readyReel();
    await expect(
      requestCaptionRerender(reel.id, { texts: ["a", "b", "c"], keep: [false, false, false] }),
    ).rejects.toMatchObject({ status: 400 });
    const [after] = await db.select().from(reelItems).where(eq(reelItems.id, reel.id));
    expect(after!.status).toBe("ready_for_review");
  });

  it("refuses an over-long title", async () => {
    const reel = await readyReel();
    await expect(
      requestCaptionRerender(reel.id, { texts: ["a", "b", "c"], title: "א".repeat(121) }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("requestCaptionRerender: cutting single words", () => {
  const w = (text: string, startMs: number, endMs: number) => ({ text, startMs, endMs });
  const withWords = [
    { ...caption("אממ שלום לכולם", 0, 2000), words: [w("אממ", 0, 600), w("שלום", 600, 1200), w("לכולם", 1200, 2000)] },
    { ...caption(" זה שוק", 2000, 4500), words: [w("זה", 2000, 3000), w("שוק", 3000, 4500)] },
    { ...caption(" תודה רבה", 4500, 6000), words: [w("תודה", 4500, 5200), w("רבה", 5200, 6000)] },
  ];

  it("saves the cut words as clip ranges and keeps every word for later", async () => {
    const reel = await readyReel({ captions: withWords });

    const row = await requestCaptionRerender(reel.id, {
      texts: ["שלום לכולם", "זה שוק", "תודה רבה"],
      keepWords: [
        [false, true, true],
        [true, true],
        [true, false],
      ],
    });

    expect(row.clipRanges).toEqual([{ startMs: 600, endMs: 5200 }]);
    expect(row.captions!.map((c) => c.text)).toEqual(["שלום לכולם", " זה שוק", " תודה רבה"]);
    expect(row.captions![0]!.words).toEqual(withWords[0]!.words);
    expect(row.status).toBe("uploaded");
  });

  it("refuses word choices on a reel without word timings", async () => {
    const reel = await readyReel();
    await expect(
      requestCaptionRerender(reel.id, { texts: ["a", "b", "c"], keepWords: [[true], [true], [false]] }),
    ).rejects.toMatchObject({ status: 400 });
    const [unchanged] = await db.select().from(reelItems).where(eq(reelItems.id, reel.id));
    expect(unchanged!.status).toBe("ready_for_review");
  });
});
