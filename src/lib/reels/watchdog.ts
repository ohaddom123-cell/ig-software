import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { requeueAbandonedReelJobs } from "./jobQueue";
import { triggerReelWorker } from "./triggerWorker";

/** How long a queued job may wait for a worker before it's nudged again. */
export const UNSTARTED_NUDGE_MINUTES = 10;

/**
 * Marks queued jobs that have waited longer than UNSTARTED_NUDGE_MINUTES
 * without a worker picking them up (their trigger failed or never ran), and
 * resets their wait so the same job isn't nudged again for that long.
 * Returns how many were marked.
 */
export async function nudgeWaitingReelJobs(): Promise<number> {
  const result = await db.execute(sql`
    UPDATE reel_items
    SET updated_at = now()
    WHERE status = 'uploaded'
      AND updated_at < now() - make_interval(mins => ${UNSTARTED_NUDGE_MINUTES})
    RETURNING id
  `);
  return Array.from(result as unknown as ArrayLike<unknown>).length;
}

/**
 * Starts a worker if any job needs one: a job whose worker was killed, or a
 * queued job nobody picked up. Called from the reels list the page polls;
 * a failed start is logged and shown on the waiting jobs, never thrown, so
 * it can't break the page.
 */
export async function startWorkerIfJobsNeedIt(): Promise<void> {
  const waiting = (await requeueAbandonedReelJobs()) + (await nudgeWaitingReelJobs());
  if (waiting === 0) return;
  try {
    await triggerReelWorker();
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("Failed to start the reel worker for waiting jobs:", err);
    await db.execute(sql`
      UPDATE reel_items
      SET error_message = ${`Still queued — the last attempt to start processing failed (${message}). It will retry automatically.`}
      WHERE status = 'uploaded'
    `);
  }
}
