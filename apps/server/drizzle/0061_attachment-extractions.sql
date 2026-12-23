CREATE TABLE "attachment_extractions" (
	"upload_id" uuid PRIMARY KEY NOT NULL,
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
	CONSTRAINT "attachment_extractions_status_chk" CHECK ("attachment_extractions"."status" in ('pending', 'done', 'partial', 'failed', 'unsupported')),
	CONSTRAINT "attachment_extractions_version_chk" CHECK ("attachment_extractions"."status" = 'pending' or "attachment_extractions"."extractor_version" is not null),
	CONSTRAINT "attachment_extractions_flavor_chk" CHECK ("attachment_extractions"."flavor" is null or "attachment_extractions"."flavor" in ('standard', 'ocr')),
	CONSTRAINT "attachment_extractions_truncated_reason_chk" CHECK ("attachment_extractions"."truncated_reason" is null or "attachment_extractions"."truncated_reason" in ('max_pages', 'max_chars', 'max_segments', 'time'))
);
--> statement-breakpoint
CREATE TABLE "attachment_segments" (
	"upload_id" uuid NOT NULL,
	"ord" integer NOT NULL,
	"kind" text NOT NULL,
	"number" integer NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"format" text NOT NULL,
	"source" text NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "attachment_segments_upload_id_ord_pk" PRIMARY KEY("upload_id","ord"),
	CONSTRAINT "attachment_segments_kind_number_uq" UNIQUE("upload_id","kind","number"),
	CONSTRAINT "attachment_segments_kind_chk" CHECK ("attachment_segments"."kind" in ('page', 'slide', 'sheet', 'section')),
	CONSTRAINT "attachment_segments_number_chk" CHECK ("attachment_segments"."number" >= 1),
	CONSTRAINT "attachment_segments_format_chk" CHECK ("attachment_segments"."format" in ('text', 'markdown')),
	CONSTRAINT "attachment_segments_source_chk" CHECK ("attachment_segments"."source" in ('text_layer', 'ocr', 'vlm', 'none'))
);
--> statement-breakpoint
ALTER TABLE "site_settings" ADD COLUMN "attachment_ocr_mode" text DEFAULT 'sidecar' NOT NULL;--> statement-breakpoint
ALTER TABLE "attachment_extractions" ADD CONSTRAINT "attachment_extractions_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."uploads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attachment_segments" ADD CONSTRAINT "attachment_segments_upload_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."attachment_extractions"("upload_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachment_extractions_pending_idx" ON "attachment_extractions" USING btree ("status") WHERE "attachment_extractions"."status" = 'pending';--> statement-breakpoint
ALTER TABLE "site_settings" ADD CONSTRAINT "site_settings_attachment_ocr_mode_chk" CHECK ("site_settings"."attachment_ocr_mode" in ('off', 'sidecar', 'model'));