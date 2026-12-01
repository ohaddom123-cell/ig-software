import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-utils";
import { getNotificationProvider } from "@/lib/notifications";

/**
 * "Send test email" on the Settings page: one sample reminder through the
 * configured provider, so the email setup can be checked without waiting
 * for a real approved post. Ignores REMINDERS_LIVE on purpose — this is how
 * the setup is checked before reminders are switched on.
 */
export async function POST() {
  let provider;
  try {
    provider = getNotificationProvider();
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : "Notifications aren't configured.", 500);
  }

  const result = await provider.send({
    clientName: "בדיקה",
    platform: "instagram",
    scheduledForLocal: new Intl.DateTimeFormat("he-IL", {
      timeZone: "Asia/Jerusalem",
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date()),
    contentConcept: "בדיקה של מיילי התזכורות",
    approvedCaption: "זה מייל בדיקה מ-ig-software. אם הוא הגיע, התזכורות במייל עובדות.",
  });

  if (!result.success) return jsonError(result.error ?? "Sending failed.", 502);
  return NextResponse.json({ provider: provider.name });
}
