import { createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { MultipartFile } from "@fastify/multipart";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import {
  MAX_SVG_UPLOAD_BYTES, sanitizeUploadFileName, UPLOAD_FRAMING_ALLOWANCE_BYTES, uploadLimitClass, type StorageQuotaErrorDetail, type UploadCategory,
} from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { drainWithCap } from "../http/drain.js";
import { sendError, sendStorageQuotaExceeded } from "../http/errors.js";
import type { SiteLimits } from "../site-limits/store.js";
import type { StorageSpace } from "../storage/space.js";
import { precheckDetail, readSpaceUsage, remainingRoom, type SpaceUsage } from "../storage/usage.js";
import { classifyUploadHead, HEAD_BYTES, verifyWholeFile, type HeadVerdict, type SvgRefusal } from "./detect.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by `precheckUploadRoom`: bytes left in the space, `null` = no limit. */
    uploadRoom?: number | null;
    /** Set with a non-null `uploadRoom`: what a refusal for room reports. */
    uploadSpace?: { space: StorageSpace; usage: SpaceUsage };
  }
}

const MIB = 1_048_576;

export const UNSUPPORTED_UPLOAD_MESSAGE =
  "Unsupported file type. Upload an image (PNG, JPEG, GIF, WebP or SVG), audio, video, a PDF, an Office or OpenDocument file, or a text file.";

const MAX_ECHOED_PREFIX_CHARS = 64;

/** The prefix comes from an untrusted file and is echoed to clients that may render it: bound its length and drop invisible direction/format characters. */
export function echoablePrefix(prefix: string | undefined): string {
  let out = "";
  let kept = 0;
  for (const ch of prefix ?? "") {
    if (/[\p{Cc}\p{Cf}]/u.test(ch)) continue;
    if (kept === MAX_ECHOED_PREFIX_CHARS) return `${out}…`;
    out += ch;
    kept++;
  }
  return out;
}

/** An empty echoable prefix (all invisible characters) would read as `the prefix ""`, so the message leaves it out. */
export function undeclaredPrefixMessage(prefix: string | undefined): string {
  const shown = echoablePrefix(prefix);
  return shown === ""
    ? "SVG files must declare every namespace prefix they use."
    : `SVG files must declare every namespace prefix they use: the prefix "${shown}" has no matching xmlns declaration.`;
}

function svgRefusalMessage(refusal: SvgRefusal): string {
  if (refusal.svg === "missing_xmlns") return 'SVG files must declare xmlns="http://www.w3.org/2000/svg" on the root <svg> element.';
  if (refusal.svg === "undeclared_prefix") return undeclaredPrefixMessage(refusal.prefix);
  return "Unsupported image format. Upload a PNG, JPEG, GIF, WebP or SVG image.";
}

export function uploadLimitBytes(siteLimits: SiteLimits, category: UploadCategory): number {
  return siteLimits.get(uploadLimitClass(category) === "media" ? "uploadMediaMaxMib" : "uploadMaxMib") * MIB;
}

export function largestUploadLimit(siteLimits: SiteLimits): number {
  return Math.max(siteLimits.get("uploadMaxMib"), siteLimits.get("uploadMediaMaxMib")) * MIB;
}

/** Larger of the two live upload limits, doubled: the most a legitimate body can still be sending when the handler refuses it. */
export function uploadDrainCap(siteLimits: SiteLimits): number {
  return 2 * largestUploadLimit(siteLimits);
}

/** Declared body length, or null when absent (chunked) or malformed. */
export function declaredLength(request: FastifyRequest): number | null {
  const raw = request.headers["content-length"];
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  return Number(raw);
}

export class UploadRefusal extends Error {
  constructor(readonly reason: "empty" | "unsupported" | "too_large" | "svg_too_large" | "no_room") {
    super(reason);
  }
}

interface FileLimit {
  bytes: number;
  over: "too_large" | "svg_too_large";
}

interface ReceivedFile {
  verdict: HeadVerdict;
  size: number;
}

/**
 * Streams one file part into `tempPath`. Nothing is written before the head is classified; past `min(type limit, room)` the stream stops with an `UploadRefusal`,
 * which also destroys the part, so @fastify/multipart ends the parts() loop and stops reading the request.
 */
