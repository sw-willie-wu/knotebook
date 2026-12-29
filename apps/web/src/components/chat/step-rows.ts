import type { TFunction } from "i18next";
import type { ChatRecordDto, ChatToolDisplay } from "@knotebook/shared";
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

export interface ReadsSegment {
  kind: "reads";
  key: string;
  rows: readonly ReadRow[];
  /** Includes the reads a cut record left out. */
  count: number;
  /** The end of the record is missing here. */
  cut: boolean;
}
export type StepSegment = ReadsSegment | { kind: "text"; key: string; text: string } | { kind: "cut"; key: string };

/** The reads in a row as one segment, and each text between them as its own. */
export function stepSegments(rows: readonly StepRow[], cut: ChatRecordDto["cut"]): StepSegment[] {
  const segments: StepSegment[] = [];
  let readsSegments = 0;
  // Numbered, not named after a row: the stored record can leave out a display the stream had, and the segment must stay the same one.
  const startReads = (rows: ReadRow[], count: number, cut: boolean) => segments.push({ kind: "reads", key: `reads:${readsSegments++}`, rows, count, cut });
  for (const row of rows) {
    const last = segments.at(-1);
    if (row.kind === "text") segments.push(row);
    else if (last?.kind === "reads") segments[segments.length - 1] = { ...last, rows: [...last.rows, row], count: last.count + 1 };
    else startReads([row], 1, false);
  }
  if (cut === undefined) return segments;
  // A record is cut at its end, so what is missing came after everything that is kept.
  const last = segments.at(-1);
  if (last?.kind === "reads") segments[segments.length - 1] = { ...last, count: last.count + cut.reads, cut: true };
  else if (cut.reads > 0) startReads([], cut.reads, true);
  else segments.push({ kind: "cut", key: "cut" });
  return segments;
}

export function readsOf(rows: readonly StepRow[]): ReadRow[] {
  return rows.filter((row) => row.kind === "read");
}
