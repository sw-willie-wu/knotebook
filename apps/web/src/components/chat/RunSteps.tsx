import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ChatMessageStatus } from "@knotebook/shared";
import { ChatText } from "./ChatText";
import { stepSentence } from "./step-text";
import type { ChatRunStep } from "./store";

const STATUS_KEYS: Record<ChatMessageStatus, string> = {
  complete: "chat.answer.done",
  stopped: "chat.answer.stopped",
  error: "chat.answer.error",
};

/** The step that called no tool, when it is the last one: its text is the answer, every other step's text is shown grey. */
export function answerStep(steps: readonly ChatRunStep[]): ChatRunStep | null {
  const last = steps.at(-1);
  return last !== undefined && last.tools.length === 0 ? last : null;
}

/**
 * The step rows of one question. The container is a live region holding only the step sentences and, once the question is
 * over, its status word: read out one at a time, which the streaming answer (kept outside) would drown.
 */
export function RunSteps({ steps, status }: { steps: readonly ChatRunStep[]; status: ChatMessageStatus | null }) {
  const { t } = useTranslation();
  const rows: ReactNode[] = [];
  let listed: { row: number; key: string; count: number } | null = null;
  for (const step of steps) {
    step.tools.forEach((display, i) => {
      if (display.kind === "list" && listed !== null) {
        listed.count += display.count;
        // The first page was read out when its row came; the changing count is not.
        rows[listed.row] = (
          <li key={listed.key} aria-live="off">
            {stepSentence({ kind: "list", count: listed.count }, t)}
          </li>
        );
        return;
      }
      const sentence = stepSentence(display, t);
      if (sentence == null) return;
      const key = `${step.step}:${i}`;
      listed = display.kind === "list" ? { row: rows.length, key, count: display.count } : null;
      rows.push(<li key={key}>{sentence}</li>);
    });
    if (step.text.trim() !== "") {
      listed = null;
      // The model's words between reads: shown, but not read out with the steps.
      rows.push(
        <li key={`${step.step}:text`} aria-live="off">
          <ChatText text={step.text} className="text-muted-foreground" />
        </li>,
      );
    }
  }
  return (
    <div role="log" aria-live="polite" className="text-sm text-muted-foreground">
      <ul className="space-y-1 empty:hidden">{rows}</ul>
      {status !== null && <p className="sr-only">{t(STATUS_KEYS[status])}</p>}
    </div>
  );
}
