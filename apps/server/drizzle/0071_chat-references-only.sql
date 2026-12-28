ALTER TABLE "ai_conversations" ADD COLUMN "references_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD COLUMN "without_references" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "chat_references_only" boolean DEFAULT false NOT NULL;