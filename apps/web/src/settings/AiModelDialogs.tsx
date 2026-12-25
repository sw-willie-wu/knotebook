import { useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AdminAiModelDto, AdminAiProviderDto, ToolCheckResult } from "@knotebook/shared";
import { useCheckAiModelTools, useCreateAiModel, useDeleteAiModel, usePatchAiModel } from "@/api/adminAi";
import { ApiFail } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { MessageSquare, Pencil, Trash } from "@/components/ui/icons";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { SettingsTable, type SettingsTableColumn, type SettingsTableRow } from "@/components/management/SettingsTable";
import { errorMessage } from "./ai-error-message";
import "@/i18n/management-strings";

function CreateModelDialog({ providerId }: { providerId: string }) {
  const { t } = useTranslation();
  const createModel = useCreateAiModel();
  const [open, setOpen] = useState(false);
  const [modelId, setModelId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function resetForm(): void {
    setModelId("");
    setDisplayName("");
    setIsDefault(false);
    setError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    try {
      await createModel.mutateAsync({ providerId, modelId, displayName, isDefault });
      resetForm();
      setOpen(false);
    } catch (err) {
      setError(errorMessage(t, err));
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) resetForm();
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {t("settings.ai.addModel")}
        </Button>
      </DialogTrigger>
      <DialogContent dismissOnOutside={false}>
        <DialogHeader>
          <DialogTitle>{t("settings.ai.addModel")}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <div className="space-y-1">
            <label htmlFor={`ai-model-id-${providerId}`} className="text-sm font-medium">
              {t("settings.ai.modelIdLabel")}
            </label>
            <Input
              id={`ai-model-id-${providerId}`}
              required
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
            />
          </div>

          <div className="space-y-1">
            <label htmlFor={`ai-model-display-name-${providerId}`} className="text-sm font-medium">
              {t("settings.ai.modelDisplayName")}
            </label>
            <Input
              id={`ai-model-display-name-${providerId}`}
              required
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id={`ai-model-is-default-${providerId}`}
              checked={isDefault}
              onCheckedChange={(checked) => setIsDefault(checked === true)}
            />
            <label htmlFor={`ai-model-is-default-${providerId}`} className="text-sm font-medium">
              {t("settings.ai.modelIsDefault")}
            </label>
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="submit" variant="brandDeep" disabled={createModel.isPending}>
              {createModel.isPending ? t("settings.ai.creating") : t("settings.ai.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditModelDialog({ model }: { model: AdminAiModelDto }) {
  const { t } = useTranslation();
  const patchModel = usePatchAiModel();
  const [open, setOpen] = useState(false);
  const [modelId, setModelId] = useState(model.modelId);
  const [displayName, setDisplayName] = useState(model.displayName);
  const [isDefault, setIsDefault] = useState(model.isDefault);
  const [error, setError] = useState<string | null>(null);

  function handleOpenChange(next: boolean): void {
    setOpen(next);
    if (next) {
      setModelId(model.modelId);
      setDisplayName(model.displayName);
      setIsDefault(model.isDefault);
      setError(null);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    try {
      await patchModel.mutateAsync({ id: model.id, body: { modelId, displayName, isDefault } });
      setOpen(false);
    } catch (err) {
      setError(errorMessage(t, err));
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <RowIconButton label={t("settings.ai.edit")} icon={<Pencil className="h-4 w-4" />} />
      </DialogTrigger>
      <DialogContent dismissOnOutside={false}>
        <DialogHeader>
          <DialogTitle>{t("settings.ai.editModel")}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <div className="space-y-1">
            <label htmlFor={`ai-model-edit-id-${model.id}`} className="text-sm font-medium">
              {t("settings.ai.modelIdLabel")}
            </label>
            <Input
              id={`ai-model-edit-id-${model.id}`}
              required
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
            />
          </div>

          <div className="space-y-1">
            <label htmlFor={`ai-model-edit-display-name-${model.id}`} className="text-sm font-medium">
              {t("settings.ai.modelDisplayName")}
            </label>
            <Input
              id={`ai-model-edit-display-name-${model.id}`}
              required
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id={`ai-model-edit-is-default-${model.id}`}
              checked={isDefault}
              onCheckedChange={(checked) => setIsDefault(checked === true)}
            />
            <label htmlFor={`ai-model-edit-is-default-${model.id}`} className="text-sm font-medium">
              {t("settings.ai.modelIsDefault")}
            </label>
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="submit" variant="brandDeep" disabled={patchModel.isPending}>
              {patchModel.isPending ? t("settings.ai.saving") : t("settings.ai.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteModelDialog({ model }: { model: AdminAiModelDto }) {
  const { t } = useTranslation();
  const deleteModel = useDeleteAiModel();
  const [open, setOpen] = useState(false);

  async function handleConfirm(): Promise<void> {
    try {
      await deleteModel.mutateAsync(model.id);
      setOpen(false);
    } catch (err) {
      toast({ title: errorMessage(t, err), variant: "destructive" });
    }
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      trigger={<RowIconButton label={t("settings.ai.delete")} tone="destructive" icon={<Trash className="h-4 w-4" />} />}
      title={t("settings.ai.deleteModelTitle")}
      description={t("settings.ai.deleteModelDescription", { name: model.displayName })}
      confirmLabel={t("settings.ai.delete")}
      variant="destructive"
      confirmDisabled={deleteModel.isPending}
      onConfirm={() => void handleConfirm()}
    />
  );
}

function ModelEnabledSwitch({ model, labelledBy }: { model: AdminAiModelDto; labelledBy: string }) {
  const { t } = useTranslation();
  const patchModel = usePatchAiModel();

  async function handleToggle(next: boolean): Promise<void> {
    try {
      await patchModel.mutateAsync({ id: model.id, body: { enabled: next } });
    } catch (err) {
      toast({ title: errorMessage(t, err), variant: "destructive" });
    }
  }

  return (
    <Switch
      aria-labelledby={labelledBy}
      checked={model.enabled}
      onCheckedChange={(checked) => void handleToggle(checked)}
      disabled={patchModel.isPending}
    />
  );
}

/** Keyed by model id in `ModelsTable`: the button and the lines it changes live in different cells. */
interface ToolCheckRun {
  pending: boolean;
  error: string | null;
}

const TOOL_CHECK_RESULT_KEYS: Record<ToolCheckResult, string> = {
  supported: "settings.ai.toolCheckSupported",
  unsupported: "settings.ai.toolCheckUnsupported",
  inconclusive: "settings.ai.toolCheckInconclusive",
};

function toolCheckErrorMessage(t: (key: string) => string, err: unknown): string {
  if (err instanceof ApiFail && err.code === "upstream_error") return t("settings.ai.toolCheckFailed");
  // The provider was changed to Anthropic after the list loaded.
  if (err instanceof ApiFail && err.code === "invalid_body") return t("settings.ai.toolCheckAnthropic");
  return errorMessage(t, err);
}

function ToolCheckButton({
  model,
  pending,
  onStart,
  onDone,
}: {
  model: AdminAiModelDto;
  pending: boolean;
  onStart: () => void;
  onDone: (error: string | null) => void;
}) {
  const { t } = useTranslation();
  const checkTools = useCheckAiModelTools();

  async function handleCheck(): Promise<void> {
    onStart();
    try {
      await checkTools.mutateAsync(model.id);
      onDone(null);
    } catch (err) {
      onDone(toolCheckErrorMessage(t, err));
    }
  }

  return (
    <RowIconButton
      label={t("settings.ai.toolCheckLabel", { name: model.displayName })}
      icon={<MessageSquare className="h-4 w-4" />}
      onClick={() => void handleCheck()}
      // Two overlapping checks can finish out of order and leave the older result stored.
      disabled={pending}
    />
  );
}

function toolCheckLines(
  t: (key: string) => string,
  language: string,
  model: AdminAiModelDto,
  run: ToolCheckRun | undefined,
): ReactNode[] {
  const check = model.toolCheck;
  const result =
    check === null ? null : (
      <>
        {t(TOOL_CHECK_RESULT_KEYS[check.result])} · <time dateTime={check.checkedAt}>{new Date(check.checkedAt).toLocaleString(language, { dateStyle: "short", timeStyle: "short" })}</time>
      </>
    );
  // The same element in every state, so a screen reader announces the new result when a check ends.
  const lines: ReactNode[] = [
    <span role="status">{check === null ? t("settings.ai.toolCheckNone") : check.stale ? t("settings.ai.toolCheckStale") : result}</span>,
  ];
  if (check !== null && check.stale) lines.push(result);
  else if (check !== null && check.result !== "supported") lines.push(t("settings.ai.toolCheckRetryHint"));
  // Separate keys: a failure must mount a new alert rather than turn the checking line into one, or screen readers may not announce it.
  if (run?.pending === true) lines.push(<span key="checking" role="status">{t("settings.ai.toolChecking")}</span>);
  else if (run?.error != null) {
    lines.push(
      <span key="error" role="alert" className="text-destructive">
        {run.error}
      </span>,
    );
  }
  return lines;
}

/**
 * Parent and nested tables share the 56px enable track at the far right; the action track sits left of it with buttons
 * right-aligned, so button right edges and switch centers line up.
 */
export function ModelsTable({ provider, models }: { provider: AdminAiProviderDto; models: AdminAiModelDto[] }) {
  const { t, i18n } = useTranslation();
  const [runs, setRuns] = useState<Record<string, ToolCheckRun>>({});
  const chat = provider.type === "openai_compatible";
  const columns: SettingsTableColumn[] = [
    { id: "name", header: t("settings.ai.tableName"), kind: "primary" },
    { id: "actions", header: t("settings.ai.tableActions"), kind: "actions", buttons: chat ? 3 : 2 },
    { id: "enabled", header: t("settings.ai.tableEnabled"), kind: "enabled" },
  ];
  const rows: SettingsTableRow[] = models.map((model) => ({
    id: model.id,
    primary: {
      name: model.displayName,
      weight: "medium",
      badges: model.isDefault ? (
        <span title={t("settings.ai.modelDefaultBadge")} aria-label={t("settings.ai.modelDefaultBadge")}>
          ★
        </span>
      ) : undefined,
      subtitles: [
        model.modelId,
        ...(chat ? toolCheckLines(t, i18n.language, model, runs[model.id]) : [t("settings.ai.toolCheckAnthropic")]),
      ],
    },
    actions: (
      <>
        {chat && (
          <ToolCheckButton
            model={model}
            pending={runs[model.id]?.pending === true}
            onStart={() => setRuns((prev) => ({ ...prev, [model.id]: { pending: true, error: null } }))}
            onDone={(error) => setRuns((prev) => ({ ...prev, [model.id]: { pending: false, error } }))}
          />
        )}
        <EditModelDialog model={model} />
        <DeleteModelDialog model={model} />
      </>
    ),
    enabled: (labelledBy) => <ModelEnabledSwitch model={model} labelledBy={labelledBy} />,
  }));
  return (
    <SettingsTable
      nested
      label={`${t("settings.ai.modelsHeading")} – ${provider.name}`}
      title={t("settings.ai.modelsHeading")}
      titleAction={<CreateModelDialog providerId={provider.id} />}
      columns={columns}
      rows={rows}
      empty={t("settings.ai.modelEmpty")}
    />
  );
}
