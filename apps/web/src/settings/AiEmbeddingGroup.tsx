import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AdminAiModelDto } from "@knotebook/shared";
import { useAdminAiEmbedding, useCancelAiEmbeddingSwitch, useDisableAiEmbedding, useSetAiEmbeddingModel } from "@/api/adminAi";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { SettingsGroup } from "./SettingsLayout";
import { errorMessage } from "./ai-error-message";
import "@/i18n/management-strings";

/** Choose the embedding model and watch the background recompute (#92). Part of the lazily loaded admin page, so it stays out of the entry chunk. */
export function AiEmbeddingGroup({ models }: { models: AdminAiModelDto[] }) {
  const { t } = useTranslation();
  const query = useAdminAiEmbedding();
  const setModel = useSetAiEmbeddingModel();
  const cancel = useCancelAiEmbeddingSwitch();
  const disable = useDisableAiEmbedding();
  const [choice, setChoice] = useState("");

  const embeddingModels = models.filter((model) => model.purpose === "embedding" && model.enabled);
  const state = query.data;
  const nameOf = (id: string | null): string => (id === null ? "" : (models.find((model) => model.id === id)?.displayName ?? id));

  async function run(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (err) {
      toast({ title: errorMessage(t, err), variant: "destructive" });
    }
  }

  return (
    <SettingsGroup title={t("settings.ai.embeddingHeading")}>
      <p className="text-sm text-muted-foreground">{t("settings.ai.embeddingDescription")}</p>
      {query.isPending ? (
        <p className="text-sm text-muted-foreground">{t("app.loading")}</p>
      ) : query.isError || state === undefined ? (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(t, query.error)}
        </p>
      ) : (
        <div className="space-y-3 text-sm">
          <p role="status">
            {state.activeModelId === null
              ? t("settings.ai.embeddingActiveNone")
              : t("settings.ai.embeddingActive", { name: nameOf(state.activeModelId) })}
          </p>
          {state.status === "recomputing" && (
            <p role="status" className="text-muted-foreground">
              {t("settings.ai.embeddingRecomputing", {
                name: nameOf(state.targetModelId),
                done: state.progress?.done ?? 0,
                total: state.progress?.total ?? 0,
              })}
            </p>
          )}
          {state.lastError !== null && (
            <p role="alert" className="text-destructive">
              {t("settings.ai.embeddingError", { code: state.lastError })}
            </p>
          )}
          {state.status === "idle" && state.activeModelId !== null && state.progress !== null && (
            <p className="text-muted-foreground">{t("settings.ai.embeddingCoverage", { done: state.progress.done, total: state.progress.total })}</p>
          )}

          {embeddingModels.length === 0 ? (
            <p className="text-muted-foreground">{t("settings.ai.embeddingNoModels")}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Select
                variant="field"
                id="ai-embedding-model"
                aria-label={t("settings.ai.embeddingModelLabel")}
                className="w-64"
                value={choice}
                onValueChange={setChoice}
                options={[
                  { value: "", label: t("settings.ai.embeddingChoose") },
                  ...embeddingModels.map((model) => ({ value: model.id, label: model.displayName })),
                ]}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={choice === "" || setModel.isPending}
                onClick={() => void run(async () => { await setModel.mutateAsync(choice); setChoice(""); })}
              >
                {t("settings.ai.embeddingApply")}
              </Button>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            {state.status === "recomputing" && (
              <Button type="button" variant="outline" size="sm" disabled={cancel.isPending} onClick={() => void run(() => cancel.mutateAsync())}>
                {t("settings.ai.embeddingCancel")}
              </Button>
            )}
            {(state.activeModelId !== null || state.status === "recomputing") && (
              <Button type="button" variant="outline" size="sm" disabled={disable.isPending} onClick={() => void run(() => disable.mutateAsync())}>
                {t("settings.ai.embeddingTurnOff")}
              </Button>
            )}
          </div>
        </div>
      )}
    </SettingsGroup>
  );
}
