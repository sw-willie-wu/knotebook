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
 * Gives frames that came back from a Markdown rewrite (no `height`) the height of the frame they replace, matched by source.
 * Neither argument is modified.
 */
export function carryFrameHeights<B>(before: readonly B[], after: readonly B[]): B[] {
  const candidates = flattenFrames(before as readonly AnyBlock[], []).map(block => {
    const html = block.props?.html;
    // Only the stored side is normalised: a fence read drops one trailing LF and a write turns CR and CRLF into LF.
    return { block, used: false, fenceHtml: typeof html === "string" ? html.replace(/\r\n?/g, "\n").replace(/\n$/, "") : undefined };
  });
  const walk = (blocks: readonly AnyBlock[]): AnyBlock[] =>
    blocks.map(block => {
      let next = block;
      if (block.type === "frame" && block.props?.height === undefined && typeof block.props?.html === "string") {
        const html = block.props.html;
        const hit = candidates.find(c => !c.used && (c.block.props?.html === html || c.fenceHtml === html));
        if (hit !== undefined) {
          hit.used = true;
          const height = hit.block.props?.height;
          if (height !== undefined) next = { ...block, props: { ...block.props, height } };
        }
      }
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
