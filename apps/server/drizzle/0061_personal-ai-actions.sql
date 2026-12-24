CREATE TABLE "personal_ai_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"instruction" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "personal_ai_actions_name_chk" CHECK (char_length("personal_ai_actions"."name") between 1 and 40),
	CONSTRAINT "personal_ai_actions_instruction_chk" CHECK (char_length("personal_ai_actions"."instruction") between 1 and 500),
	CONSTRAINT "personal_ai_actions_position_chk" CHECK ("personal_ai_actions"."position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "personal_ai_actions" ADD CONSTRAINT "personal_ai_actions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "personal_ai_actions_user_name_idx" ON "personal_ai_actions" USING btree ("user_id",lower("name"));