import React, { useMemo } from "react";
import { AbsoluteFill, OffthreadVideo, Sequence, useVideoConfig } from "remotion";
import { z } from "zod";
import { createTikTokStyleCaptions } from "@remotion/captions";
import { CaptionPage } from "./CaptionPage";
import { ReelTitle } from "./ReelTitle";
import { mapSourceTimeToTrimmedTime } from "../src/lib/reels/segments";
import { splitCaptionsIntoChunks } from "../src/lib/reels/captionChunks";

const SWITCH_CAPTIONS_EVERY_MS = 900; // word-by-word-ish, not a full sentence per page

const intervalSchema = z.object({ startMs: z.number(), endMs: z.number() });

// A zod schema (not a plain TS interface) is what Composition's `schema`
// prop needs, and props: index-signature compatible is what its
// `component` prop needs — both come from the same z.infer type here.
export const captionedReelPropsSchema = z.object({
  videoSrc: z.string(),
  /** Segments to keep, in the SOURCE (untrimmed) video's timeline. */
  keepSegments: z.array(intervalSchema),
  /** Captions already remapped onto the TRIMMED timeline — see
   * lib/reels/remapCaptions.ts. This component does not do that mapping
   * itself, so it can't go out of sync with how the video track is cut. */
  captions: z.array(
    z.object({
      text: z.string(),
      startMs: z.number(),
      endMs: z.number(),
      timestampMs: z.number().nullable(),
      confidence: z.number().nullable(),
    }),
  ),
  highlightColor: z.string(),
  textColor: z.string(),
  /** Shown at the top for the whole reel; "" for none. */
  title: z.string(),
});

export type CaptionedReelProps = z.infer<typeof captionedReelPropsSchema>;

export const CaptionedReel: React.FC<CaptionedReelProps> = ({
  videoSrc,
  keepSegments,
  captions,
  highlightColor,
  textColor,
  title,
}) => {
  const { fps } = useVideoConfig();

  const { pages } = useMemo(
    () =>
      createTikTokStyleCaptions({
        captions: splitCaptionsIntoChunks(captions),
        combineTokensWithinMilliseconds: SWITCH_CAPTIONS_EVERY_MS,
      }),
    [captions],
  );

  let trimmedCursorMs = 0;
  const videoSequences = keepSegments.map((segment, index) => {
    const fromFrame = Math.round((trimmedCursorMs / 1000) * fps);
    const segmentDurationMs = segment.endMs - segment.startMs;
    const durationInFrames = Math.max(1, Math.round((segmentDurationMs / 1000) * fps));
    trimmedCursorMs += segmentDurationMs;

    return (
      <Sequence key={index} from={fromFrame} durationInFrames={durationInFrames}>
        <OffthreadVideo
          src={videoSrc}
          // The whole frame, centered: a horizontal video (e.g. a TV
          // interview) gets black bars above and below instead of being
          // cropped to its left edge; a vertical phone video still fills
          // the frame.
          style={{ width: "100%", height: "100%", objectFit: "contain" }}
          startFrom={Math.round((segment.startMs / 1000) * fps)}
          endAt={Math.round((segment.endMs / 1000) * fps)}
          muted={false}
        />
      </Sequence>
    );
  });

  return (
    <AbsoluteFill style={{ backgroundColor: "black" }}>
      {videoSequences}
      {pages.map((page, index) => {
        // page.durationMs (from createTikTokStyleCaptions) is this page's
        // real on-screen span — up to wherever the next page starts, or to
        // its own last token's end if it's the last page. Previously this
        // was capped to a flat SWITCH_CAPTIONS_EVERY_MS (900ms) regardless
        // of how long the page actually was — harmless back when
        // tokenLevelTimestamps:true made every page ~one word (~900ms
        // apart anyway), but once that was turned off to fix Hebrew UTF-8
        // corruption (see transcribe.ts), whisper.cpp's captions became
        // whole multi-second sentences, so every page was cut off after
        // 900ms and then showed nothing until the next page's own capped
        // 900ms window — captions visible for a sliver of each sentence,
        // blank for the rest. Confirmed directly: real completed jobs'
        // stored `captions` column has correct, well-formed Hebrew text
        // with multi-second spans, so the bug was here, not in
        // transcription.
        const startFrame = Math.round((page.startMs / 1000) * fps);
        const endFrame = Math.round(((page.startMs + page.durationMs) / 1000) * fps);
        const durationInFrames = endFrame - startFrame;
        if (durationInFrames <= 0) return null;

        return (
          <Sequence key={index} from={startFrame} durationInFrames={durationInFrames}>
            <CaptionPage page={page} highlightColor={highlightColor} textColor={textColor} />
          </Sequence>
        );
      })}
      {title.trim() && <ReelTitle title={title.trim()} />}
    </AbsoluteFill>
  );
};

/** Convenience re-export so callers (the render orchestrator) can convert
 * source-timeline instants the same way this component implicitly does,
 * without duplicating the frame math. */
export { mapSourceTimeToTrimmedTime };
