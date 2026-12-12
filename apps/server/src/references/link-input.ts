import { z } from "zod";
import { normalizeLinkTitle, normalizeLinkUrl, type ErrorCode } from "@knotebook/shared";
import { INVALID_LINK_TITLE_MESSAGE, invalidLinkUrlMessage } from "./messages.js";

const linkBodySchema = z.object({ url: z.string(), title: z.string().nullable().optional() }).strict();

export type LinkInput = { ok: true; url: string; title: string | null } | { ok: false; code: ErrorCode; message: string };

/** A `{ url, title? }` request body, normalized for storage; every refusal is a 400. */
export function parseLinkInput(body: unknown): LinkInput {
  const parsed = linkBodySchema.safeParse(body ?? {});
  if (!parsed.success) return { ok: false, code: "invalid_body", message: "Invalid request body." };
  const url = normalizeLinkUrl(parsed.data.url);
  if (!url.ok) return { ok: false, code: "invalid_url", message: invalidLinkUrlMessage(url.reason) };
  const title = normalizeLinkTitle(parsed.data.title);
  if (!title.ok) return { ok: false, code: "invalid_title", message: INVALID_LINK_TITLE_MESSAGE };
  return { ok: true, url: url.url, title: title.title };
}
