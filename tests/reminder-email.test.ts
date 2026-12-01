import { describe, expect, it } from "vitest";
import { renderReminderBody, renderReminderSubject } from "@/lib/notifications/provider";

const payload = {
  clientName: "yarden clinic",
  platform: "instagram",
  scheduledForLocal: "יום שבת, 5 בדצמבר, 18:00",
  contentConcept: "טיפול פנים לחורף",
  approvedCaption: "הכיתוב המאושר של הפוסט",
};

describe("reminder email", () => {
  it("names the client and the posting time in the subject", () => {
    const subject = renderReminderSubject(payload);
    expect(subject).toContain("yarden clinic");
    expect(subject).toContain("18:00");
  });

  it("carries the approved caption so it can be copied straight from the email", () => {
    const body = renderReminderBody(payload);
    expect(body).toContain("הכיתוב המאושר של הפוסט");
    expect(body).toContain("טיפול פנים לחורף");
    expect(body).toContain("instagram");
  });
});
