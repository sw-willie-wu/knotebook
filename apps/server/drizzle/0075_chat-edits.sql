CREATE TABLE "ai_edit_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"note_id" uuid NOT NULL,
	"message_id" uuid,
	"ord" integer NOT NULL,
	"kind" text NOT NULL,
	"base_ids" text[] DEFAULT '{}' NOT NULL,
	"base_fps" text[] DEFAULT '{}' NOT NULL,
	"prev_id" text,
	"next_id" text,
	"blocks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"left_out" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"automatic" boolean DEFAULT false NOT NULL,
	"reason" text,
	"edit_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_edit_suggestions_kind_chk" CHECK ("ai_edit_suggestions"."kind" in ('rewrite','insert','delete')),
	CONSTRAINT "ai_edit_suggestions_state_chk" CHECK ("ai_edit_suggestions"."state" in ('pending','applied','dropped')),
	CONSTRAINT "ai_edit_suggestions_reason_chk" CHECK ("ai_edit_suggestions"."reason" in ('site_off','not_named','limit','changed','failed')),
	CONSTRAINT "ai_edit_suggestions_base_chk" CHECK (cardinality("ai_edit_suggestions"."base_ids") = cardinality("ai_edit_suggestions"."base_fps")),
	CONSTRAINT "ai_edit_suggestions_insert_chk" CHECK (("ai_edit_suggestions"."kind" = 'insert') = (cardinality("ai_edit_suggestions"."base_ids") = 0)),
	CONSTRAINT "ai_edit_suggestions_edit_chk" CHECK ("ai_edit_suggestions"."edit_id" is null or "ai_edit_suggestions"."state" = 'applied')
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "chat_edit_own_note" text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "chat_edit_shared_note" text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_edit_suggestions" ADD CONSTRAINT "ai_edit_suggestions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_edit_suggestions" ADD CONSTRAINT "ai_edit_suggestions_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_edit_suggestions" ADD CONSTRAINT "ai_edit_suggestions_message_id_ai_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."ai_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_edit_suggestions" ADD CONSTRAINT "ai_edit_suggestions_edit_id_note_ai_edits_id_fk" FOREIGN KEY ("edit_id") REFERENCES "public"."note_ai_edits"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_edit_suggestions_pending_idx" ON "ai_edit_suggestions" USING btree ("user_id","note_id") WHERE "ai_edit_suggestions"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "ai_edit_suggestions_message_idx" ON "ai_edit_suggestions" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "ai_edit_suggestions_note_idx" ON "ai_edit_suggestions" USING btree ("note_id");--> statement-breakpoint
CREATE INDEX "ai_edit_suggestions_edit_idx" ON "ai_edit_suggestions" USING btree ("edit_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_chat_edit_own_note_chk" CHECK ("users"."chat_edit_own_note" in ('ask','auto'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_chat_edit_shared_note_chk" CHECK ("users"."chat_edit_shared_note" in ('ask','auto'));