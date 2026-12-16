import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";
import type { Language } from "@remotion/install-whisper-cpp";
import type { HebrewTranscriptionModel } from "./transcribe";

import { computeKeepSegments, totalKeptDurationMs } from "./segments";
import { AUDIO_BITRATE_BPS, outputVideoBitrateBps } from "./outputSize";
import { addWordTimings } from "./align";
import { remapCaptionsToTrimmedTimeline, withoutWords, type Caption } from "./remapCaptions";
import { detectSilences } from "./silenceDetect";
import { extractWav, probeDurationMs } from "./media";
import { transcribeToCaptions } from "./transcribe";
import type { CaptionedReelProps } from "../../../remotion/CaptionedReel";

export interface RenderReelOptions {
  /** Local path to the raw footage file (already downloaded from wherever
   * it was uploaded — this function doesn't fetch remote URLs itself). */
  rawFootagePath: string;
  highlightColor: string;
  textColor: string;
  /** Shown at the top of the reel; empty or omitted for none. */
  title?: string;
  language?: Language;
  whisperModel?: HebrewTranscriptionModel;
  onProgress?: (step: string, fraction: number) => void;
  /** Called after transcription and before the (slow) render, so the caller
   * can save the cut points and captions — a retry then only has to render. */
  onTranscribed?: (result: Pick<RenderReelResult, "keepSegments" | "captions">) => Promise<void>;
}

export interface RenderReelResult {
  outputPath: string;
  keepSegments: { startMs: number; endMs: number }[];
  /** With word timings when the aligner ran (see align.ts). */
  captions: Caption[];
}

/**
 * Remotion only serves assets from its project's own `public` folder —
 * confirmed against Remotion's own docs (remotion.dev/docs/miscellaneous/
 * absolute-paths), which explicitly name this as the problem and
 * recommend exactly this workaround (a small local HTTP server) for a
 * file that lives outside the project, such as a per-job temp file whose
 * path isn't known until runtime. A bare absolute path or a file:// URL
 * both fail differently: the Studio-side resolver (getAbsoluteSrc) turns
 * a bare path into a URL against the bundler's own dev-server origin
 * (404, since that path was never served there), while renderMedia()'s
 * own asset-downloading code explicitly rejects file:// ("Can only
 * download URLs starting with http:// or https://") — both confirmed by
 * actually hitting them against a real render. A single-purpose local
 * server sidesteps both.
 */
async function serveLocalFile(filePath: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    fsSync.createReadStream(filePath).pipe(res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to start the local file server for rendering.");
  }
  return {
    url: `http://127.0.0.1:${address.port}/raw-footage`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * The full pipeline: raw footage in, captioned+trimmed mp4 out. Run
 * end-to-end against a real Vercel Sandbox worker with a real Hebrew
 * video (see README's "Reels" section) — not just type-checked. That run
 * is what found and fixed serveLocalFile() existing at all (Remotion only
 * serves assets from its own `public` folder; a bare absolute path or a
 * file:// URL both fail for different reasons — see git history) and the
 * Sandbox snapshot's missing libnss3/libnspr4 (headless Chrome wouldn't
 * launch without them).
 */
export async function renderReel(options: RenderReelOptions): Promise<RenderReelResult> {
  const { rawFootagePath, highlightColor, textColor, title, onProgress } = options;

  onProgress?.("probing", 0);
  const durationMs = await probeDurationMs(rawFootagePath);

  onProgress?.("detecting silences", 0.1);
  const silences = await detectSilences(rawFootagePath);
  const keepSegments = computeKeepSegments(durationMs, silences);

  if (keepSegments.length === 0) {
    throw new Error(
      "Silence detection removed the entire clip — it may be silent throughout, or the noise threshold needs adjusting. Nothing to render.",
    );
  }
  // Fails here, before transcribing, if the result could never fit storage.
  outputVideoBitrateBps(totalKeptDurationMs(keepSegments));

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ig-software-reel-"));
  const wavPath = path.join(workDir, "audio.wav");
  const outputPath = path.join(workDir, "output.mp4");

  try {
    onProgress?.("extracting audio", 0.2);
    await extractWav(rawFootagePath, wavPath);

    onProgress?.("transcribing", 0.3);
    const lineCaptions = await transcribeToCaptions(wavPath, {
      language: options.language,
      model: options.whisperModel,
    });
    onProgress?.("aligning words", 0.5);
    const rawCaptions = await addWordTimings(wavPath, lineCaptions);
    const captions = remapCaptionsToTrimmedTimeline(rawCaptions, keepSegments);
    await options.onTranscribed?.({ keepSegments, captions });

    await renderComposition({
      rawFootagePath,
      outputPath,
      keepSegments,
      captions,
      highlightColor,
      textColor,
      title,
      onProgress,
    });

    onProgress?.("done", 1);
    return { outputPath, keepSegments, captions };
  } catch (err) {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export interface RerenderReelOptions {
  rawFootagePath: string;
  keepSegments: RenderReelResult["keepSegments"];
  captions: RenderReelResult["captions"];
  highlightColor: string;
  textColor: string;
  title?: string;
  onProgress?: (step: string, fraction: number) => void;
}

/**
 * Renders again from the cut points and captions an earlier run saved,
 * skipping silence detection and transcription — used after someone edits
 * the captions, so their edits are what ends up on screen.
 */
export async function rerenderReel(options: RerenderReelOptions): Promise<RenderReelResult> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ig-software-reel-"));
  const outputPath = path.join(workDir, "output.mp4");

  try {
    await renderComposition({ ...options, outputPath });
    options.onProgress?.("done", 1);
    return { outputPath, keepSegments: options.keepSegments, captions: options.captions };
  } catch (err) {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function renderComposition(options: RerenderReelOptions & { outputPath: string }): Promise<void> {
  const { rawFootagePath, outputPath, keepSegments, captions, highlightColor, textColor, title, onProgress } = options;
  const videoKbps = Math.floor(outputVideoBitrateBps(totalKeptDurationMs(keepSegments)) / 1000);

  onProgress?.("bundling composition", 0.6);
  const serveUrl = await bundle({
    entryPoint: path.join(process.cwd(), "remotion", "index.ts"),
  });

  const localFileServer = await serveLocalFile(rawFootagePath);
  try {
    const inputProps: CaptionedReelProps = {
      videoSrc: localFileServer.url,
      keepSegments,
      captions: withoutWords(captions),
      highlightColor,
      textColor,
      title: title ?? "",
    };

    onProgress?.("selecting composition", 0.7);
    const composition = await selectComposition({
      serveUrl,
      id: "CaptionedReel",
      inputProps,
    });

    onProgress?.("rendering", 0.75);
    await renderMedia({
      composition,
      serveUrl,
      codec: "h264",
      outputLocation: outputPath,
      inputProps,
      // Remotion's default is half the cores; the worker has nothing else to do.
      concurrency: os.cpus().length,
      // Capped, not just averaged, so the file can't overshoot the storage limit.
      videoBitrate: `${videoKbps}k`,
      encodingMaxRate: `${videoKbps}k`,
      encodingBufferSize: `${videoKbps * 2}k`,
      audioBitrate: `${AUDIO_BITRATE_BPS / 1000}k`,
      onProgress: ({ progress }) => onProgress?.("rendering", 0.75 + progress * 0.25),
    });
  } finally {
    await localFileServer.close();
  }
}
