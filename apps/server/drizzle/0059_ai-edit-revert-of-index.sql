-- Indexes note_ai_edits.revert_of, which its ON DELETE CASCADE looks up for every deleted edit (the per-note trim, note purge, group delete).
-- Rollback: earlier versions don't depend on this index, so it can stay.
CREATE INDEX "note_ai_edits_revert_of_idx" ON "note_ai_edits" USING btree ("revert_of") WHERE "note_ai_edits"."revert_of" is not null;