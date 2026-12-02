import { MAX_RAW_FOOTAGE_MB } from "./limits";

// The rendered reel is uploaded to the same Supabase project, whose plan
// caps every file at MAX_RAW_FOOTAGE_MB; at Remotion's default quality a
// 3m48s reel came out larger than that and failed to upload. File size is
// about bitrate × duration, so the bitrate comes from the length: short
// reels get full quality, long ones are compressed just enough to fit, with
// 10% of the limit left for container overhead.
const OUTPUT_BUDGET_BITS = MAX_RAW_FOOTAGE_MB * 1024 * 1024 * 8 * 0.9;
export const AUDIO_BITRATE_BPS = 128_000;
const MAX_VIDEO_BITRATE_BPS = 8_000_000;
// Below this a 1080x1920 video looks visibly blocky.
const MIN_VIDEO_BITRATE_BPS = 1_000_000;

/** Video bitrate (bits/second) that keeps a reel of this length under the storage limit. */
export function outputVideoBitrateBps(durationMs: number): number {
  const seconds = Math.max(1, durationMs / 1000);
  const bps = Math.floor(Math.min(MAX_VIDEO_BITRATE_BPS, OUTPUT_BUDGET_BITS / seconds - AUDIO_BITRATE_BPS));
  if (bps < MIN_VIDEO_BITRATE_BPS) {
    const minutes = (seconds / 60).toFixed(1);
    throw new Error(
      `This video is ${minutes} minutes long after cutting silences, too long to fit the ${MAX_RAW_FOOTAGE_MB}MB storage limit at watchable quality. Upload a shorter clip.`,
    );
  }
  return bps;
}
