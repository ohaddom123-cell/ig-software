import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Caption, CaptionWord } from "./remapCaptions";

/**
 * Word timings for cutting single words out of a reel (see clip.ts).
 *
 * whisper.cpp's own word timestamps were tried first and aren't accurate
 * enough to cut on: in a cut test on a real Hebrew clip they ran about a
 * word early, and cutting on them damaged the neighbouring words (with and
 * without whisper.cpp 1.7's DTW timestamps). So the sentence-level
 * transcript is aligned to the audio separately, with a Hebrew wav2vec2
 * model (worker/align.py), the same forced-alignment approach subtitle
 * tools use. In the same cut test it removed every target word and left
 * the words around them intact.
 *
 * Optional by design: when the aligner isn't installed (local dev, an older
 * snapshot) or it fails, the reel is still captioned and rendered, and the
 * editor cuts whole lines instead.
 */

/** Where the snapshot keeps the aligner's Python packages (`site/`) and
 * model files (`model/`) — see worker/README.md. */
export function alignerDir(): string {
  return process.env.ALIGNER_DIR || path.join(process.cwd(), ".aligner");
}

export function isAlignerInstalled(dir = alignerDir()): boolean {
  return fsSync.existsSync(path.join(dir, "model", "config.json")) && fsSync.existsSync(path.join(dir, "site"));
}

const ALIGN_TIMEOUT_MS = 10 * 60 * 1000;

export class AlignmentError extends Error {}

/**
 * Adds `words` to each caption (source timeline, like the captions passed
 * in). Returns the captions unchanged when the aligner isn't installed or
 * fails — never throws for that.
 */
export async function addWordTimings(wavPath: string, captions: Caption[]): Promise<Caption[]> {
  const dir = alignerDir();
  if (captions.length === 0) return captions;
  if (!isAlignerInstalled(dir)) {
    console.log(`Word aligner not installed at ${dir}; the editor will cut whole lines.`);
    return captions;
  }
  try {
    const started = Date.now();
    const output = await runAligner(dir, wavPath, captions);
    const result = attachWords(captions, output);
    const wordCount = result.reduce((n, c) => n + (c.words?.length ?? 0), 0);
    console.log(`Aligned ${wordCount} words in ${Date.now() - started}ms`);
    return result;
  } catch (err) {
    console.warn("Word alignment failed; the editor will cut whole lines:", err);
    return captions;
  }
}

async function runAligner(dir: string, wavPath: string, captions: Caption[]): Promise<unknown> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "ig-software-align-"));
  try {
    const linesPath = path.join(workDir, "lines.json");
    const outPath = path.join(workDir, "words.json");
    await fs.writeFile(
      linesPath,
      JSON.stringify(captions.map((c) => ({ text: c.text, startMs: c.startMs, endMs: c.endMs }))),
    );
    const script = path.join(process.cwd(), "worker", "align.py");
    // -I: ignore PYTHON* env vars, the user site and the script's folder;
    // align.py adds the aligner's own site folder itself.
    const args = ["-I", script, "--site", path.join(dir, "site"), "--model", path.join(dir, "model")];
    args.push("--wav", wavPath, "--lines", linesPath, "--out", outPath);
    await runProcess("python3", args, ALIGN_TIMEOUT_MS);
    return JSON.parse(await fs.readFile(outPath, "utf8"));
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function runProcess(cmd: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-4000);
    };
    proc.stdout.on("data", keep);
    proc.stderr.on("data", keep);
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new AlignmentError(`aligner exited with ${signal ?? `code ${code}`}:\n${output}`));
    });
  });
}

const normalizeSpaces = (text: string) => text.trim().replace(/\s+/g, " ");

/**
 * Checks the aligner's output against the captions and attaches it. All or
 * nothing: words that don't line up exactly with every caption's text, or
 * that go backwards in time, mean the alignment can't be trusted for
 * cutting, so no line gets words.
 */
export function attachWords(captions: Caption[], output: unknown): Caption[] {
  const lines = (output as { lines?: unknown })?.lines;
  if (!Array.isArray(lines) || lines.length !== captions.length) {
    throw new AlignmentError(`Expected words for ${captions.length} lines, got ${Array.isArray(lines) ? lines.length : "none"}.`);
  }
  let previousEnd = -Infinity;
  const result = captions.map((caption, i) => {
    const raw = lines[i];
    if (!Array.isArray(raw) || raw.length === 0) throw new AlignmentError(`No words for line ${i + 1}.`);
    const words: CaptionWord[] = raw.map((w: unknown, j: number) => {
      const { text, startMs, endMs } = (w ?? {}) as Record<string, unknown>;
      if (typeof text !== "string" || !text.trim()) throw new AlignmentError(`Line ${i + 1}, word ${j + 1} has no text.`);
      if (typeof startMs !== "number" || typeof endMs !== "number" || !Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        throw new AlignmentError(`Line ${i + 1}, word ${j + 1} has no timing.`);
      }
      if (endMs < startMs || startMs < previousEnd - 1) {
        throw new AlignmentError(`Line ${i + 1}, word ${j + 1} is out of order.`);
      }
      previousEnd = endMs;
      return { text: text.trim(), startMs: Math.round(startMs), endMs: Math.round(endMs) };
    });
    if (normalizeSpaces(words.map((w) => w.text).join(" ")) !== normalizeSpaces(caption.text)) {
      throw new AlignmentError(`Line ${i + 1}'s words don't match its text.`);
    }
    return { ...caption, words };
  });
  return result;
}
