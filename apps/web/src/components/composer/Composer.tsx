import { useId, useLayoutEffect, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ArrowUp } from "@/components/ui/icons";
import { isTouch } from "@/lib/layout-tiers";

const TEXTAREA_CLASS =
  "field-sizing-content min-h-9 max-h-60 min-w-0 flex-1 resize-none overflow-y-auto bg-transparent px-1 py-1.5 text-sm leading-6 outline-none " +
  "placeholder:text-muted-foreground pointer-coarse:text-base disabled:cursor-not-allowed disabled:opacity-50";

const HINT_CLASS = "px-[18px] text-xs leading-4 break-words";

export interface ComposerProps {
  value: string;
  onChange(value: string): void;
  onSubmit(): void;
  /** False greys Send out and makes Enter do nothing. */
  canSend: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  /** While set, Stop takes Send's place. */
  running?: { onStop(): void; stopRef: RefObject<HTMLButtonElement | null>; label: string } | null;
  /** Characters over the limit; renders the over-limit line and marks the field invalid. */
  overBy?: number | null;
  hint?: ReactNode;
  error?: ReactNode;
  /** Left of the field: the "+" button, or a placeholder for it. Inside the form, so any button here needs type="button". */
  add?: ReactNode;
  /** Chip row above the text row. Inside the form, so any button here needs type="button". */
  attachment?: ReactNode;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  autoFocus?: boolean;
  /** Extra ids appended to the field's aria-describedby. */
  describedBy?: string;
  onFocus?(): void;
}

function supportsFieldSizing(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
}

export function Composer({
  value,
  onChange,
  onSubmit,
  canSend,
  readOnly,
  disabled,
  running,
  overBy,
  hint,
  error,
  add,
  attachment,
  inputRef,
  autoFocus,
  describedBy,
  onFocus,
}: ComposerProps) {
  const { t } = useTranslation();
  const overId = useId();
  const hintId = useId();
  const errorId = useId();
  const over = overBy != null && overBy > 0;

  // Keyed on the value, not on input events, so a draft handed in from outside or a cleared field is measured too.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el === null || supportsFieldSizing()) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value, inputRef]);

  const submit = () => {
    if (canSend) onSubmit();
  };
  const onForm = (e: FormEvent) => {
    e.preventDefault();
    submit();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Safari ends a composition with an Enter that already reports isComposing = false and keyCode 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    // A touch keyboard has no Shift+Enter, so there Enter has to stay a new line; Send is the button.
    if (e.key === "Enter" && !e.shiftKey && !isTouch()) {
      e.preventDefault();
      submit();
    }
  };

  const ids = [over ? overId : "", hint ? hintId : "", error ? errorId : "", describedBy ?? ""].filter(Boolean).join(" ");

  return (
    <div className="w-full">
      <form
        onSubmit={onForm}
        className="flex w-full flex-col rounded-3xl border border-input bg-popover p-1.5 shadow-sm has-[textarea:focus-visible]:ring-1 has-[textarea:focus-visible]:ring-ring"
      >
        {attachment}
        <div className="flex items-end gap-1">
          {add}
          <textarea
            ref={inputRef}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={onKeyDown}
            onFocus={onFocus}
            readOnly={readOnly}
            disabled={disabled}
            autoFocus={autoFocus}
            rows={1}
            aria-label={t("composer.placeholder")}
            placeholder={t("composer.placeholder")}
            aria-invalid={over || undefined}
            aria-describedby={ids || undefined}
            className={TEXTAREA_CLASS}
          />
          {/* Keyed apart so a focused Stop is removed rather than turned into Send; the caller moves the focus on (it owns both refs). */}
          {running ? (
            <Button
              key="stop"
              ref={running.stopRef}
              type="button"
              variant="brandDeep"
              size="icon"
              className="h-9 w-9 shrink-0 rounded-full"
              aria-label={running.label}
              onClick={running.onStop}
            >
              <span aria-hidden="true" className="h-3 w-3 rounded-[2px] bg-current" />
            </Button>
          ) : (
            <Button
              key="send"
              type="submit"
              variant="brandDeep"
              size="icon"
              className="h-9 w-9 shrink-0 rounded-full disabled:bg-accent disabled:text-muted-foreground disabled:opacity-100"
              aria-label={t("composer.send")}
              disabled={!canSend}
              // Tapping Send must not blur the field: on iOS that closes the keyboard before the click lands.
              onPointerDown={(e) => e.preventDefault()}
            >
              <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2.25} />
            </Button>
          )}
        </div>
      </form>
      {over && (
        <p id={overId} className={`${HINT_CLASS} mt-1.5 text-destructive`}>
          {t("composer.over", { count: overBy })}
        </p>
      )}
      {hint ? (
        <p id={hintId} role="status" className={`${HINT_CLASS} mt-1.5 text-muted-foreground`}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className={`${HINT_CLASS} mt-1.5 text-destructive`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
