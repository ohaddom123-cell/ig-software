"use client";

import { useState } from "react";

export function TestEmailButton() {
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function send() {
    setSending(true);
    setMessage(null);
    try {
      const res = await fetch("/api/notifications/test", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage({ ok: false, text: data.error ?? "Couldn't send the test email." });
      } else if (data.provider === "dryrun") {
        setMessage({ ok: false, text: "Dry run: nothing was sent, because the provider is \"dryrun\"." });
      } else {
        setMessage({ ok: true, text: "Test email sent. Check the inbox (and the spam folder)." });
      }
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : "Network error." });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <button
        onClick={send}
        disabled={sending}
        className="rounded-md bg-teal-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-800 disabled:opacity-50"
      >
        {sending ? "Sending…" : "Send test email"}
      </button>
      {message && <span className={`text-xs ${message.ok ? "text-emerald-700" : "text-red-700"}`}>{message.text}</span>}
    </div>
  );
}
