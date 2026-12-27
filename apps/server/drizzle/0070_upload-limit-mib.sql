-- #733: the document upload limit was stored in bytes under "uploadMaxBytes", which an integer column caps at about 2 GiB. It is now "uploadMaxMib", in MiB.
-- Only a value the previous version applied (a whole number of MiB from 1 to 10) is converted; any other row was ignored, and is removed so that it doesn't start to apply.
-- Rollback: the previous version ignores "uploadMaxMib" and uses its default of 10 MiB until the limit is saved again.
UPDATE "site_limits" SET "key" = 'uploadMaxMib', "value" = "value" / 1048576
WHERE "key" = 'uploadMaxBytes' AND "value" BETWEEN 1048576 AND 10485760 AND "value" % 1048576 = 0
  AND NOT EXISTS (SELECT 1 FROM "site_limits" WHERE "key" = 'uploadMaxMib');--> statement-breakpoint
DELETE FROM "site_limits" WHERE "key" = 'uploadMaxBytes';--> statement-breakpoint
UPDATE "site_limit_changes" SET "key" = 'uploadMaxMib', "old_value" = "old_value" / 1048576, "new_value" = "new_value" / 1048576,
  "old_effective" = "old_effective" / 1048576, "new_effective" = "new_effective" / 1048576
WHERE "key" = 'uploadMaxBytes' AND coalesce("old_value", 0) % 1048576 = 0 AND coalesce("new_value", 0) % 1048576 = 0
  AND "old_effective" % 1048576 = 0 AND "new_effective" % 1048576 = 0;
