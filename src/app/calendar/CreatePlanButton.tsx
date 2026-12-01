"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function CreatePlanButton({ clientId, weekStart }: { clientId: string; weekStart: string }) {
  const router = useRouter();
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function create() {
    setWorking(true);
    setMessage(null);
    try {
      const res = await fetch("/api/plans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, weekStart }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage(data.error ?? "Couldn't create the plan.");
        return;
      }
      if (data.generatedCount === 0) {
        setMessage("No posting times left in this week — try next week.");
        return;
      }
      router.refresh();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Network error.");
    } finally {
      setWorking(false);
    }
  }

  return (
    <>
      <button
        onClick={create}
        disabled={working}
        className="rounded-md bg-teal-700 px-3 py-1 text-xs font-medium text-white hover:bg-teal-800 disabled:opacity-50"
      >
        {working ? "Writing the plan… about a minute" : "Create plan"}
      </button>
      {message && <span className="text-xs text-red-700">{message}</span>}
    </>
  );
}
