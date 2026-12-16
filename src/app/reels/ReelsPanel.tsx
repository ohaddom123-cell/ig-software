"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { uploadFileToSignedUrl } from "@/lib/storage/browserClient";
import { clipRangesFromSelection, isCaptionKept } from "@/lib/reels/clip";
import { totalKeptDurationMs } from "@/lib/reels/segments";

const MAX_TITLE_LENGTH = 120;

interface ReelItem {
  id: string;
  clientId: string;
  rawFootageUrl: string;
  rawFootageStorageKey: string | null;
  status:
    | "uploaded"
    | "processing"
    | "downloading"
    | "transcribing"
    | "editing"
    | "rendering"
    | "uploading"
    | "ready_for_review"
    | "approved"
    | "rejected"
    | "failed";
  progressStage: string;
  errorMessage: string;
  signedOutputUrl: string | null;
  captions: { text: string; startMs: number; endMs: number; timestampMs: number | null; confidence: number | null }[] | null;
  keepSegments: { startMs: number; endMs: number }[] | null;
  clipRanges: { startMs: number; endMs: number }[] | null;
  title: string;
  createdAt: string;
}

function formatTimestamp(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

/** "New length 0:42 (12 of 58 lines)" for the editor, or why it can't save. */
function describeSelection(item: ReelItem, keep: boolean[]): string {
  if (!item.captions || !item.keepSegments) return "";
  const kept = keep.filter(Boolean).length;
  if (kept === 0) return "Keep at least one line.";
  const totalMs = totalKeptDurationMs(item.keepSegments);
  try {
    const ranges = clipRangesFromSelection(item.captions, keep, totalMs);
    const lengthMs = ranges ? totalKeptDurationMs(ranges) : totalMs;
    return `New length ${formatTimestamp(lengthMs)} (${kept} of ${keep.length} lines)`;
  } catch {
    return "";
  }
}

const STATUS_STYLES: Record<string, string> = {
  uploaded: "bg-slate-200 text-slate-600",
  processing: "bg-amber-100 text-amber-800",
  downloading: "bg-amber-100 text-amber-800",
  transcribing: "bg-amber-100 text-amber-800",
  editing: "bg-amber-100 text-amber-800",
  rendering: "bg-amber-100 text-amber-800",
  uploading: "bg-amber-100 text-amber-800",
  ready_for_review: "bg-blue-100 text-blue-700",
  approved: "bg-emerald-100 text-emerald-700",
  rejected: "bg-red-100 text-red-700",
  failed: "bg-red-100 text-red-700",
};

const STATUS_LABELS: Record<string, string> = {
  uploaded: "Queued",
  processing: "Processing…",
  downloading: "Downloading footage…",
  transcribing: "Transcribing (Hebrew)…",
  editing: "Cutting silences…",
  rendering: "Rendering captions…",
  uploading: "Uploading result…",
  ready_for_review: "Ready for review",
  approved: "Approved",
  rejected: "Rejected",
  failed: "Failed",
};

const IN_FLIGHT_STATUSES = new Set([
  "uploaded",
  "processing",
  "downloading",
  "transcribing",
  "editing",
  "rendering",
  "uploading",
]);

export function ReelsPanel({ clients }: { clients: { id: string; name: string }[] }) {
  const [clientId, setClientId] = useState(clients[0]?.id ?? "");
  const [mode, setMode] = useState<"upload" | "url">("upload");
  const [rawFootageUrl, setRawFootageUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<ReelItem[]>([]);

  const load = useCallback(async () => {
    const res = await fetch("/api/reels");
    if (res.ok) setItems(await res.json());
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Light polling only while something is actually in flight — no point
  // hammering the API once everything has settled into a final state.
  const hasInFlight = items.some((i) => IN_FLIGHT_STATUSES.has(i.status));
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (hasInFlight) {
      intervalRef.current = setInterval(load, 4000);
      return () => {
        if (intervalRef.current) clearInterval(intervalRef.current);
      };
    }
  }, [hasInFlight, load]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setUploadProgress(null);
    try {
      let body: { clientId: string; rawFootageUrl?: string; rawFootageStorageKey?: string };

      if (mode === "upload") {
        if (!file) {
          setError("Choose a video file first.");
          return;
        }
        setUploadProgress("Requesting upload URL…");
        const urlRes = await fetch("/api/reels/upload-url", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId, fileName: file.name }),
        });
        const urlData = await urlRes.json();
        if (!urlRes.ok) {
          setError(urlData.error ?? "Failed to get an upload URL.");
          return;
        }
        if (file.size > urlData.maxFileSizeMb * 1024 * 1024) {
          setError(`File is too large — max ${urlData.maxFileSizeMb}MB.`);
          return;
        }
        setUploadProgress("Uploading video…");
        await uploadFileToSignedUrl("reel-raw", urlData.key, urlData.token, file);
        body = { clientId, rawFootageStorageKey: urlData.key };
      } else {
        body = { clientId, rawFootageUrl };
      }

      setUploadProgress("Queuing for processing…");
      const res = await fetch("/api/reels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to queue reel");
        return;
      }
      setRawFootageUrl("");
      setFile(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error.");
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  }

  async function act(id: string, action: "approve" | "reject" | "reprocess") {
    const res = await fetch(`/api/reels/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    if (res.ok) await load();
  }

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTexts, setDraftTexts] = useState<string[]>([]);
  const [draftKeep, setDraftKeep] = useState<boolean[]>([]);
  const [draftTitle, setDraftTitle] = useState("");
  const [savingCaptions, setSavingCaptions] = useState(false);
  const [captionError, setCaptionError] = useState<string | null>(null);

  function startEditing(item: ReelItem) {
    setEditingId(item.id);
    setDraftTexts((item.captions ?? []).map((c) => c.text.trim()));
    setDraftKeep((item.captions ?? []).map((c) => isCaptionKept(c, item.clipRanges)));
    setDraftTitle(item.title ?? "");
    setCaptionError(null);
  }

  async function saveCaptions(id: string) {
    setSavingCaptions(true);
    setCaptionError(null);
    try {
      const res = await fetch(`/api/reels/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "edit_captions", texts: draftTexts, keep: draftKeep, title: draftTitle }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setCaptionError(data.error ?? "Couldn't save the captions.");
        return;
      }
      setEditingId(null);
      await load();
    } catch (err) {
      setCaptionError(err instanceof Error ? err.message : "Network error.");
    } finally {
      setSavingCaptions(false);
    }
  }

  return (
    <div>
      <form onSubmit={handleSubmit} className="mt-6 flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 bg-white p-4">
        <div>
          <label className="block text-xs font-medium text-slate-600">Client</label>
          <select
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            className="mt-1 rounded-md border border-slate-300 px-2 py-1.5 text-sm"
          >
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-600">Source</label>
          <div className="mt-1 flex overflow-hidden rounded-md border border-slate-300 text-sm">
            <button
              type="button"
              onClick={() => setMode("upload")}
              className={`px-3 py-1.5 ${mode === "upload" ? "bg-teal-700 text-white" : "bg-white text-slate-600"}`}
            >
              Upload file
            </button>
            <button
              type="button"
              onClick={() => setMode("url")}
              className={`px-3 py-1.5 ${mode === "url" ? "bg-teal-700 text-white" : "bg-white text-slate-600"}`}
            >
              Paste link
            </button>
          </div>
        </div>

        {mode === "upload" ? (
          <div className="min-w-[320px] flex-1">
            <label className="block text-xs font-medium text-slate-600">Video file</label>
            <input
              required
              type="file"
              accept="video/*"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="mt-1 w-full text-sm"
            />
          </div>
        ) : (
          <div className="min-w-[320px] flex-1">
            <label className="block text-xs font-medium text-slate-600">Raw footage URL</label>
            <input
              required
              type="url"
              value={rawFootageUrl}
              onChange={(e) => setRawFootageUrl(e.target.value)}
              placeholder="https://drive.google.com/... or any public video link"
              className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
            />
          </div>
        )}

        <button
          type="submit"
          disabled={submitting || !clientId}
          className="rounded-md bg-teal-700 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
        >
          {submitting ? (uploadProgress ?? "Working…") : "Process reel"}
        </button>
        {error && <p className="w-full text-sm text-red-600">{error}</p>}
      </form>

      <ul className="mt-6 space-y-3">
        {items.map((item) => {
          const client = clients.find((c) => c.id === item.clientId);
          return (
            <li key={item.id} className="rounded-lg border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-medium text-slate-900">
                  {client?.name ?? "Unknown client"} · {new Date(item.createdAt).toLocaleString()}
                </div>
                <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_STYLES[item.status]}`}>
                  {STATUS_LABELS[item.status] ?? item.status}
                </span>
              </div>

              {item.status === "failed" && (
                <div className="mt-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700">
                  {item.errorMessage}
                </div>
              )}

              {item.status !== "failed" && item.errorMessage && (
                <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
                  {item.errorMessage}
                </div>
              )}

              {item.signedOutputUrl && (item.status === "ready_for_review" || item.status === "approved") && (
                <video
                  src={item.signedOutputUrl}
                  controls
                  className="mt-3 max-h-[480px] rounded-md border border-slate-200"
                />
              )}

              {editingId === item.id && (
                <div className="mt-3 rounded-md border border-slate-200 bg-slate-50 p-3">
                  <label className="block text-xs font-medium text-slate-700">
                    Title (shown at the top of the reel — leave empty for none)
                  </label>
                  <input
                    dir="rtl"
                    value={draftTitle}
                    maxLength={MAX_TITLE_LENGTH}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    placeholder="לדוגמה: איך בוחרים יחצ״ן?"
                    className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm font-semibold"
                  />

                  <p className="mt-4 text-xs text-slate-600">
                    <strong>Keep only part of the video:</strong> uncheck the lines you don&apos;t want — that part of
                    the video is cut out together with its caption. To fix a wrong word, just edit the text. Clearing
                    a line&apos;s text removes only its caption, not the video.
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setDraftKeep((prev) => prev.map(() => true))}
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700"
                    >
                      Keep everything
                    </button>
                    <button
                      type="button"
                      onClick={() => setDraftKeep((prev) => prev.map(() => false))}
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700"
                    >
                      Uncheck all
                    </button>
                    <span className="text-slate-600">{describeSelection(item, draftKeep)}</span>
                  </div>
                  <ol className="mt-2 space-y-2">
                    {draftTexts.map((text, index) => {
                      const kept = draftKeep[index] ?? true;
                      return (
                        <li key={index} className={`flex items-center gap-2 ${kept ? "" : "opacity-50"}`}>
                          <input
                            type="checkbox"
                            checked={kept}
                            onChange={(e) =>
                              setDraftKeep((prev) => prev.map((k, i) => (i === index ? e.target.checked : k)))
                            }
                            aria-label={`Keep line ${index + 1} in the video`}
                            className="h-4 w-4 shrink-0 accent-teal-700"
                          />
                          <span className="w-10 shrink-0 text-xs tabular-nums text-slate-500">
                            {formatTimestamp(item.captions?.[index]?.startMs ?? 0)}
                          </span>
                          <input
                            dir="rtl"
                            value={text}
                            onChange={(e) =>
                              setDraftTexts((prev) => prev.map((t, i) => (i === index ? e.target.value : t)))
                            }
                            aria-label={`Caption ${index + 1}`}
                            className={`w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-sm ${kept ? "" : "line-through"}`}
                          />
                        </li>
                      );
                    })}
                  </ol>
                  {captionError && <p className="mt-2 text-xs text-red-600">{captionError}</p>}
                  <div className="mt-3 flex gap-2">
                    <button
                      onClick={() => saveCaptions(item.id)}
                      disabled={savingCaptions || !draftKeep.some(Boolean)}
                      className="rounded-md bg-teal-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-800 disabled:opacity-50"
                    >
                      {savingCaptions ? "Saving…" : "Save and re-render"}
                    </button>
                    <button
                      onClick={() => setEditingId(null)}
                      disabled={savingCaptions}
                      className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <div className="mt-3 flex gap-2">
                {item.status === "ready_for_review" && (
                  <>
                    <button
                      onClick={() => act(item.id, "approve")}
                      className="rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-800"
                    >
                      Approve
                    </button>
                    <button
                      onClick={() => act(item.id, "reject")}
                      className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
                    >
                      Reject
                    </button>
                    {item.captions && editingId !== item.id && (
                      <button
                        onClick={() => startEditing(item)}
                        className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700"
                      >
                        Edit reel (captions, cut, title)
                      </button>
                    )}
                  </>
                )}
                {item.status === "failed" && (
                  <button
                    onClick={() => act(item.id, "reprocess")}
                    className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700"
                  >
                    Retry
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
