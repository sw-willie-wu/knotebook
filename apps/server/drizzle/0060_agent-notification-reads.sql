CREATE TABLE "agent_notification_reads" (
	"user_id" uuid NOT NULL,
	"agent_label" text NOT NULL,
	"read_ts" timestamp with time zone NOT NULL,
	"read_id" uuid NOT NULL,
	CONSTRAINT "agent_notification_reads_user_id_agent_label_pk" PRIMARY KEY("user_id","agent_label")
);
--> statement-breakpoint
ALTER TABLE "agent_notification_reads" ADD CONSTRAINT "agent_notification_reads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_agent_idx" ON "notifications" USING btree ("user_id","agent_label","created_at","id") WHERE "notifications"."agent_label" is not null;