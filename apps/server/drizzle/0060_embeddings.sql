CREATE TABLE "ai_embedding_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"active_model_id" uuid,
	"target_model_id" uuid,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_embedding_state_singleton_chk" CHECK ("ai_embedding_state"."singleton")
);
--> statement-breakpoint
CREATE TABLE "note_embeddings" (
	"model_id" uuid NOT NULL,
	"note_id" uuid NOT NULL,
	"section_id" text NOT NULL,
	"source_hash" text NOT NULL,
	"dims" integer NOT NULL,
	"vector" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_embeddings_pk" PRIMARY KEY("model_id","note_id","section_id"),
	CONSTRAINT "note_embeddings_dims_chk" CHECK ("note_embeddings"."dims" > 0 and octet_length("note_embeddings"."vector") = "note_embeddings"."dims" * 4)
);
--> statement-breakpoint
ALTER TABLE "ai_embedding_state" ADD CONSTRAINT "ai_embedding_state_active_model_id_ai_models_id_fk" FOREIGN KEY ("active_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_embedding_state" ADD CONSTRAINT "ai_embedding_state_target_model_id_ai_models_id_fk" FOREIGN KEY ("target_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_embeddings" ADD CONSTRAINT "note_embeddings_model_id_ai_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."ai_models"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_embeddings" ADD CONSTRAINT "note_embeddings_note_id_notes_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_embeddings_note_idx" ON "note_embeddings" USING btree ("note_id");