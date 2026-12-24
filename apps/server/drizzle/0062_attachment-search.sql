ALTER TABLE "note_search_state" ADD COLUMN "upload_ids" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "note_search_state" ADD COLUMN "attachment_units" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "note_search_state" ADD COLUMN "attachment_capped" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "note_search_state" ADD COLUMN "attachments_dirty" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "note_search_state_dirty_idx" ON "note_search_state" USING btree ("note_id") WHERE "note_search_state"."attachments_dirty";