import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { reelItems } from "@/db/schema";
import { createTestClient } from "./helpers";
import { STALE_CLAIM_MINUTES } from "@/lib/reels/jobQueue";

const triggerReelWorker = vi.fn();
vi.mock("@/lib/reels/triggerWorker", () => ({ triggerReelWorker }));

const { nudgeWaitingReelJobs, startWorkerIfJobsNeedIt, UNSTARTED_NUDGE_MINUTES } = await import("@/lib/reels/watchdog");

beforeEach(() => {
  triggerReelWorker.mockReset();
  triggerReelWorker.mockResolvedValue(undefined);
});

async function reel(overrides: Partial<typeof reelItems.$inferInsert> = {}, minutesAgo?: { updated?: number; claimed?: number }) {
  const client = await createTestClient();
  const [row] = await db
    .insert(reelItems)
    .values({ clientId: client.id, rawFootageUrl: "https://example.com/raw.mp4", ...overrides })
    .returning();
  if (minutesAgo?.updated !== undefined) {
    await db.execute(sql`UPDATE reel_items SET updated_at = now() - make_interval(mins => ${minutesAgo.updated}) WHERE id = ${row!.id}`);
  }
  if (minutesAgo?.claimed !== undefined) {
    await db.execute(sql`UPDATE reel_items SET claimed_at = now() - make_interval(mins => ${minutesAgo.claimed}) WHERE id = ${row!.id}`);
  }
  return row!;
}

describe("nudgeWaitingReelJobs", () => {
  it("picks up a queued job nobody started, then waits before nudging it again", async () => {
    await reel({}, { updated: UNSTARTED_NUDGE_MINUTES + 1 });

    expect(await nudgeWaitingReelJobs()).toBe(1);
    expect(await nudgeWaitingReelJobs()).toBe(0);
  });

  it("leaves a job that was just queued alone", async () => {
    await reel();
    expect(await nudgeWaitingReelJobs()).toBe(0);
  });
});

describe("startWorkerIfJobsNeedIt", () => {
  it("does nothing when no job is waiting", async () => {
    await reel({ status: "ready_for_review" }, { updated: 60 });
    await startWorkerIfJobsNeedIt();
    expect(triggerReelWorker).not.toHaveBeenCalled();
  });

  it("starts one worker for a job whose worker was killed", async () => {
    const job = await reel({ status: "rendering", claimedBy: "dead" }, { claimed: STALE_CLAIM_MINUTES + 1 });

    await startWorkerIfJobsNeedIt();

    expect(triggerReelWorker).toHaveBeenCalledTimes(1);
    const [row] = await db.select().from(reelItems).where(eq(reelItems.id, job.id));
    expect(row?.status).toBe("uploaded");
  });

  it("shows the failure on queued jobs when the worker can't start, without throwing", async () => {
    triggerReelWorker.mockRejectedValue(new Error("sandbox create failed"));
    const job = await reel({}, { updated: UNSTARTED_NUDGE_MINUTES + 1 });

    await expect(startWorkerIfJobsNeedIt()).resolves.toBeUndefined();

    const [row] = await db.select().from(reelItems).where(eq(reelItems.id, job.id));
    expect(row?.status).toBe("uploaded");
    expect(row?.errorMessage).toContain("sandbox create failed");
  });
});
