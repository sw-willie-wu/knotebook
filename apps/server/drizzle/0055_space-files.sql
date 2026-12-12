-- Adds space_items (files and links kept per user or group space), note_references and note_reference_events.
-- Rollback: earlier versions ignore these three tables and boot with them in place, but they can't delete a group that has library items (space_items.group_id is RESTRICT, so it answers group_not_empty in both modes), and their storage quota doesn't count library files, so a space can go over its plan. Delete those groups' library items before rolling back, or delete those groups after upgrading again.
CREATE TABLE "note_reference_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"note_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"token_id" uuid,
	"agent_label" text,
	"action" text NOT NULL,
	"source" text NOT NULL,
	"reference_id" uuid,
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"revert_of" uuid,
	"reverted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_reference_events_action_chk" CHECK ("note_reference_events"."action" in ('add','remove','upload','add_link','revert')),
	CONSTRAINT "note_reference_events_source_chk" CHECK ("note_reference_events"."source" in ('web','mcp','transfer')),
	CONSTRAINT "note_reference_events_target_kind_chk" CHECK ("note_reference_events"."target_kind" in ('note','file','link')),
	CONSTRAINT "note_reference_events_revert_chk" CHECK (("note_reference_events"."action" = 'revert') = ("note_reference_events"."revert_of" is not null)),
	CONSTRAINT "note_reference_events_reference_chk" CHECK ("note_reference_events"."action" in ('add','upload','add_link') or "note_reference_events"."reference_id" is null)
);
--> statement-breakpoint
CREATE TABLE "note_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"note_id" uuid NOT NULL,
	"target_note_id" uuid,
	"target_item_id" uuid,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_references_target_chk" CHECK (("note_references"."target_note_id" is null) <> ("note_references"."target_item_id" is null)),
	CONSTRAINT "note_references_not_self_chk" CHECK ("note_references"."target_note_id" is distinct from "note_references"."note_id")
);
--> statement-breakpoint
CREATE TABLE "space_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid,
	"group_id" uuid,
	"kind" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"file_name" text,
	"mime" text,
	"size" bigint,
	"url" text,
	"title" text,
	CONSTRAINT "space_items_kind_chk" CHECK ("space_items"."kind" in ('file','link')),
	CONSTRAINT "space_items_space_chk" CHECK (("space_items"."owner_id" is null) <> ("space_items"."group_id" is null)),
	CONSTRAINT "space_items_file_chk" CHECK ("space_items"."kind" <> 'file' or ("space_items"."mime" is not null and "space_items"."size" is not null and "space_items"."size" >= 0 and "space_items"."url" is null and "space_items"."title" is null)),
	CONSTRAINT "space_items_link_chk" CHECK ("space_items"."kind" <> 'link' or ("space_items"."url" is not null and "space_items"."mime" is null and "space_items"."size" is null and "space_items"."file_name" is null)),
	CONSTRAINT "space_items_url_len_chk" CHECK ("space_items"."url" is null or length("space_items"."url") between 1 and 2000),
	CONSTRAINT "space_items_title_len_chk" CHECK ("space_items"."title" is null or length("space_items"."title") between 1 and 200),
	CONSTRAINT "space_items_file_name_len_chk" CHECK ("space_items"."file_name" is null or octet_length("space_items"."file_name") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "note_reference_events" ADD CONSTRAINT "note_reference_events_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_reference_events" ADD CONSTRAINT "note_reference_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_reference_events" ADD CONSTRAINT "note_reference_events_token_id_api_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."api_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_reference_events" ADD CONSTRAINT "note_reference_events_reference_id_note_references_id_fk" FOREIGN KEY ("reference_id") REFERENCES "public"."note_references"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_reference_events" ADD CONSTRAINT "note_reference_events_revert_of_note_reference_events_id_fk" FOREIGN KEY ("revert_of") REFERENCES "public"."note_reference_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_references" ADD CONSTRAINT "note_references_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_references" ADD CONSTRAINT "note_references_target_note_id_notes_id_fk" FOREIGN KEY ("target_note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_references" ADD CONSTRAINT "note_references_target_item_id_space_items_id_fk" FOREIGN KEY ("target_item_id") REFERENCES "public"."space_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_references" ADD CONSTRAINT "note_references_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_items" ADD CONSTRAINT "space_items_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_items" ADD CONSTRAINT "space_items_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_items" ADD CONSTRAINT "space_items_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_reference_events_note_created_idx" ON "note_reference_events" USING btree ("note_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "note_reference_events_reference_idx" ON "note_reference_events" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "note_references_note_target_note_idx" ON "note_references" USING btree ("note_id","target_note_id") WHERE "note_references"."target_note_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "note_references_note_target_item_idx" ON "note_references" USING btree ("note_id","target_item_id") WHERE "note_references"."target_item_id" is not null;--> statement-breakpoint
CREATE INDEX "note_references_target_note_idx" ON "note_references" USING btree ("target_note_id");--> statement-breakpoint
CREATE INDEX "note_references_target_item_idx" ON "note_references" USING btree ("target_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "space_items_owner_url_idx" ON "space_items" USING btree ("owner_id","url") WHERE "space_items"."kind" = 'link' and "space_items"."owner_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "space_items_group_url_idx" ON "space_items" USING btree ("group_id","url") WHERE "space_items"."kind" = 'link' and "space_items"."group_id" is not null;--> statement-breakpoint
CREATE INDEX "space_items_owner_idx" ON "space_items" USING btree ("owner_id","created_at") WHERE "space_items"."owner_id" is not null;--> statement-breakpoint
CREATE INDEX "space_items_group_idx" ON "space_items" USING btree ("group_id","created_at") WHERE "space_items"."group_id" is not null;