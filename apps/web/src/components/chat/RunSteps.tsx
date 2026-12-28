import { memo, useId, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import type { ChatMessageStatus, ChatRecordDto } from "@knotebook/shared";
import { ChevronRight } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import { ChatText } from "./ChatText";
import { readsOf, stepRows, type StepRow } from "./step-rows";
import { stepSentence } from "./step-text";
import type { ChatRunStep } from "./store";

const STATUS_KEYS: Record<ChatMessageStatus, string> = {
  complete: "chat.answer.done",
  stopped: "chat.answer.stopped",
  error: "chat.answer.error",
};

/** The step that called no tool, when it is the last one: its text is the answer, every other step's text belongs to the reads. */
export function answerStep(steps: readonly ChatRunStep[]): ChatRunStep | null {
  const last = steps.at(-1);
  return last !== undefined && last.tools.length === 0 ? last : null;
}

type Cut = ChatRecordDto["cut"];

function RunRecord({ rows, count, cut, onToggle }: { rows: readonly StepRow[]; count: number; cut: Cut; onToggle?: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <div className="text-sm text-muted-foreground">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => {
          // `onToggle` measures the list with the rows already added or removed.
          flushSync(() => setOpen(!open));
          onToggle?.();
        }}
        className="relative -ml-0.5 flex max-w-full items-center gap-1 rounded-sm py-0.5 pr-1 text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2 pointer-coarse:after:content-['']"
      >
        <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 motion-safe:transition-transform", open && "rotate-90")} />
        {t("chat.step.record", { count })}
      </button>
      {open && (
        <ul id={listId} className="mt-1 space-y-1 pl-4 [overflow-wrap:anywhere]">
          {rows.map((row) => (
            <li key={row.key}>{row.kind === "read" ? stepSentence(row.display, t) : <ChatText text={row.text} className="text-muted-foreground" />}</li>
          ))}
          {cut !== undefined && <li>{t("chat.step.recordCut")}</li>}
        </ul>
      )}
    </div>
  );
}

/** `count` includes the reads a cut record left out. */
function ReadList({ rows, count, recorded, cut, onToggle }: { rows: readonly StepRow[]; count: number; recorded: boolean; cut: Cut; onToggle?: () => void }) {
  const { t } = useTranslation();
  if (recorded) return <RunRecord rows={rows} count={count} cut={cut} onToggle={onToggle} />;
  return (
    <>
      {rows.map((row) => row.kind === "text" && <ChatText key={row.key} text={row.text} className="text-sm text-muted-foreground" />)}
      {cut !== undefined && <p className="text-sm text-muted-foreground">{t("chat.step.recordCut")}</p>}
    </>
  );
}

/** The record of an answer read from the server: nothing is read out, since nothing is happening. */
export const StoredRecord = memo(function StoredRecord({ record, onToggle }: { record: ChatRecordDto; onToggle?: () => void }) {
  const { t } = useTranslation();
  const { steps, cut } = record;
  const rows = useMemo(() => stepRows(steps, t), [steps, t]);
  const count = readsOf(rows).length + (cut?.reads ?? 0);
  return <ReadList rows={rows} count={count} recorded={count > 0} cut={cut} onToggle={onToggle} />;
});

interface RunStepsProps {
  /** Without the answer's step. */
  steps: readonly ChatRunStep[];
  cut?: Cut;
  status: ChatMessageStatus | null;
  /** The answer has text. */
  answering: boolean;
  /** The record was opened or closed, and its rows are in place. */
  onToggle?: () => void;
}

/** What one question read: said to screen readers while it runs, and kept in a record above the answer once text is written or the question is over. */
export function RunSteps({ steps, cut, status, answering, onToggle }: RunStepsProps) {
  const { t } = useTranslation();
  const rows = stepRows(steps, t);
  const reads = readsOf(rows);
  const count = reads.length + (cut?.reads ?? 0);
  const recorded = count > 0 && (answering || status !== null || rows.length > reads.length);
  return (
    <>
      {/* Only the reads and the closing status word: the streaming answer in a live region would drown them. */}
      <div role="log" aria-live="polite" className="sr-only">
        {status !== null ? (
          <p>{t(STATUS_KEYS[status])}</p>
        ) : (
          <ul>
            {reads.map((row) => (
              // The first page of a note list was read out when its line came; the changing total is not.
              <li key={row.key} aria-live={row.merged ? "off" : undefined}>
                {stepSentence(row.display, t)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <ReadList rows={rows} count={count} recorded={recorded} cut={cut} onToggle={onToggle} />
    </>
  );
}
