ALTER TABLE "note_ai_edits" DROP CONSTRAINT "note_ai_edits_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "note_comments" DROP CONSTRAINT "note_comments_author_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "note_reference_events" DROP CONSTRAINT "note_reference_events_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "note_ai_edits" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "note_comments" ALTER COLUMN "author_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "note_reference_events" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "note_ai_edits" ADD CONSTRAINT "note_ai_edits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_comments" ADD CONSTRAINT "note_comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_reference_events" ADD CONSTRAINT "note_reference_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;