ALTER TABLE "reel_items" ADD COLUMN "clip_ranges" jsonb;--> statement-breakpoint
ALTER TABLE "reel_items" ADD COLUMN "title" text DEFAULT '' NOT NULL;