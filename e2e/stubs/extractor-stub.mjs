// e2e/stubs/extractor-stub.mjs
//
// Zero-dependency stand-in for the attachment text extractor (apps/extractor), speaking its v1 HTTP contract (#664).
// It parses nothing: a PDF answers with the segments written on a `KNOTEBOOK-E2E-SEGMENTS <json array>` line after
// `%%EOF` (one empty page without it), a `text/*` file comes back as one section, anything else is 415.
// A text file with a line `KNOTEBOOK-E2E-DELAY-MS <n>` is answered after n milliseconds (at most 15000).
// Real extraction is tested by the extractor's own tests; this only lets e2e drive the server through the contract.

import { createServer } from "node:http";

const PORT = 8080;
const SECRET = process.env.EXTRACTOR_SECRET ?? "";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MARKER = "KNOTEBOOK-E2E-SEGMENTS ";
const DELAY_MARKER = /^KNOTEBOOK-E2E-DELAY-MS (\d+)$/m;
const MAX_DELAY_MS = 15_000;
const TOOL = { name: "knotebook-extractor-e2e-stub", release: "0.0.0-e2e", extractor_version: 1, flavor: "ocr" };
const FORMATS = ["application/pdf", "text/plain", "text/csv", "text/markdown"];

const HEALTH = {
  schema_version: 1,
  spec_versions: [1],
  tool: TOOL,
  engines: { stub: null },
  capabilities: { formats: FORMATS, ocr: true, render: false },
  limits: { max_body_bytes: MAX_BODY_BYTES, max_render_pages: 10 },
};

// No keep-alive, as in the real extractor: a body left unread can never be taken for the next request.
function reply(res, status, body) {
  const json = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, { "content-type": "application/json", "content-length": json.length, connection: "close" });
  res.end(json);
}

function error(res, status, code, withTool = false) {
  reply(res, status, { schema_version: 1, ...(withTool ? { tool: TOOL } : {}), error: { code, message: `e2e stub: ${code}` } });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function segment(kind, number, text, source) {
  return { kind, number, label: "", format: "text", source, text };
}

function pdfSegments(body) {
  const latin1 = body.toString("latin1");
  const eof = latin1.lastIndexOf("%%EOF");
  const start = eof === -1 ? -1 : latin1.indexOf(MARKER, eof);
  if (start === -1) return [segment("page", 1, "", "none")];
  const end = latin1.indexOf("\n", start);
  const line = body.subarray(start + MARKER.length, end === -1 ? body.length : end).toString("utf8");
  const parsed = JSON.parse(line);
  if (!Array.isArray(parsed)) throw new Error("segments must be an array");
  return parsed.map((s, i) => ({ ...segment("page", i + 1, "", "text_layer"), ...s }));
}

function success(segments, pageCount) {
  return {
    schema_version: 1,
    tool: TOOL,
    status: "done",
    page_count: pageCount,
    segments,
    pages_without_text: segments.filter(s => s.kind === "page" && s.source !== "text_layer").map(s => s.number),
    truncated: null,
    warnings: [],
  };
}

const server = createServer(async (req, res) => {
  try {
    // Answering before the whole body is read and then closing makes the kernel reset the connection, which can
    // swallow the answer on the server's side.
    const body = await readBody(req);
    if (req.headers.authorization !== `Bearer ${SECRET}` || SECRET === "") return error(res, 401, "unauthorized");
    const path = new URL(req.url ?? "/", "http://stub").pathname;
    if (req.method === "GET" && path === "/v1/health") return reply(res, 200, HEALTH);
    if (req.method !== "POST" || path !== "/v1/extract") return error(res, 400, "invalid_request");

    const mime = (req.headers["x-knotebook-mime"] ?? "").split(";")[0].trim().toLowerCase();
    if (mime === "" || req.headers["content-length"] === undefined) return error(res, 400, "invalid_request");
    if (mime === "application/pdf") {
      let segments;
      try {
        segments = pdfSegments(body);
      } catch {
        return error(res, 422, "unreadable", true);
      }
      return reply(res, 200, success(segments, Math.max(0, ...segments.filter(s => s.kind === "page").map(s => s.number))));
    }
    if (mime.startsWith("text/")) {
      const text = new TextDecoder("utf-8").decode(body);
      const delay = Math.min(Number(DELAY_MARKER.exec(text)?.[1] ?? 0), MAX_DELAY_MS);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      return reply(res, 200, success([segment("section", 1, text, "text_layer")], null));
    }
    return error(res, 415, "unsupported_type", true);
  } catch (err) {
    console.error("[extractor-stub] unhandled error", err);
    if (!res.headersSent) error(res, 500, "internal");
  }
});

// Must bind 0.0.0.0: the app container reaches it by its service name on the compose network.
server.listen(PORT, "0.0.0.0", () => {
  console.log(`[extractor-stub] listening on 0.0.0.0:${PORT}`);
});
