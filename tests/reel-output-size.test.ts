import { describe, expect, it } from "vitest";
import { AUDIO_BITRATE_BPS, outputVideoBitrateBps } from "@/lib/reels/outputSize";
import { MAX_RAW_FOOTAGE_MB } from "@/lib/reels/limits";

const limitBytes = MAX_RAW_FOOTAGE_MB * 1024 * 1024;
const estimatedBytes = (durationMs: number) =>
  ((outputVideoBitrateBps(durationMs) + AUDIO_BITRATE_BPS) * (durationMs / 1000)) / 8;

describe("outputVideoBitrateBps", () => {
  it("gives a short reel full quality", () => {
    expect(outputVideoBitrateBps(30_000)).toBe(8_000_000);
  });

  it("keeps the 3m48s reel that failed to upload under the storage limit", () => {
    expect(estimatedBytes(228_200)).toBeLessThan(limitBytes * 0.95);
  });

  it("keeps every fitting length under the limit", () => {
    for (const seconds of [10, 45, 90, 180, 240, 300]) {
      expect(estimatedBytes(seconds * 1000)).toBeLessThan(limitBytes * 0.95);
    }
  });

  it("refuses a video too long to fit at watchable quality, with its length", () => {
    expect(() => outputVideoBitrateBps(10 * 60_000)).toThrow(/10\.0 minutes/);
  });
});
