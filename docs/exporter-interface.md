# Writing your own document exporter

This document specifies the **v1** HTTP contract between Knotebook (`apps/server`) and the optional document export sidecar (`apps/exporter`, #792). Any service that implements this contract—regardless of language or rendering engine—can be configured via `EXPORTER_URL` and `EXPORTER_SECRET`.

Machine-checked examples live in `apps/exporter/contract/v1/examples/`.

## Authentication and transport

- Every endpoint (including `/v1/health`) requires `Authorization: Bearer <EXPORTER_SECRET>`, checked in constant time. Missing or invalid tokens must return `401` with an error JSON body.
- Responses should send `Connection: close` and `Cache-Control: no-store`.
- Run the sidecar on an `internal: true` Docker network with no outbound internet access, `read_only: true`, `cap_drop: [ALL]`, and `no-new-privileges:true`. Never fetch external URLs or execute untrusted `<script>` tags during conversion.

## `GET /v1/health`

Must respond immediately without waiting for in-flight export jobs.

Response (`200 OK`, `application/json`, max 1 MiB):

```json
{
  "schema_version": 1,
  "spec_versions": [1],
  "tool": {
    "name": "knotebook-exporter",
    "release": "0.21.0",
    "exporter_version": "0.1.0",
    "flavor": "standard"
  },
  "engines": {
    "docx": "python-docx 1.2.0",
  },
  "capabilities": {
    "formats": ["docx"],
    "max_concurrency": 2
  },
  "limits": {
    "max_body_bytes": 67108864,
    "max_assets": 200,
    "timeout_sec": 60
  }
}
```

- `spec_versions` must include `1`.
- `capabilities.formats` lists the formats this instance accepts (`"pdf"`, `"docx"`). Knotebook shows only the formats advertised here in the note **Export** menu.

## `POST /v1/export?format=<format>`

- Query parameter `format` is one of the formats advertised in `capabilities.formats`.
- Request body (`Content-Type: application/zip`, bounded by `limits.max_body_bytes`) is an **Export Bundle ZIP** containing:
  - `document.json`: UTF-8 **Export IR v1** JSON (`schema_version: 1`, `title`, `exportedAt`, `frameScripts`, `blocks`, `assets`). Knowledge metadata has already been stripped and wikilink display text has already been resolved by the server.
  - `assets/<uuid>`: only attachments belonging to the note (`upload.noteId === note.id`) that are referenced in `blocks`.
- Reject path traversal, symlinks, and oversized uncompressed archives.
- Success (`200 OK`): stream the converted binary with its MIME type (`application/pdf`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, or `application/vnd.openxmlformats-officedocument.presentationml.presentation`) and `Content-Length`.
- Cancellation: if the client closes the connection mid-request, abort and terminate the worker promptly.

## Error responses

All non-`200` responses return `application/json`:

```json
{
  "schema_version": 1,
  "tool": { "name": "knotebook-exporter", "release": "0.21.0", "exporter_version": "0.1.0", "flavor": "standard" },
  "error": {
    "code": "unsupported_format",
    "message": "Requested export format is not supported."
  }
}
```

| Status | Meaning |
|---|---|
| `400` | Malformed request or missing `format` |
| `401` | Missing or invalid bearer token |
| `413` | Request body, uncompressed archive, or asset count exceeds sidecar limits (`tool` included) |
| `415` | Requested `format` is not supported by this flavor (`tool` included) |
| `422` | Invalid ZIP bundle or invalid Export IR v1 JSON (`tool` included) |
| `500` | Conversion error or timeout (never include note content in error messages or logs) |
| `503` | Sidecar at `max_concurrency` (`Retry-After` header recommended). Free the slot before you send the answer: the server may send the next request as soon as it has it. |
