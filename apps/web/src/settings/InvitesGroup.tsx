import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { AdminInviteDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useAuthConfig } from "@/api/authConfig";
import { ADMIN_INVITES_QUERY_KEY, useAdminInvites, useRevokeInvite } from "@/api/admin";
import { SettingsTable, type SettingsTableColumn, type SettingsTableRow } from "@/components/management/SettingsTable";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Trash } from "@/components/ui/icons";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { toast } from "@/components/ui/toast";
import { SettingsGroup } from "./SettingsLayout";
import "@/i18n/management-strings";

function errorMessage(t: (key: string, opts?: Record<string, unknown>) => string, err: unknown): string {
  if (err instanceof ApiFail) return t(`errors.${err.code}`, { defaultValue: t("errors.fallback") });
  return t("errors.fallback");
}

/** Same shape as ApiTokensSection's `RevokeDialog`; rendered only for pending rows. */
function RevokeInviteDialog({ invite }: { invite: AdminInviteDto }) {
  const { t, i18n } = useTranslation();
  const revoke = useRevokeInvite();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  async function confirm(): Promise<void> {
    try {
      await revoke.mutateAsync(invite.id);
      setOpen(false);
    } catch (err) {
      toast({ title: errorMessage(t, err), variant: "destructive" });
      // 409 invite_used: this row is stale (the invite was used); close the dialog and refetch so it shows as used.
      if (err instanceof ApiFail && err.code === "invite_used") {
        setOpen(false);
        void queryClient.invalidateQueries({ queryKey: ADMIN_INVITES_QUERY_KEY });
      }
    }
  }

  // Unlabeled invites are told apart by creation time to the second: same-minute invites need distinct names.
  const label =
    invite.label !== null
      ? t("admin.invites.revokeLabel", { name: invite.label })
      : t("admin.invites.revokeLabelUnlabeled", {
          when: new Date(invite.createdAt).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "medium" }),
        });

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      trigger={<RowIconButton label={label} tone="destructive" icon={<Trash className="h-4 w-4" aria-hidden="true" />} />}
      title={t("admin.invites.revokeTitle")}
      description={t("admin.invites.revokeDescription")}
      confirmLabel={t("admin.invites.revokeConfirm")}
      variant="destructive"
      confirmDisabled={revoke.isPending}
      onConfirm={() => void confirm()}
    />
  );
}

export function InvitesGroup() {
  const { t, i18n } = useTranslation();
  const invitesQuery = useAdminInvites();
  const authConfig = useAuthConfig();
  const passwordLoginOff = authConfig.data?.passwordLogin.enabled === false;

  const columns: SettingsTableColumn[] = [
    { id: "invite", header: t("admin.invites.tableInvite"), kind: "primary", grow: 1 },
    { id: "status", header: t("admin.invites.tableStatus"), kind: "fixed" },
    { id: "expires", header: t("admin.invites.tableExpires"), kind: "fixed" },
    { id: "usedBy", header: t("admin.invites.tableUsedBy"), kind: "text", grow: 1.5 },
    { id: "actions", header: t("admin.invites.tableActions"), kind: "actions", buttons: 1 },
  ];
  const whenShort = (iso: string) => new Date(iso).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short" });
  const rows: SettingsTableRow[] = (invitesQuery.data ?? []).map((invite) => ({
    id: invite.id,
    primary: {
      name: invite.label ?? t("admin.invites.noLabel"),
      subtitles: [
        invite.createdBy === null
          ? t("admin.invites.createdAtLine", { when: whenShort(invite.createdAt) })
          : t("admin.invites.createdByLine", { email: invite.createdBy.email, when: whenShort(invite.createdAt) }),
      ],
    },
    cells: {
      status: { content: t(`admin.invites.status.${invite.status}`), tone: invite.status === "pending" ? "default" : "muted" },
      expires: whenShort(invite.expiresAt),
      usedBy: invite.usedBy === null ? { content: "—", tone: "muted" } : invite.usedBy.email,
    },
    actions: invite.status === "pending" ? <RevokeInviteDialog invite={invite} /> : null,
  }));

  return (
    <SettingsGroup title={t("admin.invites.title")} description={t("admin.invites.tableDescription")}>
      {passwordLoginOff && (
        <p role="status" className="mb-3 text-sm text-muted-foreground">
          {t("admin.invites.suspendedNotice")}
        </p>
      )}
      {invitesQuery.isPending ? (
        <p className="text-sm text-muted-foreground">{t("app.loading")}</p>
      ) : invitesQuery.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(t, invitesQuery.error)}
        </p>
      ) : (
        <SettingsTable label={t("admin.invites.title")} nameColumn="invite" columns={columns} rows={rows} empty={t("admin.invites.empty")} />
      )}
    </SettingsGroup>
  );
}
