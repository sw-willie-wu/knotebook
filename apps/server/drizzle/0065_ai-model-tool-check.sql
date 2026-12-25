ALTER TABLE "ai_models" ADD COLUMN "tool_check" text;--> statement-breakpoint
ALTER TABLE "ai_models" ADD COLUMN "tool_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_models" ADD COLUMN "tool_check_fingerprint" text;--> statement-breakpoint
ALTER TABLE "ai_models" ADD CONSTRAINT "ai_models_tool_check_chk" CHECK ("ai_models"."tool_check" is null or "ai_models"."tool_check" in ('supported','unsupported','inconclusive'));