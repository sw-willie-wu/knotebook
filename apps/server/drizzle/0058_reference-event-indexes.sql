-- Indexes note_reference_events.revert_of, which its ON DELETE CASCADE looks up for every deleted event, note_reference_events.target_id, which a group transfer's link merge updates by,
-- and note_references.note_id alone, which purges, the FK cascade and the per-note reference count look up (the existing (note_id, …) indexes are partial).
-- Rollback: earlier versions don't depend on these indexes, so they can stay.
CREATE INDEX "note_reference_events_revert_of_idx" ON "note_reference_events" USING btree ("revert_of") WHERE "note_reference_events"."revert_of" is not null;--> statement-breakpoint
CREATE INDEX "note_reference_events_target_idx" ON "note_reference_events" USING btree ("target_id");--> statement-breakpoint
CREATE INDEX "note_references_note_idx" ON "note_references" USING btree ("note_id");