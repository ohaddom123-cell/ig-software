import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { contentItems, weeklyBriefs } from "@/db/schema";
import { createTestClient, addSchedule } from "./helpers";

const create = vi.fn();

vi.mock("@/lib/anthropic", () => ({
  getAnthropicClient: () => ({ beta: { messages: { create } } }),
  GENERATION_MODEL: "claude-sonnet-5-5",
}));

const { generatePlanForWeek, submitWeeklyBrief } = await import("@/lib/generation/submitWeeklyBrief");
const { generateDueWeeklyBriefs, nextWeekStart } = await import("@/lib/generation/generateDueWeeklyBriefs");

const oneItem = {
  stop_reason: "tool_use",
  content: [
    {
      type: "tool_use",
      name: "generate_weekly_content",
      input: {
        items: [
          {
            slotIndex: 0,
            contentConcept: "concept",
            draftCaption: "caption",
            cta: null,
            sourceReference: "brief",
            needsClarification: false,
            clarificationNote: null,
          },
        ],
      },
    },
  ],
};

beforeEach(() => {
  create.mockReset();
  create.mockResolvedValue(oneItem);
});

async function clientWithOneSlot() {
  const client = await createTestClient();
  await addSchedule(client.id, { weekday: 1, postingTime: "09:00" });
  return client;
}

async function writeBrief(clientId: string, weekStart: string, rawIdeas: string) {
  await db.insert(weeklyBriefs).values({ clientId, weekStart, rawIdeas });
}

async function briefFor(clientId: string, weekStart: string) {
  const [brief] = await db
    .select()
    .from(weeklyBriefs)
    .where(and(eq(weeklyBriefs.clientId, clientId), eq(weeklyBriefs.weekStart, weekStart)));
  return brief!;
}

const promptSent = () => JSON.stringify(create.mock.calls[0]![0].messages);

describe("generatePlanForWeek", () => {
  it("plans from the brief already written for that week instead of blanking it", async () => {
    const client = await clientWithOneSlot();
    await writeBrief(client.id, "2030-03-03", "promote the spring menu");

    const result = await generatePlanForWeek(client.id, "2030-03-03");

    expect(result.generatedCount).toBe(1);
    expect(promptSent()).toContain("promote the spring menu");
    expect((await briefFor(client.id, "2030-03-03")).rawIdeas).toBe("promote the spring menu");
  });

  it("plans from the client profile alone when no brief exists", async () => {
    const client = await clientWithOneSlot();

    const result = await generatePlanForWeek(client.id, "2030-03-03");

    expect(result.generatedCount).toBe(1);
    const items = await db.select().from(contentItems).where(eq(contentItems.clientId, client.id));
    expect(items).toHaveLength(1);
  });
});

describe("weekly auto-planning", () => {
  it("keeps ideas typed into next week's brief", async () => {
    const client = await clientWithOneSlot();
    const weekStart = nextWeekStart();
    await writeBrief(client.id, weekStart, "launch the new treatment");

    await generateDueWeeklyBriefs();

    expect((await briefFor(client.id, weekStart)).rawIdeas).toBe("launch the new treatment");
    expect(promptSent()).toContain("launch the new treatment");
  });
});

describe("past posting times", () => {
  it("are never planned, so a week that's already over generates nothing", async () => {
    const client = await clientWithOneSlot();

    const result = await submitWeeklyBrief({
      clientId: client.id,
      weekStart: "2020-03-01",
      rawIdeas: "",
      promotions: "",
      events: "",
      additionalInstructions: "",
    });

    expect(result.generatedCount).toBe(0);
    expect(create).not.toHaveBeenCalled();
  });
});
