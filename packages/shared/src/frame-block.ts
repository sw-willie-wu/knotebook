// No BlockNote import: fence-blocks.ts imports this file, and note-schema-config -> site-link -> note-markdown ->
// fence-blocks is already a cycle there.
export const FRAME_HTML_MAX_BYTES = 131_072;
export const FRAME_HEIGHT_DEFAULT = 320;
export const FRAME_HEIGHT_MIN = 80;
export const FRAME_HEIGHT_MAX = 2000;

export function frameHtmlBytes(html: string): number {
  return new TextEncoder().encode(html).length;
}

/** A non-string counts as empty, not as too large: every reader treats it as "". */
export function frameHtmlTooLarge(html: unknown): boolean {
  return typeof html === "string" && frameHtmlBytes(html) > FRAME_HTML_MAX_BYTES;
}

export function clampFrameHeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return FRAME_HEIGHT_DEFAULT;
  return Math.min(FRAME_HEIGHT_MAX, Math.max(FRAME_HEIGHT_MIN, Math.round(value)));
}

const FRAME_HEIGHT_COMMENT = /^[ \t]*<!--[ \t]*height:[ \t]*(\d{1,9})(?:[ \t]*px)?[ \t]*-->/i;

/** The height asked for by a `<!-- height: 500 -->` comment that starts the source; anything else is an ordinary comment. */
export function frameHeightComment(html: string): number | undefined {
  const match = FRAME_HEIGHT_COMMENT.exec(html);
  return match === null ? undefined : clampFrameHeight(Number(match[1]));
}

// A media query, not `color-scheme: light dark`: WebKit resolves that keyword pair from the operating system, while all
// three engines answer the query from the iframe element's own color-scheme, which follows the app's theme.
// In a layer that comes first, so that any color-scheme rule of the source wins, layered or not.
const FRAME_THEME_STYLE =
  "<style>@layer{:root{color-scheme:light}@media (prefers-color-scheme:dark){:root{color-scheme:dark}}}</style>";

// Each part stops at the next `<`, which keeps the scan linear on a hostile source.
const COLOR_SCHEME_META = /<meta\b[^<>]*\bname\s*=\s*["']?color-scheme\b/i;

/** What goes before a frame's source; empty when the source has a color-scheme meta, which any CSS rule would override. */
export function frameThemeStyle(html: string): string {
  return COLOR_SCHEME_META.test(html) ? "" : FRAME_THEME_STYLE;
}

/** The same rule for the frame host's ES5 bootstrap, which can't import it. */
export const FRAME_THEME_SOURCE = { style: FRAME_THEME_STYLE, metaPattern: COLOR_SCHEME_META.toString() } as const;

type AnyBlock = { type?: unknown; props?: Record<string, unknown>; content?: unknown; children?: unknown };

function childrenOf(block: AnyBlock): AnyBlock[] {
  return Array.isArray(block.children) ? (block.children as AnyBlock[]) : [];
}

function flattenFrames(blocks: readonly AnyBlock[], out: AnyBlock[]): AnyBlock[] {
  for (const block of blocks) {
    if (block.type === "frame") out.push(block);
    flattenFrames(childrenOf(block), out);
  }
  return out;
}

/**
 * Gives frames that came back from a Markdown rewrite the height of the frame they replace: first the one with the same
 * source, then, for a source that changed, one whose height comment asks for the same height, then the one in the same
 * place among those left, so that a height a person dragged gives way only to a new number. `before` must hold only what
 * `after` replaces: for an insertion, or blocks that bring their own heights, don't call this. Neither argument is modified.
 */
export function carryFrameHeights<B>(before: readonly B[], after: readonly B[]): B[] {
  const candidates = flattenFrames(before as readonly AnyBlock[], []).map(block => {
    const html = block.props?.html;
    // Only the stored side is normalised: a fence read drops one trailing LF and a write turns CR and CRLF into LF.
    return {
      height: block.props?.height,
      used: false,
      html,
      fenceHtml: typeof html === "string" ? html.replace(/\r\n?/g, "\n").replace(/\n$/, "") : undefined,
      comment: typeof html === "string" ? frameHeightComment(html) : undefined,
    };
  });
  // A height other than the comment's was written on the block itself, so it is not a fence's.
  const arrived = flattenFrames(after as readonly AnyBlock[], []).flatMap(block => {
    const html = block.props?.html;
    if (typeof html !== "string") return [];
    const comment = frameHeightComment(html);
    return block.props?.height === undefined || block.props.height === comment ? [{ block, html, comment }] : [];
  });
  const heights = new Map<AnyBlock, unknown>();
  const claim = (block: AnyBlock, matches: (c: (typeof candidates)[number]) => boolean, takesHeight = true): boolean => {
    const hit = candidates.find(c => !c.used && matches(c));
    if (hit === undefined) return false;
    hit.used = true;
    if (takesHeight && hit.height !== undefined) heights.set(block, hit.height);
    return true;
  };
  // Every unchanged frame claims first, so a changed one can't take its height.
  const changed = arrived.filter(({ block, html }) => !claim(block, c => c.html === html || c.fenceHtml === html));
  const rest = changed.filter(({ block, comment }) => comment === undefined || !claim(block, c => c.comment === comment));
  // Position says which frame is which only when none was added or removed; otherwise a new frame could take a height dragged for another.
  if (rest.length === candidates.filter(c => !c.used).length) {
    for (const { block, comment } of rest) claim(block, () => true, comment === undefined);
  }
  const walk = (blocks: readonly AnyBlock[]): AnyBlock[] =>
    blocks.map(block => {
      const next = heights.has(block) ? { ...block, props: { ...block.props, height: heights.get(block) } } : block;
      const kids = childrenOf(next);
      if (kids.length === 0) return next;
      const carried = walk(kids);
      return carried.some((k, i) => k !== kids[i]) ? { ...next, children: carried } : next;
    });
  return walk(after as readonly AnyBlock[]) as unknown as B[];
}

/**
 * True for a `frame` block whose source is over the cap, or a `codeBlock` still tagged `frame` with a source: a fence over
 * the cap is the only way a frame code block survives `restoreFenceBlocks`.
 */
export function findOversizeFrame(blocks: readonly unknown[]): boolean {
  for (const raw of blocks) {
    if (typeof raw !== "object" || raw === null) continue;
    const block = raw as AnyBlock;
    if (block.type === "frame" && frameHtmlTooLarge(block.props?.html)) return true;
    if (block.type === "codeBlock" && Array.isArray(block.content)) {
      const language = block.props?.language;
      if (typeof language === "string" && language.trim().toLowerCase() === "frame") {
        const source = (block.content as Array<{ text?: string }>).map(c => c.text ?? "").join("");
        if (source !== "") return true;
      }
    }
    if (findOversizeFrame(childrenOf(block))) return true;
  }
  return false;
}

export const FRAME_SCRIPTS_POLICIES = ["off", "members", "everyone"] as const;
export type FrameScriptsPolicy = (typeof FRAME_SCRIPTS_POLICIES)[number];

/** Who is looking: a signed-in reader in the app, a visitor of a public share page (even when signed in), or a surface that never runs frames. */
export type FrameRunContext = "member" | "public" | "none";

/** Anything but a known context and a known policy (absent, older server, unknown value) denies. */
export function frameRunAllowed(context: FrameRunContext, policy: FrameScriptsPolicy | undefined): boolean {
  if (policy === "everyone") return context === "member" || context === "public";
  return policy === "members" && context === "member";
}

export interface ContentSettingsDto {
  frameScripts: FrameScriptsPolicy;
}
