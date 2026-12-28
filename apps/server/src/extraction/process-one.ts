import { open, type FileHandle } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { sanitizeForIndex } from "../notes/search-text.js";
import type { SiteLimits } from "../site-limits/store.js";
import { uploadFilePath } from "../uploads/service.js";
import type { ExtractorClient, ExtractOutcome } from "./client.js";
import type { ExtractorTool } from "./contract.js";
import { effectiveMaxBytes } from "./effective-limit.js";
import type { HealthSnapshot, RoundEnd } from "./health.js";
import type { AttachmentOcrMode } from "./settings.js";
import { claimFileId, type Claim } from "./tx/claim.js";
import type { ResultInput, VersionInput } from "./tx/write-result.js";

/**
 * `code` is for the log line only: the error code written, or what went wrong when nothing was settled.
 * `endRound` "error" ends the round without touching the health state.
 */
export interface ProcessOutcome { write: ResultInput; endRound: RoundEnd | "error" | null; code: string | null }

export interface ProcessDeps {
  client: ExtractorClient;
  siteLimits: SiteLimits;
  uploadsDir: string;
  /** Taken when the round claimed this file; its tool is the version the file is settled against when no response carries one. */
  health: HealthSnapshot;
  ocrMode: AttachmentOcrMode;
  signal: AbortSignal;
}

const ERROR_CODE_MAX = 100;

// The release text comes from the sidecar; a value the column can't store would fail every write for this file, the attempt count included.
export const versionOf = (tool: ExtractorTool): VersionInput => ({ extractorVersion: tool.extractor_version, flavor: tool.flavor, toolRelease: sanitizeForIndex(tool.release) });

const toolChanged = (cached: ExtractorTool, got: ExtractorTool) => cached.extractor_version !== got.extractor_version || cached.flavor !== got.flavor;

const GONE_ERRNOS = new Set(["ENOENT", "ENOTDIR"]);

/** Only the errno name: Node's message for a file error carries the path. */
function errnoName(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : "read_error";
}

type Opened = { kind: "open"; handle: FileHandle } | { kind: "gone" } | { kind: "error"; errno: string };

/** Gone means the bytes the row describes are no longer there; any other error may pass (EMFILE) and is not the file's verdict. */
async function openStored(uploadsDir: string, claim: Claim): Promise<Opened> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(uploadFilePath(uploadsDir, claimFileId(claim)), "r");
    const st = await handle.stat();
    if (st.isFile() && st.size === claim.size) return { kind: "open", handle };
    await handle.close().catch(() => {});
    return { kind: "gone" };
  } catch (err) {
    await handle?.close().catch(() => {});
    const errno = errnoName(err);
    return GONE_ERRNOS.has(errno) ? { kind: "gone" } : { kind: "error", errno };
  }
}

/** Counted, so a file that can't be read ends as failed after three tries; the sidecar did nothing wrong, so its state is left alone. */
const readFailed = (claim: Claim, version: VersionInput, errno: string): ProcessOutcome => ({
  write: { kind: "attempt_failed", claim, version }, endRound: "error", code: errno,
});

