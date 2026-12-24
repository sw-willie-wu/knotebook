import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PERSONAL_AI_ACTIONS_MAX, type PersonalAiActionDto } from "@knotebook/shared";
import { fetchAiActions } from "@/api/ai";
import {
  fetchPersonalAiActions,
  personalAiActionsKey,
  useDeletePersonalAiAction,
  useReorderPersonalAiActions,
} from "@/api/personalAiActions";
import { useSession } from "@/auth/useSession";
import { SettingsTable, type SettingsTableColumn, type SettingsTableRow } from "@/components/management/SettingsTable";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Pencil, Trash } from "@/components/ui/icons";
import { ArrowDown, ArrowUp } from "@/components/ui/icons-extra";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { toast } from "@/components/ui/toast";
import { PersonalAiActionDialog, personalAiActionErrorMessage } from "./PersonalAiActionDialog";
import { SettingsGroup, SettingsPage } from "./SettingsLayout";
import "@/i18n/management-strings";

type OpenDialog = { kind: "add" } | { kind: "edit"; id: string } | { kind: "delete"; id: string };

export function PersonalAiActionsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { user } = useSession();
  const userId = user?.id;
  const listKey = personalAiActionsKey(userId ?? "");
  const actionsQuery = useQuery({ queryKey: listKey, queryFn: fetchPersonalAiActions, enabled: userId !== undefined });
  const siteActionsQuery = useQuery({ queryKey: ["ai-actions"], queryFn: fetchAiActions });
  const reorder = useReorderPersonalAiActions();
  const deleteAction = useDeletePersonalAiAction();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const limitRef = useRef<HTMLParagraphElement | null>(null);

  const openDialog = (next: OpenDialog) => (event: { currentTarget: HTMLElement }) => {
    triggerRef.current = event.currentTarget;
    setDialog(next);
  };
  const close = (open: boolean): void => {
    if (!open) setDialog(null);
  };
  /** A deleted row's button is gone and Add action is disabled at the limit, so focus falls back to Add, then to the limit text. */
  const returnFocus = (event: Event): void => {
    const trigger = triggerRef.current;
    const target = [trigger?.isConnected ? trigger : addRef.current, limitRef.current].find(
      (el) => el && !(el instanceof HTMLButtonElement && el.disabled),
    );
    if (!target) return;
    event.preventDefault();
    target.focus();
  };

  const unavailable = siteActionsQuery.isSuccess && !siteActionsQuery.data.some((action) => action.kind === "instruct");

  function failureToast(err: unknown): void {
    toast({ title: personalAiActionErrorMessage(t, err), variant: "destructive" });
  }

  async function handleMove(list: PersonalAiActionDto[], index: number, direction: "up" | "down"): Promise<void> {
    const target = direction === "up" ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= list.length) return;
    const ids = list.map((action) => action.id);
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    try {
      queryClient.setQueryData(listKey, await reorder.mutateAsync(ids));
    } catch (err) {
      failureToast(err);
    }
  }

  async function handleDelete(id: string): Promise<void> {
    try {
      await deleteAction.mutateAsync(id);
    } catch (err) {
      failureToast(err);
    }
    setDialog(null);
  }

  function renderList(list: PersonalAiActionDto[]) {
    if (list.length === 0) return <p className="text-sm text-muted-foreground">{t("settings.aiActions.empty")}</p>;
    const columns: SettingsTableColumn[] = [
      { id: "name", header: t("settings.aiActions.name"), kind: "primary" },
      { id: "instruction", header: t("settings.aiActions.instruction"), kind: "text", grow: 2 },
      { id: "actions", header: t("settings.ai.tableActions"), kind: "actions", buttons: 4 },
    ];
    const rows: SettingsTableRow[] = list.map((action, index) => ({
      id: action.id,
      primary: { name: action.name, weight: "medium" },
      cells: { instruction: <span className="line-clamp-1">{action.instruction}</span> },
      actions: (
        <>
          <RowIconButton
            label={t("settings.ai.moveUp", { name: action.name })}
            icon={<ArrowUp className="h-4 w-4" />}
            disabled={index === 0 || reorder.isPending}
            onClick={() => void handleMove(list, index, "up")}
          />
          <RowIconButton
            label={t("settings.ai.moveDown", { name: action.name })}
            icon={<ArrowDown className="h-4 w-4" />}
            disabled={index === list.length - 1 || reorder.isPending}
            onClick={() => void handleMove(list, index, "down")}
          />
          <RowIconButton
            label={t("settings.aiActions.editLabel", { name: action.name })}
            icon={<Pencil className="h-4 w-4" />}
            onClick={openDialog({ kind: "edit", id: action.id })}
          />
          <RowIconButton
            label={t("settings.aiActions.deleteLabel", { name: action.name })}
            tone="destructive"
            icon={<Trash className="h-4 w-4" />}
            onClick={openDialog({ kind: "delete", id: action.id })}
          />
        </>
      ),
    }));
    return <SettingsTable label={t("settings.aiActions.title")} columns={columns} rows={rows} />;
  }

  let body;
  let list: PersonalAiActionDto[] | undefined;
  // Error first: a failed refetch keeps the last list in `data`, which must not be shown as current.
  if (actionsQuery.isError) {
    body = (
      <div className="space-y-3">
        <p role="alert" className="text-sm text-destructive">
          {t("settings.aiActions.loadError")}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void actionsQuery.refetch()}>
          {t("settings.aiActions.retry")}
        </Button>
      </div>
    );
  } else if (actionsQuery.isPending) {
    body = <p className="text-sm text-muted-foreground">{t("app.loading")}</p>;
  } else {
    list = actionsQuery.data;
    body = renderList(list);
  }

  const atLimit = list !== undefined && list.length >= PERSONAL_AI_ACTIONS_MAX;
  const editTarget = dialog?.kind === "edit" ? list?.find((action) => action.id === dialog.id) : undefined;
  const deleteTarget = dialog?.kind === "delete" ? list?.find((action) => action.id === dialog.id) : undefined;

  return (
    <SettingsPage title={t("settings.aiActions.title")} description={t("settings.aiActions.description")}>
      <SettingsGroup
        action={
          list !== undefined ? (
            <div className="flex items-center gap-3">
              <span className="text-sm text-muted-foreground">
                {t("settings.aiActions.count", { used: list.length, max: PERSONAL_AI_ACTIONS_MAX })}
              </span>
              <Button
                ref={addRef}
                type="button"
                variant="outline"
                size="sm"
                disabled={atLimit}
                onClick={openDialog({ kind: "add" })}
              >
                {t("settings.aiActions.add")}
              </Button>
            </div>
          ) : undefined
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{t("settings.aiActions.sentNotice")}</p>
          {unavailable && (
            <p role="status" className="rounded-md border border-border bg-muted px-3 py-2 text-sm">
              {t("settings.aiActions.unavailable")}
            </p>
          )}
          {atLimit && (
            <p ref={limitRef} tabIndex={-1} className="text-sm text-muted-foreground outline-none">
              {t("settings.aiActions.limitReached", { max: PERSONAL_AI_ACTIONS_MAX })}
            </p>
          )}
          {body}
        </div>
      </SettingsGroup>

      {dialog?.kind === "add" && <PersonalAiActionDialog open onOpenChange={close} onCloseAutoFocus={returnFocus} />}
      {editTarget !== undefined && (
        <PersonalAiActionDialog open action={editTarget} onOpenChange={close} onCloseAutoFocus={returnFocus} />
      )}
      {deleteTarget !== undefined && (
        <ConfirmDialog
          open
          onOpenChange={close}
          title={t("settings.aiActions.deleteTitle")}
          description={t("settings.aiActions.deleteDescription", { name: deleteTarget.name })}
          confirmLabel={t("settings.ai.delete")}
          variant="destructive"
          pending={deleteAction.isPending}
          onConfirm={() => void handleDelete(deleteTarget.id)}
          onCloseAutoFocus={returnFocus}
        />
      )}
    </SettingsPage>
  );
}
