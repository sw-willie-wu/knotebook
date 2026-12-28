CREATE TABLE "ai_chat_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" uuid NOT NULL,
	"title" text NOT NULL,
	"markdown" text NOT NULL,
	"group_id" uuid,
	"source_note_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"left_out" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"automatic" boolean DEFAULT false NOT NULL,
	"reason" text,
	"note_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_chat_notes_title_chk" CHECK (char_length("ai_chat_notes"."title") between 1 and 200),
	CONSTRAINT "ai_chat_notes_markdown_chk" CHECK (char_length("ai_chat_notes"."markdown") <= 40000),
	CONSTRAINT "ai_chat_notes_sources_chk" CHECK (cardinality("ai_chat_notes"."source_note_ids") <= 120),
	CONSTRAINT "ai_chat_notes_state_chk" CHECK ("ai_chat_notes"."state" in ('draft','created','dropped'))
);
--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD COLUMN "write_mode" text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "site_settings" ADD COLUMN "ai_chat_auto_group_writes" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "chat_write_mode" text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "chat_new_own_note" text DEFAULT 'auto' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "chat_new_group_note" text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_chat_notes" ADD CONSTRAINT "ai_chat_notes_message_id_ai_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."ai_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_chat_notes" ADD CONSTRAINT "ai_chat_notes_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_chat_notes" ADD CONSTRAINT "ai_chat_notes_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_chat_notes_message_idx" ON "ai_chat_notes" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "ai_chat_notes_note_idx" ON "ai_chat_notes" USING btree ("note_id");--> statement-breakpoint
CREATE INDEX "ai_chat_notes_group_idx" ON "ai_chat_notes" USING btree ("group_id");--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_write_mode_chk" CHECK ("ai_conversations"."write_mode" in ('ask','auto','custom'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_chat_write_mode_chk" CHECK ("users"."chat_write_mode" in ('ask','auto','custom'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_chat_new_own_note_chk" CHECK ("users"."chat_new_own_note" in ('ask','auto'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_chat_new_group_note_chk" CHECK ("users"."chat_new_group_note" in ('ask','auto'));