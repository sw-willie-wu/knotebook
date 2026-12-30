CREATE TABLE "ai_conversation_summaries" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"from_seq" integer NOT NULL,
	"through_seq" integer NOT NULL,
	"text" text NOT NULL,
	"at_seq" integer NOT NULL,
	"usage" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_conversation_summaries_text_chk" CHECK (char_length("ai_conversation_summaries"."text") between 1 and 8000)
);
--> statement-breakpoint
ALTER TABLE "ai_messages" ADD COLUMN "usage" jsonb;--> statement-breakpoint
ALTER TABLE "ai_models" ADD COLUMN "context_tokens" integer;--> statement-breakpoint
ALTER TABLE "ai_conversation_summaries" ADD CONSTRAINT "ai_conversation_summaries_conversation_id_ai_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_usage_chk" CHECK ("ai_messages"."usage" is null or ("ai_messages"."role" = 'assistant' and jsonb_typeof("ai_messages"."usage") = 'object' and char_length("ai_messages"."usage"::text) <= 2000));--> statement-breakpoint
ALTER TABLE "ai_models" ADD CONSTRAINT "ai_models_context_tokens_chk" CHECK ("ai_models"."context_tokens" between 16384 and 10000000);