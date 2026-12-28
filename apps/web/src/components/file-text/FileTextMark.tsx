import { useState, type Ref } from "react";
import { useTranslation } from "react-i18next";
import type { FileTextStateDto } from "@knotebook/shared";
import { ROW_ICON_HIT } from "@/components/ui/hit-area";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { FileTextIcon } from "./FileTextIcon";
import { fileTextSentence } from "./file-text-copy";

const DELAY_MS = 300;

function Mark({ state, sentence, ref }: { state: FileTextStateDto["state"]; sentence: string; ref?: Ref<HTMLButtonElement> }) {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider delayDuration={DELAY_MS}>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          ref={ref}
          type="button"
          data-file-text-state={state}
          aria-label={sentence}
          aria-describedby={undefined}
          onClick={(event) => {
            // Radix closes on click and never opens on touch; a prevented click skips its close.
            event.preventDefault();
            setOpen(true);
          }}
          // The negative margin keeps a line of text its height, so rows don't move when the mark goes.
          className={cn(
            "-my-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
            ROW_ICON_HIT,
            "pointer-coarse:me-2.5",
          )}
        >
          <FileTextIcon state={state} />
        </TooltipTrigger>
        <TooltipContent>{sentence}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** Shows nothing for a file whose text was read, or that has no state. */
export function FileTextMark({ state, ref }: { state?: FileTextStateDto; ref?: Ref<HTMLButtonElement> }) {
  const { t } = useTranslation();
  const sentence = state && fileTextSentence(t, state);
  return state && sentence ? <Mark ref={ref} state={state.state} sentence={sentence} /> : null;
}
