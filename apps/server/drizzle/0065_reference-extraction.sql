CREATE TABLE "space_item_extractions" (
	"item_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"extractor_version" smallint,
	"tool_release" text,
	"flavor" text,
	"error_code" text,
	"chars" integer DEFAULT 0 NOT NULL,
	"page_count" integer,
	"pages_without_text" integer DEFAULT 0 NOT NULL,
	"truncated_reason" text,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"claimed_at" timestamp with time zone,
	"reextract_requested_at" timestamp with time zone,
	"extracted_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_item_extractions_status_chk" CHECK ("space_item_extractions"."status" in ('pending', 'done', 'partial', 'failed', 'unsupported')),
	CONSTRAINT "space_item_extractions_version_chk" CHECK ("space_item_extractions"."status" = 'pending' or "space_item_extractions"."extractor_version" is not null),
	CONSTRAINT "space_item_extractions_flavor_chk" CHECK ("space_item_extractions"."flavor" is null or "space_item_extractions"."flavor" in ('standard', 'ocr')),
	CONSTRAINT "space_item_extractions_truncated_reason_chk" CHECK ("space_item_extractions"."truncated_reason" is null or "space_item_extractions"."truncated_reason" in ('max_pages', 'max_chars', 'max_segments', 'time'))
);
--> statement-breakpoint
CREATE TABLE "space_item_segments" (
	"item_id" uuid NOT NULL,
	"ord" integer NOT NULL,
	"kind" text NOT NULL,
	"number" integer NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"format" text NOT NULL,
	"source" text NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "space_item_segments_item_id_ord_pk" PRIMARY KEY("item_id","ord"),
	CONSTRAINT "space_item_segments_kind_number_uq" UNIQUE("item_id","kind","number"),
	CONSTRAINT "space_item_segments_kind_chk" CHECK ("space_item_segments"."kind" in ('page', 'slide', 'sheet', 'section')),
	CONSTRAINT "space_item_segments_number_chk" CHECK ("space_item_segments"."number" >= 1),
	CONSTRAINT "space_item_segments_format_chk" CHECK ("space_item_segments"."format" in ('text', 'markdown')),
	CONSTRAINT "space_item_segments_source_chk" CHECK ("space_item_segments"."source" in ('text_layer', 'ocr', 'vlm', 'none'))
);
--> statement-breakpoint
ALTER TABLE "space_item_extractions" ADD CONSTRAINT "space_item_extractions_item_id_space_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."space_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_item_segments" ADD CONSTRAINT "space_item_segments_item_fk" FOREIGN KEY ("item_id") REFERENCES "public"."space_item_extractions"("item_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_item_segments_text_trgm_idx" ON "space_item_segments" USING gin (lower("text") gin_trgm_ops);