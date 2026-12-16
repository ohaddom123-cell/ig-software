import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { reelItems } from "@/db/schema";
import type { Caption } from "./remapCaptions";
import { ClipSelectionError, clipRangesFromSelection, clipRangesFromWordSelection } from "./clip";
import { totalKeptDurationMs } from "./segments";

export const MAX_TITLE_LENGTH = 120;

export class CaptionEditError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "CaptionEditError";
  }
}

/**
 * Replaces each caption's text while keeping its timing. `texts` lines up
 * one-to-one with `captions`; an empty entry removes that caption.
 *
 * Each caption keeps its original leading whitespace: createTikTokStyleCaptions
 * only starts a new on-screen page at a token that begins with a space, so
 * trimming it would merge every caption into a single page.
 */
export function applyCaptionEdits(captions: Caption[], texts: string[]): Caption[] {
  if (texts.length !== captions.length) {
    throw new CaptionEditError(
      `Expected ${captions.length} caption lines, got ${texts.length}. Reload the page and try again.`,
      400,
    );
  }
  return captions.flatMap((caption, i) => {
    const edited = texts[i]!.trim();
    if (!edited) return [];
    const leadingWhitespace = caption.text.match(/^\s*/)![0];
    return [{ ...caption, text: leadingWhitespace + edited }];
  });
}

export interface ReelEdits {
  /** New text for each saved caption, in order; an empty entry removes it. */
  texts: string[];
  /** Per saved caption: false cuts that part out of the video. Omitted keeps
   * the current cut. */
  keep?: boolean[];
  /** Per saved caption, per word: false cuts that word out of the video.
   * Only for reels with word timings; takes the place of `keep`. */
  keepWords?: boolean[][];
  /** Shown at the top of the reel. Omitted keeps the current title. */
  title?: string;
}

/**
 * Saves the review editor's changes (caption text, which lines to keep, the
 * title) on a reel that's ready for review and puts it back in the queue.
 * The worker sees saved cut points and captions and only re-renders (see
 * processReelItem), so the edits aren't re-transcribed away.
 */
export async function requestCaptionRerender(reelId: string, edits: ReelEdits) {
  const [reel] = await db.select().from(reelItems).where(eq(reelItems.id, reelId));
  if (!reel) throw new CaptionEditError("Reel item not found", 404);
  if (reel.status !== "ready_for_review") {
    throw new CaptionEditError(
      `Captions can only be edited on a reel that's ready for review (current status: ${reel.status})`,
      409,
    );
  }
  if (!reel.captions || !reel.keepSegments) {
    throw new CaptionEditError("This reel has no saved captions to edit.", 409);
  }

  // Ranges come from the captions as saved, before edits drop any cleared
  // lines, so `keep` lines up with what the editor showed.
  let clipRanges = reel.clipRanges;
  if (edits.keepWords || edits.keep) {
    const totalMs = totalKeptDurationMs(reel.keepSegments);
    try {
      clipRanges = edits.keepWords
        ? clipRangesFromWordSelection(reel.captions, edits.keepWords, totalMs)
        : clipRangesFromSelection(reel.captions, edits.keep!, totalMs);
    } catch (err) {
      if (err instanceof ClipSelectionError) throw new CaptionEditError(err.message, 400);
      throw err;
    }
  }

  const title = edits.title === undefined ? reel.title : edits.title.replace(/\s+/g, " ").trim();
  if (title.length > MAX_TITLE_LENGTH) {
    throw new CaptionEditError(`The title is too long — keep it under ${MAX_TITLE_LENGTH} characters.`, 400);
  }

  const captions = applyCaptionEdits(reel.captions, edits.texts);

  const [row] = await db
    .update(reelItems)
    .set({
      captions,
      clipRanges,
      title,
      status: "uploaded",
      errorMessage: "",
      progressStage: "",
      claimedAt: null,
      claimedBy: "",
      retryCount: 0,
      updatedAt: new Date(),
    })
    .where(and(eq(reelItems.id, reelId), eq(reelItems.status, "ready_for_review")))
    .returning();
  if (!row) {
    throw new CaptionEditError("This reel changed while saving. Reload the page and try again.", 409);
  }
  return row;
}