async function receiveFile(
  part: MultipartFile,
  tempPath: string,
  opts: { fileName: string | null; limitOf: (v: HeadVerdict) => FileLimit; room: number | null; log: FastifyBaseLogger },
): Promise<ReceivedFile> {
  const state: { verdict: HeadVerdict | null; size: number; limit: FileLimit; cap: number } = {
    verdict: null, size: 0, limit: { bytes: 0, over: "too_large" }, cap: 0,
  };
  const head: Buffer[] = [];
  let headLength = 0;

  // Decided by which bound is the cap, not by `size`: one chunk can cross both.
  const overCap = (): UploadRefusal | null =>
    state.size <= state.cap ? null : new UploadRefusal(state.cap < state.limit.bytes ? "no_room" : state.limit.over);

  const decide = async (): Promise<Buffer> => {
    const buffered = Buffer.concat(head);
    head.length = 0;
    let found: HeadVerdict | null;
    try {
      found = await classifyUploadHead(buffered.subarray(0, HEAD_BYTES), opts.fileName);
    } catch (err) {
      // file-type can throw on crafted input; such a file is simply not a supported type.
      opts.log.warn({ err }, "upload type detection failed");
      found = null;
    }
    if (found === null) throw new UploadRefusal("unsupported");
    state.verdict = found;
    state.limit = opts.limitOf(found);
    state.cap = opts.room === null ? state.limit.bytes : Math.min(state.limit.bytes, opts.room);
    const refusal = overCap();
    if (refusal !== null) throw refusal;
    return buffered;
  };

  const gate = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      state.size += chunk.length;
      if (state.verdict !== null) {
        const refusal = overCap();
        if (refusal !== null) callback(refusal);
        else callback(null, chunk);
        return;
      }
      head.push(chunk);
      headLength += chunk.length;
      if (headLength < HEAD_BYTES) {
        callback();
        return;
      }
      decide().then(buffered => callback(null, buffered), callback);
    },
    flush(callback) {
      if (state.verdict !== null) {
        callback();
        return;
      }
      if (headLength === 0) {
        callback(new UploadRefusal("empty"));
        return;
      }
      decide().then(buffered => callback(null, buffered), callback);
    },
  });
  // busboy truncates a file past the larger of the two limits and drops the rest; without this the parts() loop would go on reading the body to its end.
  part.file.once("limit", () => gate.destroy(new UploadRefusal("too_large")));

  const out = createWriteStream(tempPath, { flags: "wx" });
  // A destroyed write stream may still be opening its file: unlinking before `close` could leave an empty temp file behind.
  const closed = new Promise<void>(resolve => out.once("close", () => resolve()));
  try {
    await pipeline(part.file, gate, out);
  } finally {
    await closed;
  }
  if (state.verdict === null) throw new UploadRefusal("unsupported");
  return { verdict: state.verdict, size: state.size };
}

// An unread body would hang the socket (@fastify/multipart doesn't read it), so a refusal after authentication closes the connection.
export function refuse(reply: FastifyReply): FastifyReply {
  return reply.header("connection", "close");
}

/**
 * Lock-free room check before the body is read; the authoritative fit check is the transaction's `assertSpaceRoomInTx`. The declared length includes multipart
 * framing, hence the allowance. False means the 409 has been sent.
 */
export async function precheckUploadRoom(db: Db, request: FastifyRequest, reply: FastifyReply, space: StorageSpace): Promise<boolean> {
  const usage = await readSpaceUsage(db, space);
  const room = remainingRoom(usage);
  request.uploadRoom = room;
  if (room === null) return true;
  request.uploadSpace = { space, usage: usage! };
  const declared = declaredLength(request);
  if (room <= 0 || (declared !== null && declared - UPLOAD_FRAMING_ALLOWANCE_BYTES > room)) {
    sendStorageQuotaExceeded(refuse(reply), await precheckDetail(db, request.user!, space, usage!));
    return false;
  }
  return true;
}

/** What a refusal for room while streaming reports; only reachable after `precheckUploadRoom` set a non-null room. */
export function precheckQuotaDetail(db: Db, request: FastifyRequest): Promise<StorageQuotaErrorDetail> {
  return precheckDetail(db, request.user!, request.uploadSpace!.space, request.uploadSpace!.usage);
}

export type UploadPartResult =
  | { ok: true; fileName: string | null; mime: string; size: number }
  | { ok: false; reply: (reply: FastifyReply, ctx: { quotaDetail: () => Promise<StorageQuotaErrorDetail> }) => FastifyReply | Promise<FastifyReply> };

