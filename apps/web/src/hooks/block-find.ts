import { TOP_SECTION_ID } from "@knotebook/shared";
import { firstFoldedHit } from "@/lib/search-match";
import { lowerPlaceWords } from "@/lib/search-words";

// Sections must match sectionize in note-sections.ts: only top-level units (blocks and columnList rows) count, and
// nested or in-column headings don't start sections. Blocks are matched on their own text, so the innermost matching
// block wins. The query is split into keywords as on the server (#399) and the first block containing any of them wins.
// Matching uses foldedIndexOf, like the snippet highlight.
const GROUP = ".bn-editor > .bn-block-group";
const OUTER_SELF = ":scope > .bn-block > .bn-block-content";
// React node views (math, mermaid, frame) put a `.react-renderer` wrapper between `.bn-block` and `.bn-block-content`; headings and the rest
// don't. This accepts both shapes for one content type.
const selfOf = (type: string) =>
  [":scope > .bn-block > .bn-block-content", ":scope > .bn-block > .react-renderer > .bn-block-content"].map((s) => `${s}[data-content-type="${type}"]`).join(", ");
const MATH_SELF = selfOf("math");
const MERMAID_SELF = selfOf("mermaid");
const FRAME_SELF = selfOf("frame");

function headingLevel(unit: HTMLElement): number | null {
  const content = unit.matches(".bn-block-outer") ? unit.querySelector<HTMLElement>(`${OUTER_SELF}[data-content-type="heading"]`) : null;
  if (!content) return null;
  const level = Number(content.getAttribute("data-level") ?? "1");
  return Number.isFinite(level) ? level : 1;
}

// Table cells are `<td><p>` without .bn-inline-content; math, mermaid and frame are matched on data-tex / data-code / data-html, which is what the server indexes.
function ownText(outer: HTMLElement): string {
  const math = outer.querySelector<HTMLElement>(MATH_SELF);
  if (math) return math.getAttribute("data-tex") ?? "";
  const mermaid = outer.querySelector<HTMLElement>(MERMAID_SELF);
  if (mermaid) return mermaid.getAttribute("data-code") ?? "";
  const frame = outer.querySelector<HTMLElement>(FRAME_SELF);
  if (frame) return frame.getAttribute("data-html") ?? "";
  const content = outer.querySelector<HTMLElement>(OUTER_SELF);
  if (!content) return "";
  return Array.from(content.querySelectorAll<HTMLElement>(".bn-inline-content, pre, td, th"))
    .map((el) => el.textContent ?? "")
    .join("\n");
}

export function topUnits(root: HTMLElement): HTMLElement[] | null {
  const group = root.querySelector<HTMLElement>(GROUP);
  if (!group) return null;
  return Array.from(group.querySelectorAll<HTMLElement>(':scope > :is(.bn-block-outer, [data-node-type="columnList"])'));
}

export function sectionUnits(root: HTMLElement, sectionId: string): HTMLElement[] | null {
  const units = topUnits(root);
  if (units === null) return null;
  let curId = TOP_SECTION_ID;
  let curLevel = 0;
  let found = sectionId === TOP_SECTION_ID;
  const picked: HTMLElement[] = [];
  for (const unit of units) {
    const level = headingLevel(unit);
    if (level !== null && (curLevel === 0 || level <= curLevel)) {
      curId = unit.getAttribute("data-id") ?? "";
      curLevel = level;
      // Duplicate ids from copy-paste: the server keeps only the first such section, so stop there too.
      if (curId === sectionId && found && sectionId !== TOP_SECTION_ID) break;
      if (curId === sectionId) found = true;
    }
    if (curId === sectionId) picked.push(unit);
  }
  return found ? picked : null;
}

/** A block's own row holds a collapsed toggle (`data-show-children="false"`); the open/close button is its direct child. */
export const COLLAPSED_TOGGLE = ':scope > .bn-block > :is(.bn-block-content, .react-renderer) .bn-toggle-wrapper[data-show-children="false"]';

/** Collapsed-toggle blocks that contain `outer` (not `outer` itself), outermost first. */
export function collapsedAncestors(root: HTMLElement, outer: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let node = outer.parentElement?.closest<HTMLElement>(".bn-block-outer") ?? null; node && root.contains(node); node = node.parentElement?.closest<HTMLElement>(".bn-block-outer") ?? null) {
    if (node.querySelector(COLLAPSED_TOGGLE) !== null) out.unshift(node);
  }
  return out;
}

// Children of a collapsed toggle are display:none and can't be scrolled to, so use the outermost collapsed toggle.
function visibleTarget(root: HTMLElement, outer: HTMLElement): HTMLElement {
  return collapsedAncestors(root, outer)[0] ?? outer;
}

function blockOuters(unit: HTMLElement): HTMLElement[] {
  return [...(unit.matches(".bn-block-outer[data-id]") ? [unit] : []), ...Array.from(unit.querySelectorAll<HTMLElement>(".bn-block-outer[data-id]"))];
}

export function findMatchBlock(root: HTMLElement, sectionId: string, findText: string): HTMLElement | null {
  const lowerTerms = lowerPlaceWords(findText);
  if (lowerTerms.length === 0) return null;
  const units = sectionUnits(root, sectionId);
  if (units === null) return null;
  for (const unit of units) {
    for (const outer of blockOuters(unit)) {
      if (firstFoldedHit(ownText(outer), lowerTerms) !== null) return visibleTarget(root, outer);
    }
  }
  return null;
}

// A math, mermaid or frame block's React node view is mounted first as an empty `.react-renderer` shell; its `.bn-block-content`
// (with data-tex / data-code / data-html) arrives on a later React commit, so until then its source can't be matched.
const NODE_VIEW_SHELL = ":scope > .bn-block > .react-renderer:is(.node-math, .node-mermaid, .node-frame)";

/** True while a math, mermaid or frame block in the section hasn't rendered its content yet. */
export function sectionNodeViewPending(root: HTMLElement, sectionId: string): boolean {
  const units = sectionUnits(root, sectionId);
  if (units === null) return false;
  return units.some((unit) =>
    blockOuters(unit).some((outer) => {
      const shell = outer.querySelector(NODE_VIEW_SHELL);
      return shell !== null && shell.querySelector(":scope > .bn-block-content") === null;
    }),
  );
}