export async function processClaim(deps: ProcessDeps, claim: Claim): Promise<ProcessOutcome> {
  const cached = deps.health.tool;
  // Rounds run only while connected, so a cached tool is always there; without one there is no version to settle against.
  if (cached === null) return { write: { kind: "release", claim }, endRound: "unreachable", code: "no_health" };
  const healthVersion = versionOf(cached);
  const limits = deps.siteLimits;

  if (claim.size > effectiveMaxBytes(limits, deps.health)) {
    return { write: { kind: "final_failure", claim, status: "failed", errorCode: "too_large", version: healthVersion }, endRound: null, code: "too_large" };
  }
  const opened = await openStored(deps.uploadsDir, claim);
  if (opened.kind === "gone") {
    return { write: { kind: "final_failure", claim, status: "failed", errorCode: "file_missing", version: healthVersion }, endRound: null, code: "file_missing" };
  }
  if (opened.kind === "error") return readFailed(claim, healthVersion, opened.errno);

  // Piped through a separate stream so an error seen here can only come from reading the file: the client's pipeline destroys the
  // stream it was given with the request's own error when the sidecar side fails.
  const file = opened.handle.createReadStream();
  const body = new PassThrough();
  let readError: unknown = null;
  file.on("error", err => {
    readError = err;
    body.destroy(err);
  });
  // The outcome comes from the client; this keeps a read error that lands before or after its pipeline from going unhandled.
  body.on("error", () => {});
  body.once("close", () => file.destroy());
  file.pipe(body);
  const ocr = deps.ocrMode === "sidecar" && deps.health.capabilities?.ocr === true ? "auto" : "off";
  const maxPages = limits.get("extractMaxPages");
  const maxChars = limits.get("extractTextMaxChars");
  const resume =
    claim.resume !== null && ocr === "auto" && deps.health.capabilities?.resume === true && claim.resume.fromPage <= maxPages && claim.resume.charsBefore < maxChars
      ? claim.resume
      : null;
  let outcome: ExtractOutcome;
  try {
    outcome = await deps.client.extract({
      body,
      size: claim.size,
      // The stored mime is one of the detector's fixed values; anything client-supplied could hold characters Node refuses in a header.
      mime: claim.mime,
      ocr,
      maxPages,
      maxChars: maxChars - (resume?.charsBefore ?? 0),
      fromPage: resume?.fromPage,
      timeoutMs: limits.get("extractTimeoutMs"),
      signal: deps.signal,
    });
  } finally {
    // A client that throws before reading would otherwise leave the file open until garbage collection; closing `body` closes the file.
    body.destroy();
  }
  // The client sees a file read error only as a dropped request (or one never sent, if it hit before the connection); blaming the
  // sidecar would mark it unreachable, and "not sent" would retry the file forever without counting.
  if (readError !== null && (outcome.kind === "fault" || outcome.kind === "not_sent")) return readFailed(claim, healthVersion, errnoName(readError));
  // Pages read by another version or without text recognition can't be joined to the stored ones. Counted, so that an extractor whose health answer and
  // results disagree isn't sent the file forever.
  if (resume !== null && outcome.kind === "ok" && toolChanged(cached, outcome.body.tool)) {
    return { write: { kind: "attempt_failed", claim, version: healthVersion }, endRound: "tool_changed", code: "tool_changed" };
  }
  return classify(outcome, claim, cached, healthVersion, resume?.fromPage);
}

function classify(outcome: ExtractOutcome, claim: Claim, cached: ExtractorTool, healthVersion: VersionInput, fromPage: number | undefined): ProcessOutcome {
  switch (outcome.kind) {
    case "ok":
      return { write: { kind: "success", claim, body: outcome.body, fromPage }, endRound: toolChanged(cached, outcome.body.tool) ? "tool_changed" : null, code: null };
    case "final": {
      const [status, errorCode] =
        outcome.status === 413 ? (["failed", "too_large"] as const)
        : outcome.status === 415 ? (["unsupported", "unsupported_type"] as const)
        // Sanitized and capped: the code comes from the sidecar, and a value the column can't store would fail every retry of this file.
        : (["failed", sanitizeForIndex(outcome.code.slice(0, ERROR_CODE_MAX))] as const);
      return {
        write: { kind: "final_failure", claim, status, errorCode, version: versionOf(outcome.tool) },
        endRound: toolChanged(cached, outcome.tool) ? "tool_changed" : null,
        code: errorCode,
      };
    }
    case "not_sent":
      return { write: { kind: "release", claim }, endRound: "unreachable", code: "not_sent" };
    case "busy":
      return { write: { kind: "release", claim }, endRound: "unreachable", code: "busy" };
    case "unauthorized":
      return { write: { kind: "release", claim }, endRound: "unauthorized", code: "unauthorized" };
    case "bad_request":
      return { write: { kind: "release", claim }, endRound: "bad_request", code: "bad_request" };
    case "fault":
      return { write: { kind: "attempt_failed", claim, version: healthVersion }, endRound: "unreachable", code: outcome.reason };
    case "aborted":
      return { write: { kind: "release", claim }, endRound: null, code: "aborted" };
  }
}
