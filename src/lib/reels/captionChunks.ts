import type { Caption } from "@remotion/captions";

// Whisper gives one caption per spoken sentence, and a speaker who doesn't
// pause produces sentences of 300+ characters: shown whole, that covered
// more than half the frame. Each sentence is split here, at render time,
// into short chunks shown one after another. The stored captions stay
// whole sentences, so the caption editor still edits sentences.

/** About two lines of the 72px caption font across 85% of a 1080px frame. */
export const MAX_CAPTION_CHUNK_CHARS = 32;

const ENDS_CLAUSE = /[,.!?;:]$/;
// How much a break right after punctuation is preferred, in the same units
// as the squared unused space below: worth leaving ~16 characters unused.
const CLAUSE_BREAK_BONUS = 250;

/**
 * Splits text into chunks of at most maxChars (a longer single word stays
 * whole). Picks the break points for the whole sentence at once, minimising
 * the squared unused space of every chunk (so few, full, even chunks and no
 * stray word at the end) with a bonus for breaking after punctuation.
 */
export function splitCaptionText(text: string, maxChars = MAX_CAPTION_CHUNK_CHARS): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  if (words.join(" ").length <= maxChars) return [words.join(" ")];

  const n = words.length;
  // best[end]: lowest cost of splitting words[0, end); from[end]: where its last chunk starts.
  const best = new Array<number>(n + 1).fill(Infinity);
  const from = new Array<number>(n + 1).fill(0);
  best[0] = 0;
  for (let end = 1; end <= n; end++) {
    let length = -1;
    for (let start = end - 1; start >= 0; start--) {
      length += words[start]!.length + 1;
      if (length > maxChars && start < end - 1) break;
      const unused = Math.max(0, maxChars - length);
      const bonus = end < n && ENDS_CLAUSE.test(words[end - 1]!) ? CLAUSE_BREAK_BONUS : 0;
      const cost = best[start]! + unused * unused - bonus;
      if (cost < best[end]!) {
        best[end] = cost;
        from[end] = start;
      }
    }
  }

  const chunks: string[] = [];
  for (let end = n; end > 0; end = from[end]!) {
    chunks.unshift(words.slice(from[end]!, end).join(" "));
  }
  return chunks;
}

/**
 * One caption per chunk, each on its own page (pageBreakAfter), sharing the
 * sentence's time span in proportion to length: whisper only times whole
 * sentences, and speech runs at a roughly even rate within one.
 */
export function splitCaptionsIntoChunks(captions: Caption[], maxChars = MAX_CAPTION_CHUNK_CHARS): Caption[] {
  return captions.flatMap((caption) => {
    const chunks = splitCaptionText(caption.text, maxChars);
    const weights = chunks.map((chunk) => chunk.length + 1);
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    const span = caption.endMs - caption.startMs;

    let elapsed = 0;
    return chunks.map((chunk, index) => {
      const startMs = caption.startMs + Math.round((span * elapsed) / totalWeight);
      elapsed += weights[index]!;
      const endMs = index === chunks.length - 1 ? caption.endMs : caption.startMs + Math.round((span * elapsed) / totalWeight);
      // Leading space: createTikTokStyleCaptions only starts a page on a token that has one.
      return { text: ` ${chunk}`, startMs, endMs, timestampMs: null, confidence: caption.confidence, pageBreakAfter: true };
    });
  });
}
