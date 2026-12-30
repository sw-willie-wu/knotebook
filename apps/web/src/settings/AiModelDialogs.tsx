import { useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AdminAiModelDto, AdminAiProviderDto, AI_CONTEXT_TOKENS, ToolCheckResult } from "@knotebook/shared";
import { useCheckAiModelTools, useCreateAiModel, useDeleteAiModel, useLookupAiContextSize, usePatchAiModel } from "@/api/adminAi";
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

// Importing the value splits a chunk off the shared package and grows the entry bundle; the type keeps the two equal.
const CONTEXT_TOKENS: typeof AI_CONTEXT_TOKENS = { min: 16_384, max: 10_000_000 };

/** Null for an empty field, undefined for text that isn't a size the server takes. */
function parseContextSize(text: string): number | null | undefined {
  // The numbers in the hints are written with separators, so they get pasted back with them.
  const digits = text.replace(/[,\s]/g, "");
  if (digits === "") return null;
  const size = Number(digits);
  return /^\d+$/.test(digits) && size >= CONTEXT_TOKENS.min && size <= CONTEXT_TOKENS.max ? size : undefined;
}

/**
 * Mount it with `key={modelId}`: an answer for another model ID, or one arriving after the dialog closed, is then dropped,
 * because react-query skips `mutate` callbacks once the caller has unmounted.
 */
function ContextSizeField({
  id,
  providerId,
  modelId,
  value,
  onChange,
  invalid,
  fetched,
  stale = false,
}: {
  id: string;
  providerId: string;
  modelId: string;
  value: string;
  onChange: (value: string, fetched?: boolean) => void;
  invalid: boolean;
  /** `value` came from the server, not from the person. */
  fetched: boolean;
  /** The number was entered for a different model ID. */
  stale?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lookup = useLookupAiContextSize();
  const format = (size: number) => size.toLocaleString(i18n.language);
  const range = { min: format(CONTEXT_TOKENS.min), max: format(CONTEXT_TOKENS.max) };

  function handleLookup(): void {
    lookup.mutate(
      { providerId, modelId },
      {
        onSuccess: ({ contextTokens }) => {
          if (contextTokens !== null && contextTokens >= CONTEXT_TOKENS.min) onChange(String(contextTokens), true);
          else if (fetched) onChange("");
        },
      },
    );
  }

  function outcome(): string | null {
    if (lookup.data === undefined) return stale ? t("settings.ai.contextSizeModelChanged") : null;
    const { contextTokens, certain } = lookup.data;
    if (contextTokens === null) return [t("settings.ai.contextSizeUnknown"), ...(stale ? [t("settings.ai.contextSizeModelChanged")] : [])].join(" ");
    if (contextTokens < CONTEXT_TOKENS.min) return t(certain ? "settings.ai.contextSizeTooSmall" : "settings.ai.contextSizeModelTooSmall", { n: format(contextTokens), ...range });
    return t(certain ? "settings.ai.contextSizeFilled" : "settings.ai.contextSizeUncertain");
  }

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">
        {t("settings.ai.contextSizeLabel")}
      </label>
      <div className="flex flex-wrap gap-2">
        <Input
          id={id}
          className="min-w-32 flex-1"
          inputMode="numeric"
          value={value}
          aria-invalid={invalid}
          aria-describedby={`${id}-hint ${id}-status${invalid ? ` ${id}-invalid` : ""}`}
          onChange={(event) => {
            // Typing wins over an answer still on its way.
            lookup.reset();
            onChange(event.target.value);
          }}
        />
        <Button type="button" variant="outline" disabled={modelId === "" || lookup.isPending} onClick={handleLookup}>
          {lookup.isPending ? t("settings.ai.contextSizeGetting") : t("settings.ai.contextSizeGet")}
        </Button>
      </div>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        {t("settings.ai.contextSizeHint")}
      </p>
      <p id={`${id}-status`} role="status" className="text-sm empty:sr-only">
        {outcome()}
      </p>
      {invalid && (
        <p id={`${id}-invalid`} role="alert" className="text-sm text-destructive">
          {t("settings.ai.contextSizeInvalid", range)}
        </p>
      )}
      {lookup.isError && (
        <p role="alert" className="text-sm text-destructive">
          {lookup.error instanceof ApiFail && lookup.error.code === "upstream_error"
            ? t("settings.ai.contextSizeFailed")
            : errorMessage(t, lookup.error)}
        </p>
      )}
    </div>
  );
}

