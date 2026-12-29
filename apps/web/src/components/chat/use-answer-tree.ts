import { useEffect, useRef, useState } from "react";
import { parseAnswerTree } from "./answer-markdown";
import type { AnswerTree } from "./answer-tree";

// While streaming, the next parse waits this long after the previous one started, or ten times that parse's duration if
// longer, so parsing takes at most about a tenth of the main thread however long the answer grows.
const MIN_INTERVAL_MS = 100;
const INTERVAL_PER_PARSE = 10;
// One parse over the first, or two in a row over the second, and the answer is plain text for the rest of its mount.
const TOO_SLOW_MS = 1000;
const SLOW_MS = 200;

const EMPTY: AnswerTree = { blocks: [] };

interface Parsed {
  plain: boolean;
  text: string | null;
  tree: AnswerTree | null;
  startedAt: number;
  duration: number;
  slowInARow: number;
}

function parseInto(s: Parsed, text: string): void {
  const startedAt = performance.now();
  let tree: AnswerTree | null;
  try {
    tree = parseAnswerTree(text);
  } catch {
    tree = null;
  }
  const duration = performance.now() - startedAt;
  s.slowInARow = duration > SLOW_MS ? s.slowInARow + 1 : 0;
  s.text = text;
  s.tree = tree;
  s.startedAt = startedAt;
  s.duration = duration;
  if (tree === null || duration > TOO_SLOW_MS || s.slowInARow >= 2) s.plain = true;
}

/**
 * The answer's Markdown tree, or `null` when it must be shown as plain text. The parse runs during render, so a stored
 * answer is formatted from its first paint; while `streaming`, a newer text can wait for its parse and the last tree parsed
 * is returned meanwhile.
 */
export function useAnswerTree(text: string, streaming: boolean): AnswerTree | null {
  const ref = useRef<Parsed | null>(null);
  const [wakes, wake] = useState(0);
  const s = (ref.current ??= { plain: false, text: null, tree: null, startedAt: 0, duration: 0, slowInARow: 0 });
  let dueAt: number | null = null;
  if (!s.plain && text !== "" && s.text !== text) {
    const due = s.startedAt + Math.max(MIN_INTERVAL_MS, INTERVAL_PER_PARSE * s.duration);
    // Only a text that extends the last one parsed may wait: when a later step's text replaces it, the old tree would show
    // text that is now shown above, between the reads.
    if (s.text === null || !streaming || !text.startsWith(s.text) || performance.now() >= due) parseInto(s, text);
    else dueAt = due;
  }

  // `wakes` re-arms the timer when it fired a little before `dueAt` by this clock, which would otherwise leave the newest
  // text unparsed until the next delta or the end of the stream.
  useEffect(() => {
    if (dueAt === null) return;
    const id = setTimeout(() => wake((n) => n + 1), Math.max(0, Math.ceil(dueAt - performance.now())));
    return () => clearTimeout(id);
  }, [dueAt, wakes]);

  if (s.plain) return null;
  return text === "" ? EMPTY : s.tree;
}