/**
 * Reads the request's one file part into `tempPath` and checks the whole file. On refusal the caller must delete the temp file itself and then send `reply(...)`; `room`
 * is the pre-checked bytes left in the space (`null` = no limit). Running the parts loop to the end is what drains the multipart body (file backpressure is released only by
 * consuming; drainWithCap only helps before multipart parsing started). `limits.files` is deliberately not set: the plugin would throw FilesLimitError (413) outside our error classification.
 */
export async function receiveUploadPart(
  request: FastifyRequest,
  opts: { tempPath: string; siteLimits: SiteLimits; room: number | null },
): Promise<UploadPartResult> {
  const drainCap = (): number => uploadDrainCap(opts.siteLimits);
  const limitOf = (v: HeadVerdict): FileLimit => {
    const bytes = uploadLimitBytes(opts.siteLimits, v.category);
    return v.whole === "svg" && bytes > MAX_SVG_UPLOAD_BYTES ? { bytes: MAX_SVG_UPLOAD_BYTES, over: "svg_too_large" } : { bytes, over: "too_large" };
  };

  let received: ReceivedFile | undefined;
  let fileName: string | null = null;
  let refusal: UploadRefusal | undefined;
  let sawFile = false;

  try {
    for await (const part of request.parts({ limits: { fileSize: largestUploadLimit(opts.siteLimits) } })) {
      if (part.type !== "file") continue;
      if (sawFile) {
        part.file.resume();
        continue;
      }
      sawFile = true;
      fileName = sanitizeUploadFileName(part.filename ?? "");
      try {
        received = await receiveFile(part, opts.tempPath, { fileName, limitOf, room: opts.room, log: request.log });
      } catch (err) {
        if (!(err instanceof UploadRefusal)) throw err;
        refusal = err;
        break;
      }
    }
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException).syscall === "string") {
      request.log.error({ err }, "writing an upload to disk failed");
      return { ok: false, reply: reply => sendError(refuse(reply), 500, "internal", "Internal server error.") };
    }
    // busboy's cleanup only unpipes; once request.pipe(bb) ran, Node considers the request consumed and skips its automatic _dump(), so the rest of the body stays paused and app.close()
    // waits forever for the connection (pinned by "real socket: parts over the limit" in test/uploads.test.ts).
    drainWithCap(request, drainCap());
    // All other plugin errors (missing boundary, FST_PARTS_LIMIT, FST_FIELDS_LIMIT) map to 400 invalid_body; rethrowing would reach the global handler's clientErrorCode with a wrong code.
    request.log.warn({ err }, "multipart 解析失敗");
    return { ok: false, reply: reply => sendError(reply, 400, "invalid_body", "The upload isn't valid multipart/form-data.") };
  }

  if (refusal !== undefined) {
    const reason = refusal.reason;
    return {
      ok: false,
      reply: (reply, ctx) => {
        // The rest of the body is never read, so the connection can't be reused.
        refuse(reply);
        switch (reason) {
          case "empty":
            return sendError(reply, 400, "invalid_body", "The upload has no file.");
          case "unsupported":
            return sendError(reply, 415, "unsupported_media_type", UNSUPPORTED_UPLOAD_MESSAGE);
          case "too_large":
            return sendError(reply, 413, "file_too_large", "The file is over the size limit.");
          case "svg_too_large":
            return sendError(reply, 413, "file_too_large", `SVG files can be at most ${MAX_SVG_UPLOAD_BYTES / MIB} MiB.`);
          case "no_room":
            return ctx.quotaDetail().then(detail => sendStorageQuotaExceeded(reply, detail));
        }
      },
    };
  }

  if (!sawFile || received === undefined) {
    // Defensive and idempotent: the loop above should already have drained the body.
    drainWithCap(request, drainCap());
    return { ok: false, reply: reply => sendError(reply, 400, "invalid_body", "The upload has no file.") };
  }

  let mime: string;
  let refusalMessage = UNSUPPORTED_UPLOAD_MESSAGE;
  try {
    const whole = await verifyWholeFile(opts.tempPath, received.verdict);
    if (whole === null) throw new UploadRefusal("unsupported");
    if ("svg" in whole) {
      refusalMessage = svgRefusalMessage(whole);
      throw new UploadRefusal("unsupported");
    }
    mime = whole.mime;
  } catch (err) {
    if (!(err instanceof UploadRefusal)) request.log.warn({ err }, "upload whole-file check failed");
    return { ok: false, reply: reply => sendError(reply, 415, "unsupported_media_type", refusalMessage) };
  }
  return { ok: true, fileName, mime, size: received.size };
}
