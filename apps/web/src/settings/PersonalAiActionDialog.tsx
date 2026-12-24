import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  INSTRUCTION_MAX_CODE_POINTS,
  PERSONAL_AI_ACTION_NAME_MAX,
  truncateCodePoints,
  type PersonalAiActionDto,
} from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useCreatePersonalAiAction, usePatchPersonalAiAction } from "@/api/personalAiActions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { SETTINGS_TEXTAREA_CLASS } from "./textarea-class";
import "@/i18n/management-strings";

type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** Only these codes get their own text: other codes (a 401 included) have strings written for other screens. */
const OWN_TEXT_CODES = new Set(["ai_action_limit", "ai_action_name_taken", "server_busy", "too_many_requests"]);

function isPersonalAiActionGone(err: unknown): boolean {
  return err instanceof ApiFail && err.status === 404 && err.code === "not_found";
}

/** `saving`: a 400 from the save routes can only be a refused character once the length and emptiness checks passed. */
export function personalAiActionErrorMessage(t: Translate, err: unknown, saving = false): string {
  if (err instanceof ApiFail) {
    if (saving && err.status === 400 && err.code === "invalid_body") return t("settings.aiActions.errors.invalidChars");
    if (err.code === "not_found") return t("settings.aiActions.errors.gone");
    if (err.code === "conflict") return t("settings.aiActions.errors.conflict");
    if (OWN_TEXT_CODES.has(err.code)) return t(`errors.${err.code}`, { defaultValue: t("errors.fallback") });
  }
  return t("errors.fallback");
}

/** The server counts the name after NFC, and NFC can lengthen it, so normalise before cutting. */
function cutName(value: string): string {
  return truncateCodePoints(value.normalize("NFC"), PERSONAL_AI_ACTION_NAME_MAX);
}

function PersonalAiActionForm({
  action,
  fixedInstruction,
  onSaved,
  onDone,
}: {
  action: PersonalAiActionDto | undefined;
  fixedInstruction: string | undefined;
  onSaved: (() => void) | undefined;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const createAction = useCreatePersonalAiAction();
  const patchAction = usePatchPersonalAiAction();
  const [name, setName] = useState(action?.name ?? "");
  const [instruction, setInstruction] = useState(action?.instruction ?? "");
  const saving = fixedInstruction !== undefined;
  const [error, setError] = useState<string | null>(null);
  const nameId = useId();
  const instructionId = useId();
  const editing = action !== undefined;
  const pending = createAction.isPending || patchAction.isPending;
  const blank = name.trim() === "" || (!saving && instruction.trim() === "");

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (blank || pending) return;
    setError(null);
    const body = {
      name: cutName(name).trim(),
      instruction: saving ? fixedInstruction : truncateCodePoints(instruction, INSTRUCTION_MAX_CODE_POINTS).trim(),
    };
    try {
      if (action) await patchAction.mutateAsync({ id: action.id, patch: body });
      else await createAction.mutateAsync(body);
      onSaved?.();
      onDone();
    } catch (err) {
      if (editing && isPersonalAiActionGone(err)) {
        toast({ title: t("settings.aiActions.errors.gone"), variant: "destructive" });
        onDone();
        return;
      }
      setError(personalAiActionErrorMessage(t, err, true));
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{editing ? t("settings.aiActions.editTitle") : saving ? t("settings.aiActions.saveTitle") : t("settings.aiActions.addTitle")}</DialogTitle>
      </DialogHeader>
      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
        <div className="space-y-1">
          <label htmlFor={nameId} className="text-sm font-medium">
            {t("settings.aiActions.name")}
          </label>
          <Input
            id={nameId}
            value={name}
            aria-describedby={`${nameId}-hint`}
            onChange={(event) => setName(cutName(event.target.value))}
          />
          <p id={`${nameId}-hint`} className="text-xs text-muted-foreground">
            {t("settings.aiActions.nameHint")}
          </p>
        </div>

        <div className="space-y-1">
          <label id={`${instructionId}-label`} htmlFor={saving ? undefined : instructionId} className="text-sm font-medium">
            {t("settings.aiActions.instruction")}
          </label>
          {saving ? (
            <p
              role="group"
              aria-labelledby={`${instructionId}-label`}
              className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 px-3 py-2 text-sm"
            >
              {fixedInstruction}
            </p>
          ) : (
            <>
              <textarea
                id={instructionId}
                rows={5}
                value={instruction}
                aria-describedby={`${instructionId}-hint`}
                onChange={(event) => setInstruction(truncateCodePoints(event.target.value, INSTRUCTION_MAX_CODE_POINTS))}
                className={SETTINGS_TEXTAREA_CLASS}
              />
              <p id={`${instructionId}-hint`} className="text-xs text-muted-foreground">
                {t("settings.aiActions.instructionHint")}
              </p>
            </>
          )}
        </div>

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button type="submit" variant="brandDeep" disabled={blank || pending}>
            {editing || saving
              ? pending
                ? t("settings.ai.saving")
                : t("settings.ai.save")
              : pending
                ? t("settings.ai.creating")
                : t("settings.ai.create")}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

/**
 * Controlled, with no trigger of its own: the caller owns the opener and decides where focus goes on close.
 * The form lives inside the content, so each opening starts from `action` (or blank) again.
 */
export function PersonalAiActionDialog({
  open,
  onOpenChange,
  action,
  fixedInstruction,
  onSaved,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Present: edit this action. Absent: add a new one. */
  action?: PersonalAiActionDto;
  /** Save mode (no `action`): this exact text is saved under the typed name and is shown read-only. */
  fixedInstruction?: string;
  /** Called after a successful save, before the dialog closes. */
  onSaved?: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent dismissOnOutside={false} onCloseAutoFocus={onCloseAutoFocus}>
        <PersonalAiActionForm action={action} fixedInstruction={fixedInstruction} onSaved={onSaved} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
