import type { TFunction } from "i18next";
import type { ChatToolDisplay } from "@knotebook/shared";
import { stepText } from "./step-text";
import type { ChatRunStep } from "./store";

export interface ReadRow {
  kind: "read";
  key: string;
  display: ChatToolDisplay;
  /** The total of several pages of a note list. */
  merged: boolean;
}
export type StepRow = ReadRow | { kind: "text"; key: string; text: string };

/** What the steps read and what the model wrote between the reads, in order; pages of a note list in a row are one read. */
export function stepRows(steps: readonly ChatRunStep[], t: TFunction): StepRow[] {
  const rows: StepRow[] = [];
  for (const step of steps) {
    // The model writes before it asks for a step's reads.
    if (step.text.trim() !== "") rows.push({ kind: "text", key: `${step.step}:text`, text: step.text });
    step.tools.forEach((display, i) => {
      if (stepText(display, t) === null) return;
      const last = rows.at(-1);
      if (display.kind === "list" && last?.kind === "read" && last.display.kind === "list") {
        rows[rows.length - 1] = { ...last, display: { kind: "list", count: last.display.count + display.count }, merged: true };
      } else rows.push({ kind: "read", key: `${step.step}:${i}`, display, merged: false });
    });
  }
  return rows;
}

export function readsOf(rows: readonly StepRow[]): ReadRow[] {
  return rows.filter((row) => row.kind === "read");
}