function CreateModelDialog({ providerId, chat }: { providerId: string; chat: boolean }) {
  const { t } = useTranslation();
  const createModel = useCreateAiModel();
  const [open, setOpen] = useState(false);
  const [modelId, setModelId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [contextSize, setContextSize] = useState("");
  const [contextFor, setContextFor] = useState("");
  const [contextFetched, setContextFetched] = useState(false);
  const [contextInvalid, setContextInvalid] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function changeContextSize(next: string, fetched = false): void {
    setContextSize(next);
    setContextFor(modelId);
    setContextFetched(fetched);
    setContextInvalid(false);
  }

  function changeModelId(next: string): void {
    setModelId(next);
    if (contextFetched) changeContextSize("");
  }

  function resetForm(): void {
    changeContextSize("");
    setModelId("");
    setDisplayName("");
    setIsDefault(false);
    setError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    const contextTokens = chat ? parseContextSize(contextSize) : null;
    if (contextTokens === undefined) {
      setContextInvalid(true);
      return;
    }
    try {
      await createModel.mutateAsync({ providerId, modelId, displayName, isDefault, ...(chat && { contextTokens }) });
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
              onChange={(event) => changeModelId(event.target.value)}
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

          {chat && (
            <ContextSizeField
              key={modelId}
              id={`ai-model-context-${providerId}`}
              providerId={providerId}
              modelId={modelId}
              value={contextSize}
              onChange={changeContextSize}
              invalid={contextInvalid}
              fetched={contextFetched}
              stale={contextSize !== "" && contextFor !== "" && contextFor !== modelId}
            />
          )}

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

function EditModelDialog({ model, chat }: { model: AdminAiModelDto; chat: boolean }) {
  const { t } = useTranslation();
  const patchModel = usePatchAiModel();
  const [open, setOpen] = useState(false);
  const [modelId, setModelId] = useState(model.modelId);
  const [displayName, setDisplayName] = useState(model.displayName);
  const [isDefault, setIsDefault] = useState(model.isDefault);
  const storedContextSize = model.contextTokens === null ? "" : String(model.contextTokens);
  const [contextSize, setContextSize] = useState(storedContextSize);
  const [contextFor, setContextFor] = useState(model.modelId);
  const [contextFetched, setContextFetched] = useState(false);
  const [contextInvalid, setContextInvalid] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function changeContextSize(next: string, fetched = false): void {
    setContextSize(next);
    setContextFor(modelId);
    setContextFetched(fetched);
    setContextInvalid(false);
  }

  function changeModelId(next: string): void {
    setModelId(next);
    if (contextFetched) changeContextSize("");
  }

  function handleOpenChange(next: boolean): void {
    setOpen(next);
    if (next) {
      setModelId(model.modelId);
      setDisplayName(model.displayName);
      setIsDefault(model.isDefault);
      changeContextSize(storedContextSize);
      setContextFor(model.modelId);
      setError(null);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    const contextTokens = chat ? parseContextSize(contextSize) : null;
    if (contextTokens === undefined) {
      setContextInvalid(true);
      return;
    }
    try {
      await patchModel.mutateAsync({ id: model.id, body: { modelId, displayName, isDefault, ...(chat && { contextTokens }) } });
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
              onChange={(event) => changeModelId(event.target.value)}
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

          {chat && (
            <ContextSizeField
              key={modelId}
              id={`ai-model-edit-context-${model.id}`}
              providerId={model.providerId}
              modelId={modelId}
              value={contextSize}
              onChange={changeContextSize}
              invalid={contextInvalid}
              fetched={contextFetched}
              stale={contextSize !== "" && contextFor !== modelId}
            />
          )}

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
        <EditModelDialog model={model} chat={chat} />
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
      titleAction={<CreateModelDialog providerId={provider.id} chat={chat} />}
      columns={columns}
      rows={rows}
      empty={t("settings.ai.modelEmpty")}
    />
  );
}
