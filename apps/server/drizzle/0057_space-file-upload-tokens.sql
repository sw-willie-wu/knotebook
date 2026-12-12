-- Adds the space_file_upload purpose, a token that uploads one file into a note's space library and, like an upload token, is marked consumed.
-- Rollback: earlier versions refuse a space_file_upload token as the wrong purpose, so the wider checks can stay.
ALTER TABLE "transfer_tokens" DROP CONSTRAINT "transfer_tokens_purpose_chk";--> statement-breakpoint
ALTER TABLE "transfer_tokens" DROP CONSTRAINT "transfer_tokens_consumed_chk";--> statement-breakpoint
ALTER TABLE "transfer_tokens" ADD CONSTRAINT "transfer_tokens_purpose_chk" CHECK ("transfer_tokens"."purpose" in ('upload','download','bulk','space_file_download','space_file_upload'));--> statement-breakpoint
ALTER TABLE "transfer_tokens" ADD CONSTRAINT "transfer_tokens_consumed_chk" CHECK ("transfer_tokens"."purpose" in ('upload','space_file_upload') or "transfer_tokens"."consumed_at" is null);