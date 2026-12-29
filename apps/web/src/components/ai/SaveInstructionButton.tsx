import { lazy, Suspense, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChunkLoadBeacon, LazyRouteErrorBoundary } from "@/components/ErrorBoundary";
import { Button } from "@/components/ui/button";
import { BookmarkCheck, BookmarkPlus } from "@/components/ui/icons-extra";
import type { AiRequest } from "./AiSession";
import { resultButtonClass, type ResultButtonSize } from "./ResultButtons";

// Load only this way: a static import moves the dialog and the management strings into the NotePage chunk.
const PersonalAiActionDialog = lazy(() =>
  import("@/settings/PersonalAiActionDialog").then((m) => ({ default: m.PersonalAiActionDialog })),
);

// Regenerate unmounts the result row and remounts it with the same request object, so component state alone would forget the save.
const savedRequests = new WeakSet<AiRequest>();

/** Offered only for a typed instruction: a run started from a saved action always carries its label. */
export function SaveInstructionButton({ request, size = "desktop" }: { request: AiRequest; size?: ResultButtonSize }) {
  const { t } = useTranslation();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [requested, setRequested] = useState(false);
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(() => savedRequests.has(request));

  if (request.kind !== "instruct" || request.label !== undefined || request.instruction === undefined) return null;

  const name = saved ? t("ai.box.instructionSaved") : t("ai.box.saveInstruction");
  const Icon = saved ? BookmarkCheck : BookmarkPlus;

  return (
    <>
      {/* aria-disabled, not disabled: the button stays focusable so focus can return to it when the dialog closes. */}
      <Button
        ref={buttonRef}
        type="button"
        variant="ghost"
        size="icon"
        title={name}
        aria-label={name}
        // Set apart from the three that act on the suggestion.
        className={resultButtonClass(size, "ml-1.5 aria-disabled:opacity-50")}
        aria-disabled={saved ? "true" : undefined}
        onClick={() => {
          if (saved) return;
          setRequested(true);
          setOpen(true);
        }}
      >
        <Icon className="h-4 w-4" />
      </Button>
      {requested && (
        <LazyRouteErrorBoundary
          resetKey={undefined}
          chunk="saveInstructionDialog"
          frame="inline"
          crashMessageKey="errors.fallback"
          inlineErrorClassName="rounded-md bg-popover px-3 py-2"
        >
          <Suspense fallback={null}>
            <ChunkLoadBeacon chunk="saveInstructionDialog" />
            <PersonalAiActionDialog
              open={open}
              onOpenChange={setOpen}
              fixedInstruction={request.instruction}
              onSaved={() => {
                savedRequests.add(request);
                setSaved(true);
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                buttonRef.current?.focus({ preventScroll: true });
              }}
            />
          </Suspense>
        </LazyRouteErrorBoundary>
      )}
    </>
  );
}
