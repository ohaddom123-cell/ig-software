import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import {
  downloadWhisperModel,
  installWhisperCpp,
  transcribe as whisperTranscribe,
  type WhisperModel,
  type Language,
} from "@remotion/install-whisper-cpp";
import type { Caption } from "@remotion/captions";

const WHISPER_CPP_VERSION = "1.5.5";

/**
 * ivrit.ai's Hebrew-fine-tuned Whisper models, in whisper.cpp's native ggml
 * format — both Apache-2.0 licensed on their Hugging Face model cards, so
 * using them here is fine:
 *  - "ivrit-large-v3-turbo" (ivrit-ai/whisper-large-v3-turbo-ggml, ~1.6GB):
 *    large-v3-turbo fine-tuned on Hebrew. The one in production — it has
 *    only 4 decoder layers, so it runs at about medium's speed on Sandbox
 *    CPUs while being trained specifically on Hebrew speech.
 *  - "ivrit-v2-d4" (ivrit-ai/whisper-v2-d4-ggml, ~3.1GB): the older
 *    large-v2 based model. Kept as an option; much slower on CPU.
 * Neither is one of @remotion/install-whisper-cpp's official WhisperModel
 * names, so they need their own download step (that package's
 * downloadWhisperModel only fetches from ggerganov/whisper.cpp's own repo).
 * Everything past the download uses the exact same whisper.cpp binary and
 * transcribe() call as any official model, because getModelPath() (read
 * directly from @remotion/install-whisper-cpp's installed source) is just
 * `ggml-${model}.bin` — a plain string template with no allowlist at
 * runtime. The WhisperModel TypeScript union is a compile-time-only guard;
 * this is a deliberate, verified widening of it, not a workaround.
 */
export const IVRIT_MODEL_URLS = {
  "ivrit-large-v3-turbo":
    "https://huggingface.co/ivrit-ai/whisper-large-v3-turbo-ggml/resolve/main/ggml-model.bin",
  "ivrit-v2-d4": "https://huggingface.co/ivrit-ai/whisper-v2-d4-ggml/resolve/main/ggml-ivrit-v2-d4.bin",
} as const;

export type IvritModel = keyof typeof IVRIT_MODEL_URLS;
export type HebrewTranscriptionModel = WhisperModel | IvritModel;

export function isIvritModel(model: string): model is IvritModel {
  return Object.hasOwn(IVRIT_MODEL_URLS, model);
}

export interface TranscribeOptions {
  /** A multilingual model — NOT an ".en" suffixed one, those are
   * English-only and will mangle Hebrew. "small" is the fallback default;
   * production sets WHISPER_MODEL=ivrit-large-v3-turbo (see IVRIT_MODEL_URLS
   * above), which must be baked into the worker snapshot. */
  model?: HebrewTranscriptionModel;
  language?: Language;
  whisperHome?: string;
}

async function downloadIvritModel(model: IvritModel, whisperHome: string): Promise<void> {
  const destPath = path.join(path.resolve(process.cwd(), whisperHome), `ggml-${model}.bin`);
  if (fs.existsSync(destPath)) return;

  const url = IVRIT_MODEL_URLS[model];
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download the ivrit.ai model (HTTP ${res.status}) from ${url}`);
  }
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.partial`;
  await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(tmpPath));
  await fs.promises.rename(tmpPath, destPath);
}

/**
 * Transcribes a local WAV file to captions using whisper.cpp (install ->
 * download model -> transcribe -> map to Caption[], not
 * @remotion/install-whisper-cpp's own toCaptions() — see the comment
 * below the transcribe() call for why), with the ivrit.ai model as a
 * verified, licensed alternative to standard Whisper for Hebrew — see
 * HebrewTranscriptionModel above. Callers (render.ts, processReel.ts)
 * don't need to know which one is in use; this is the only place that
 * branches on it.
 *
 * NOT covered by the automated (vitest) suite — downloads a real model
 * and shells out to a real binary, which a unit test can't meaningfully
 * fake. What *is* verified: this function, exactly as it stands, was run
 * for real against a real Hebrew video through a real Sandbox worker —
 * see README's "Reels" section for what that confirmed and found.
 */
export async function transcribeToCaptions(
  wavPath: string,
  options: TranscribeOptions = {},
): Promise<Caption[]> {
  const whisperHome = options.whisperHome ?? path.join(process.cwd(), ".whisper-cpp");
  const model: HebrewTranscriptionModel = options.model ?? "small";
  const language: Language = options.language ?? "he";

  await installWhisperCpp({ to: whisperHome, version: WHISPER_CPP_VERSION });

  if (isIvritModel(model)) {
    await downloadIvritModel(model, whisperHome);
  } else {
    await downloadWhisperModel({ model, folder: whisperHome });
  }

  const whisperCppOutput = await whisperTranscribe({
    model: model as WhisperModel, // see HebrewTranscriptionModel comment above — verified safe widening
    whisperPath: whisperHome,
    whisperCppVersion: WHISPER_CPP_VERSION,
    inputPath: wavPath,
    // tokenLevelTimestamps: true (the previous setting) forces whisper.cpp's
    // --max-len to 1 (one BPE token per output item — confirmed by reading
    // @remotion/install-whisper-cpp's own transcribe.js, where tokensPerItem
    // is hard-coded to 1 whenever tokenLevelTimestamps is true, with no way
    // to override it). For a multi-byte-UTF8 script like Hebrew, that
    // regularly splits one character's UTF-8 bytes across two adjacent
    // tokens, each written to whisper.cpp's own JSON output as its own
    // (now-invalid) "UTF-8" string — confirmed the hard way: Python's strict
    // UTF-8 decoder outright rejects the raw JSON file at the split byte;
    // Node's lenient reader (which @remotion/install-whisper-cpp's readJson
    // uses) instead silently replaces it with U+FFFD, which is why this
    // didn't throw here, just quietly corrupted Hebrew captions character by
    // character. tokensPerItem: 0 (only legal when tokenLevelTimestamps is
    // false — enforced by this function's own TypeScript types) omits
    // --max-len entirely, letting whisper.cpp fall back to its own natural
    // segment boundaries, which this was verified to transcribe correctly.
    // The cost: per-token DTW timestamps are no longer computed — but
    // CaptionPage.tsx's word-highlight already keys off each caption's own
    // startMs/endMs (whisper.cpp's segment offsets), not the DTW-derived
    // timestampMs field, so this has no visible effect on rendered output.
    tokenLevelTimestamps: false,
    tokensPerItem: 0,
    language,
  });

  // Not @remotion/install-whisper-cpp's own toCaptions() — that function
  // reads item.tokens[0], which only exists on the DTW-enabled shape (its
  // own TranscriptionItemWithTimestamp type), and the library's types
  // correctly refuse to let it run on this (safer) non-DTW output. The
  // plain shape here (confirmed against transcribe.d.ts) is just
  // { text, offsets: { from, to } } per item — this is the entire mapping
  // toCaptions() would otherwise do, minus the per-token fields that no
  // longer exist.
  return whisperCppOutput.transcription
    // Whitespace-only lines too: nothing to show, and no words to align.
    .filter((item) => item.text.trim() !== "")
    .map((item, index): Caption => ({
      text: index === 0 ? item.text.trimStart() : item.text,
      startMs: item.offsets.from,
      endMs: item.offsets.to,
      timestampMs: null,
      confidence: null,
    }));
}
