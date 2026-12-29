import { memo, useId, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import type { ChatMessageDto, ChatMessageStatus, ChatRecordDto } from "@knotebook/shared";
import { ChevronRight } from "@/components/ui/icons";
import type { OpenChatState } from "@/lib/note-page-controls";
import { cn } from "@/lib/utils";
import { AnswerText, useNoteLinks, useNoteTitles } from "./ChatMessage";
import { readsOf, stepRows, stepSegments, type ReadsSegment, type StepSegment } from "./step-rows";
import { stepSentence } from "./step-text";
import type { ChatRunStep } from "./store";

const STATUS_KEYS: Record<ChatMessageStatus, string> = {
  complete: "chat.answer.done",
  stopped: "chat.answer.stopped",
  error: "chat.answer.error",
};

/** The step that called no tool, when it is the last one: its text is the answer, every other step's text goes between the reads. */
export function answerStep(steps: readonly ChatRunStep[]): ChatRunStep | null {
  const last = steps.at(-1);
  return last !== undefined && last.tools.length === 0 ? last : null;
}

type Cut = ChatRecordDto["cut"];

interface Links {
  /** Give a path standing on its own the title of its note, as in the answer. */
  sources?: ChatMessageDto["sources"];
  linkState?: OpenChatState;
}

const NO_SOURCES: ChatMessageDto["sources"] = [];

const StepText = memo(function StepText({ text, sources = NO_SOURCES, linkState }: { text: string } & Links) {
  const { onNavigate } = useNoteLinks(linkState);
  return <AnswerText text={text} onNavigate={onNavigate} noteTitles={useNoteTitles(sources)} />;
});

function RunRecord({ segment, named, onToggle }: { segment: ReadsSegment; named: boolean; onToggle?: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { rows, count, cut } = segment;
  const first = rows[0];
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
        {named && first !== undefined && <span className="sr-only">: {stepSentence(first.display, t)}</span>}
      </button>
      {open && (
        <ul id={listId} className="mt-1 space-y-1 pl-4 [overflow-wrap:anywhere]">
          {rows.map((row) => (
            <li key={row.key}>{stepSentence(row.display, t)}</li>
          ))}
          {cut && <li>{t("chat.step.recordCut")}</li>}
        </ul>
      )}
    </div>
  );
}

function Segments({ segments, sources, linkState, onToggle }: { segments: readonly StepSegment[]; onToggle?: () => void } & Links) {
  const { t } = useTranslation();
  // One line alone needs no more than its count; several with the same count would sound alike.
  const named = segments.filter((s) => s.kind === "reads").length > 1;
  return segments.map((segment) => {
    switch (segment.kind) {
      case "text":
        return <StepText key={segment.key} text={segment.text} sources={sources} linkState={linkState} />;
      case "reads":
        return <RunRecord key={segment.key} segment={segment} named={named} onToggle={onToggle} />;
      case "cut":
        return (
          <p key={segment.key} className="text-sm text-muted-foreground">
            {t("chat.step.recordCut")}
          </p>
        );
    }
  });
}

/** The record of an answer read from the server: nothing is read out, since nothing is happening. */
export const StoredRecord = memo(function StoredRecord({ record, ...rest }: { record: ChatRecordDto; onToggle?: () => void } & Links) {
  const { t } = useTranslation();
  const { steps, cut } = record;
  const segments = useMemo(() => stepSegments(stepRows(steps, t), cut), [steps, cut, t]);
  return <Segments segments={segments} {...rest} />;
});

interface RunStepsProps extends Links {
  /** Without the answer's step. */
  steps: readonly ChatRunStep[];
  cut?: Cut;
  status: ChatMessageStatus | null;
  /** The answer has text. */
  answering: boolean;
  /** A line of reads was opened or closed, and its rows are in place. */
  onToggle?: () => void;
}

/** What one question read: said to screen readers while it runs, and kept above the answer, with the text written in between, once text is written or the question is over. */
export function RunSteps({ steps, cut, status, answering, ...rest }: RunStepsProps) {
  const { t } = useTranslation();
  const rows = stepRows(steps, t);
  const reads = readsOf(rows);
  const shown = answering || status !== null || rows.length > reads.length;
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
      {shown && <Segments segments={stepSegments(rows, cut)} {...rest} />}
    </>
  );
}
