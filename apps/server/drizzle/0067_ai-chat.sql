CREATE TABLE "ai_conversation_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"target_note_id" uuid,
	"target_item_id" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_conversation_references_target_chk" CHECK (num_nonnulls("ai_conversation_references"."target_note_id", "ai_conversation_references"."target_item_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "ai_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_conversations_title_chk" CHECK ("ai_conversations"."title" is null or char_length("ai_conversations"."title") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "ai_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"status" text NOT NULL,
	"code" text,
	"source_note_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_messages_role_chk" CHECK ("ai_messages"."role" in ('user','assistant')),
	CONSTRAINT "ai_messages_text_chk" CHECK (("ai_messages"."role" = 'user' and char_length("ai_messages"."text") between 1 and 8000) or ("ai_messages"."role" = 'assistant' and char_length("ai_messages"."text") <= 40000)),
	CONSTRAINT "ai_messages_status_chk" CHECK ("ai_messages"."status" in ('complete','stopped','error')),
	CONSTRAINT "ai_messages_sources_chk" CHECK (cardinality("ai_messages"."source_note_ids") <= 120)
);
--> statement-breakpoint
ALTER TABLE "site_settings" ADD COLUMN "ai_chat_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "site_settings" ADD COLUMN "ai_chat_retention_days" integer DEFAULT 90;--> statement-breakpoint
ALTER TABLE "ai_conversation_references" ADD CONSTRAINT "ai_conversation_references_conversation_id_ai_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversation_references" ADD CONSTRAINT "ai_conversation_references_target_note_id_notes_id_fk" FOREIGN KEY ("target_note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversation_references" ADD CONSTRAINT "ai_conversation_references_target_item_id_space_items_id_fk" FOREIGN KEY ("target_item_id") REFERENCES "public"."space_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_ai_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_conversation_references_note_uq" ON "ai_conversation_references" USING btree ("conversation_id","target_note_id") WHERE "ai_conversation_references"."target_note_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_conversation_references_item_uq" ON "ai_conversation_references" USING btree ("conversation_id","target_item_id") WHERE "ai_conversation_references"."target_item_id" is not null;--> statement-breakpoint
CREATE INDEX "ai_conversation_references_conversation_idx" ON "ai_conversation_references" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "ai_conversation_references_target_note_idx" ON "ai_conversation_references" USING btree ("target_note_id");--> statement-breakpoint
CREATE INDEX "ai_conversation_references_target_item_idx" ON "ai_conversation_references" USING btree ("target_item_id");--> statement-breakpoint
CREATE INDEX "ai_conversations_user_updated_idx" ON "ai_conversations" USING btree ("user_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_conversations_updated_idx" ON "ai_conversations" USING btree ("updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_messages_conversation_seq_idx" ON "ai_messages" USING btree ("conversation_id","seq");--> statement-breakpoint
ALTER TABLE "site_settings" ADD CONSTRAINT "site_settings_ai_chat_retention_chk" CHECK ("site_settings"."ai_chat_retention_days" is null or "site_settings"."ai_chat_retention_days" between 1 and 3650);