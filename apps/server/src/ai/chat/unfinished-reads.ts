import { SECTION_ID_RE } from "../../extraction/read-text.js";

/** What one call asked for of a note or a file. `parts`: how many a file has. `end`: the page is the last of its part. `notSent`: the ids held back. */
export interface AskedParts { of: string; parts?: number; read: ReadonlyArray<{ id: string; from: number; end: boolean }>; notSent: readonly string[] }

const numberOf = (id: string): number => Number(SECTION_ID_RE.exec(id)?.[2] ?? 0);

/**
 * Whether the last step that read anything left something that is certain to be unread: parts it asked for and didn't get, the rest of a part, or the
 * next part of a file being read in order. A single part picked from the middle of a file says nothing about the others.
 */
export function createUnfinishedReads() {
  const documents = new Map<string, { pages: Array<{ id: string; from: number }>; firstReadIn: Map<number, number> }>();
  let step = 0;
  let asked: AskedParts[] = [];

  const goesOn = ({ of, parts, read }: AskedParts): boolean => {
    if (parts === undefined || read.length === 0) return false;
    const { firstReadIn } = documents.get(of)!;
    const numbers = read.map(p => numberOf(p.id));
    const last = Math.max(...numbers);
    if (last >= parts || firstReadIn.has(last + 1)) return false;
    let before = Math.min(...numbers) - 1;
    while (firstReadIn.get(before) === step) before -= 1;
    return before === 0 || firstReadIn.has(before);
  };
  const leaves = (a: AskedParts): boolean => {
    const pages = documents.get(a.of)!.pages;
    return a.notSent.some(id => !pages.some(p => p.id === id)) || a.read.some(p => !p.end && !pages.some(q => q.id === p.id && q.from > p.from)) || goesOn(a);
  };

  return {
    /** Before the calls of a step are run. */
    nextStep(): void {
      step += 1;
      asked = [];
    },
    add(a: AskedParts): void {
      const known = documents.get(a.of) ?? { pages: [], firstReadIn: new Map<number, number>() };
      documents.set(a.of, known);
      for (const p of a.read) {
        known.pages.push(p);
        if (a.parts !== undefined && !known.firstReadIn.has(numberOf(p.id))) known.firstReadIn.set(numberOf(p.id), step);
      }
      asked.push(a);
    },
    any: (): boolean => asked.some(leaves),
  };
}
