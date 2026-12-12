-- Adds transfer_tokens.space_item_id and the space_file_download purpose, for a token that downloads one library file a note references.
-- Rollback: earlier versions never read space_item_id and refuse a space_file_download token as the wrong purpose, so the column and the wider checks can stay.
ALTER TABLE "transfer_tokens" DROP CONSTRAINT "transfer_tokens_purpose_chk";--> statement-breakpoint
ALTER TABLE "transfer_tokens" ADD COLUMN "space_item_id" uuid;--> statement-breakpoint
ALTER TABLE "transfer_tokens" ADD CONSTRAINT "transfer_tokens_space_item_id_space_items_id_fk" FOREIGN KEY ("space_item_id") REFERENCES "public"."space_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transfer_tokens_space_item_idx" ON "transfer_tokens" USING btree ("space_item_id") WHERE "transfer_tokens"."space_item_id" is not null;--> statement-breakpoint
ALTER TABLE "transfer_tokens" ADD CONSTRAINT "transfer_tokens_space_item_chk" CHECK (("transfer_tokens"."purpose" = 'space_file_download') = ("transfer_tokens"."space_item_id" is not null));--> statement-breakpoint
ALTER TABLE "transfer_tokens" ADD CONSTRAINT "transfer_tokens_purpose_chk" CHECK ("transfer_tokens"."purpose" in ('upload','download','bulk','space_file_download'));