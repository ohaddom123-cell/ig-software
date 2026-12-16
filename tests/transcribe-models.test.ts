import { describe, expect, it } from "vitest";
import { IVRIT_MODEL_URLS, isIvritModel } from "@/lib/reels/transcribe";

describe("isIvritModel", () => {
  it("recognises both ivrit.ai models", () => {
    expect(isIvritModel("ivrit-large-v3-turbo")).toBe(true);
    expect(isIvritModel("ivrit-v2-d4")).toBe(true);
  });

  it("leaves standard Whisper models (and junk) to downloadWhisperModel", () => {
    expect(isIvritModel("medium")).toBe(false);
    expect(isIvritModel("small")).toBe(false);
    expect(isIvritModel("")).toBe(false);
    expect(isIvritModel("constructor")).toBe(false);
  });

  it("downloads each ivrit.ai model from its own ivrit-ai Hugging Face repo", () => {
    for (const url of Object.values(IVRIT_MODEL_URLS)) {
      expect(url).toMatch(/^https:\/\/huggingface\.co\/ivrit-ai\/whisper-[\w-]+-ggml\/resolve\/main\/[\w.-]+\.bin$/);
    }
  });
});
