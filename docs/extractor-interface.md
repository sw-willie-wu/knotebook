# Writing your own extractor

The server reads attachment text through an HTTP service, the extractor (see [Attachment text extraction](./self-hosting.md#attachment-text-extraction-optional)). The images built from `apps/extractor` are one implementation. Any service that answers the same requests can take their place: point `EXTRACTOR_URL` at it and give it the same `EXTRACTOR_SECRET`.

This page describes version 1 of the interface, as the server in this repository uses it. The version is in every path (`/v1/…`) and in the health answer's `spec_versions`; the server talks only to an extractor whose `spec_versions` includes `1`. Example bodies are in [`apps/extractor/contract/v1/examples/`](../apps/extractor/contract/v1/examples/), and the tests of both the server and the bundled extractor check them. A general plugin mechanism is a separate idea, discussed in #691.

## Requests

The server makes two kinds of request: `GET /v1/health` and `POST /v1/extract`. The bundled extractor also has `POST /v1/render`, which the server doesn't call yet.

- **Authentication.** Every request, the health check included, carries `Authorization: Bearer <EXTRACTOR_SECRET>`. Answer `401` to anything else.
- **Connections.** The server opens a new connection for every request and sends one request on it.
- **Read the whole body before you answer.** When you answer early (`401`, `413`, `415`, `503`), read the rest of the request body first, or discard it. If you close the connection with bytes still unread, the server can see a dropped connection instead of your answer, and counts that as a failed try (see the error table below). Before an early answer, the bundled extractor reads and discards the rest of the body when that is at most 16 MiB (or at most its own limit, when that is lower). When it is more, it sends the answer first, reads at most 16 MiB of the body, and closes once the server has closed or 5 seconds have passed. The server reads while it sends, so it gets such an answer; a client that sends the whole body before it reads can lose it.
- **Bodies.** Every answer is JSON with the top-level field `"schema_version": 1`, error answers included.
- **One file at a time.** The server sends one extraction at a time and waits for its answer before the next. It sends health checks meanwhile, and those must be answered: the bundled extractor answers them without waiting for the file. Files come newest upload first.
- **Base URL.** `EXTRACTOR_URL` is `http://` or `https://` with a host and an optional port, and no path. The server adds `/v1/health` and `/v1/extract` to it.

## `GET /v1/health`

The server asks every 60 seconds while it is connected, and otherwise after 15 seconds, doubling the wait up to 5 minutes. It waits at most 10 seconds and reads at most 1 MiB.

```json
{
  "schema_version": 1,
  "spec_versions": [1],
  "tool": { "name": "my-extractor", "release": "1.4.0", "extractor_version": 1, "flavor": "standard" },
  "engines": { "pdf": "some-library 2.0", "ocr": null },
  "capabilities": {
    "formats": ["application/pdf", "text/plain"],
    "ocr": false,
    "render": false
  },
  "limits": { "max_body_bytes": 4294967296, "max_render_pages": 10 }
}
```

Every field shown is required, those the server doesn't use included (`capabilities.resume` in the table below is optional); `engines` values may be `null`. An answer with a field missing shows **Incompatible version**.

| Field | What the server does with it |
|---|---|
| `spec_versions` | Must include `1`. |
| `tool.name`, `tool.release` | `release` is shown on the Plugins page and stored with each result; one different from the server's own version is logged as a warning. A change in either counts as a different tool (see `400` below). |
| `tool.extractor_version` | A whole number from 1 to 32767. Every result is stored with it, and when it changes, **every file is extracted again**. Raise it only when your output for the same file changes enough to be worth that. |
| `tool.flavor` | `standard` or `ocr`. Shown on the Plugins page, and stored with each result. |
| `engines` | Names and versions of what you use, or `null`. Not shown in this release. |
| `capabilities.formats` | The media types you read. The server sends only attachments and library files whose stored type, without parameters, is in this list. The types it stores include `application/pdf`, the Word, PowerPoint and Excel types (`.docx`, `.pptx`, `.xlsx`, and `application/msword`, `application/vnd.ms-excel` and `application/vnd.ms-powerpoint`), the OpenDocument types (`application/vnd.oasis.opendocument.text`, `…spreadsheet`, `…presentation`), and `text/plain`, `text/markdown` and `text/csv`. Text types are sent only when stored as UTF-8. |
| `capabilities.ocr` | When `true`, and an admin has OCR on, the server asks for OCR (`ocr=auto`). |
| `capabilities.resume` | Optional; leaving it out means `false`. When `true`, the server may ask you to go on with a scan that was cut short (`from_page`, below). |
| `limits.max_body_bytes` | The largest file you accept, in bytes. The server doesn't send a larger one: it marks it **Failed** (`too_large`). When this is less than the site's **Largest file to extract**, the Plugins page says that it is the limit in effect. The bundled extractor reports 4 GiB (`EXTRACTOR_MAX_BODY_BYTES`), or less when the file system of its work folder is smaller: that file system's size less a reserve, which is 1 GiB or 1/32 of the size, whichever is smaller. |
| `capabilities.render`, `limits.max_render_pages` | Read but not used in this release. |

How the server takes the answer:

| Answer | The Plugins page shows |
|---|---|
| `200` with a body that fits the shape above | **Connected** |
| `401` | **Secret doesn't match** |
| `200` with a body that doesn't fit, or over 1 MiB | **Incompatible version** |
| any other status, or no answer within 10 seconds | **Can't reach the extractor** |

Extraction runs only while the state is **Connected**.

## `POST /v1/extract`

```text
POST /v1/extract?ocr=auto&max_pages=1000&max_chars=1048576&timeout_ms=600000
Authorization: Bearer <secret>
Content-Type: application/octet-stream
Content-Length: <size of the file>
X-Knotebook-Mime: application/pdf
```

The body is the file, as stored.

- `X-Knotebook-Mime` is the type the server stored for the file, which can carry parameters (`text/plain; charset=utf-8`). Compare it without them.
- `ocr` is `auto` (recognise pages that have no text, if you can) or `off`.
- The server doesn't send a file larger than the site's **Largest file to extract** limit or than the `limits.max_body_bytes` of your last health answer: it marks it **Failed** (`too_large`) itself. The site limit is at most 4 GiB (4 294 967 296 bytes).
- `max_pages`, `max_chars` and `timeout_ms` are the site's limits (see [Site limits for extraction](./self-hosting.md#site-limits-for-extraction)). `max_chars` counts UTF-16 code units over all the text you return; the server doesn't cut text that goes over it. `timeout_ms` is how long you may take. The bundled extractor applies `max_pages` to PDF pages and PowerPoint slides only, not to Word sections, sheets or text files.
- `from_page=<n>`, a whole number from 1, is left out unless your health answer has `capabilities.resume` `true` and a PDF is read again, with `ocr=auto`, whose text recognition was cut short. Leave out the pages before `n`: the server keeps what it has of them, and ignores them if you return them. `segments`, `pages_without_text`, `status`, `truncated` and `warnings` are then about the pages from `n` on, but `page_count` is still that of the whole file. `max_pages` and the limit of 5000 segments still count from page 1; `max_chars` is only for the pages you return. Return a page you have recognised as `ocr` even when it is blank: pages with `source` `none` after the last `ocr` page count as not read yet. Also return each page you didn't get to with `source` `none` when you return a later page: the server goes on at the first `none` page after the last `ocr` page, or after the last page you returned if there is none (after a cut with `max_chars`, at the last `ocr` page itself), so a page you leave out in between is never asked for. An answer to a request with `from_page` whose `tool` has another `extractor_version` or `flavor` than your last health answer isn't joined to it: the server counts one try, checks health again and asks for the file again. Without `from_page`, read the file from its first page. The bundled extractor ignores the parameter for files other than PDFs. Example: [`extract.from-page.json`](../apps/extractor/contract/v1/examples/extract.from-page.json), the answer to `from_page=3` after [`extract.partial.json`](../apps/extractor/contract/v1/examples/extract.partial.json).
- The server waits for `timeout_ms` plus 10 seconds and 1 second for every 10 MiB of the file, then gives up. The extra time is for sending the file, so your own clock can start once you have all of it. Stop in time and return what you have, with `truncated.reason` `time`.

### A successful answer: `200`

```json
{
  "schema_version": 1,
  "tool": { "name": "my-extractor", "release": "1.4.0", "extractor_version": 1, "flavor": "ocr" },
  "status": "partial",
  "page_count": 6,
  "segments": [
    { "kind": "page", "number": 1, "label": "", "format": "text", "source": "text_layer", "text": "Inspection record" },
    { "kind": "page", "number": 2, "label": "", "format": "text", "source": "ocr", "text": "…" },
    { "kind": "page", "number": 3, "label": "", "format": "text", "source": "none", "text": "" }
  ],
  "pages_without_text": [2, 3],
  "truncated": { "reason": "max_pages", "at": { "kind": "page", "number": 4 } },
  "warnings": [{ "code": "ocr_page_failed", "message": "OCR failed on page 3" }]
}
```

| Field | Rules |
|---|---|
| `tool` | As in the health answer. A result whose `extractor_version` or `flavor` differs from the last health answer makes the server check health again before the next file. |
| `status` | `done`, or `partial` when the file wasn't extracted in full. When it is `partial`, `truncated` is `null` and there are fewer `segments` than `page_count`, people see that only that many pages could be read. |
| `page_count` | The file's page count, or `null` when it has none. A whole number from 0. |
| `segments` | At most 5000. Each is one page, slide, sheet or section (`kind`: `page`, `slide`, `sheet` or `section`) with a `number` from 1, unique per `kind` in the answer. `label` is at most 200 UTF-16 code units (a sheet's name, for example), `text` at most 100,000. `format` is `text` or `markdown`. `source` is `text_layer`, `ocr`, or `none` for a part where no text was found. |
| `pages_without_text` | Page numbers that had no text layer. Stored as a count. |
| `truncated` | `null`, or why extraction stopped early (`max_pages`, `max_chars`, `max_segments` or `time`) and `at`, the first part not returned in full. |
| `warnings` | At most 20, each `{code, message}`. |

The bundled extractor uses `page` for PDFs, `slide` for PowerPoint, `sheet` for Excel, and `section` for Word and text files, with `markdown` for Word and PowerPoint. When the worker reading a PDF is stopped, it returns the pages read until then as `partial`: with `truncated.reason` `time` when the time limit ran out, or with `truncated` `null` and the warning `worker_stopped` when the worker needed too much memory.

The whole answer may be at most 4 × `max_chars` + 5000 KiB + 1 MiB bytes. An answer that breaks any of these rules is treated like an error (below, "anything else").

The server replaces characters PostgreSQL can't store (NUL and unpaired surrogates) with U+FFFD. Parts whose `source` is `none` are what **Recognise scanned pages again** looks for.

When a file that already has text is extracted again with the same `extractor_version`, the new answer replaces the stored text only if every part that had text before still has text in it (the part named in `truncated.at` doesn't count); otherwise the stored text is kept. After a request with `from_page`, only the pages from `n` on are compared.

An answer with a new `extractor_version` replaces the stored text, with one exception: when it is `partial` and has no text for a part that was recognised before (stored with `source` `ocr` and text), the stored text is kept. Otherwise a scan read over several requests would be left with what one request reads.

### Errors

An error answer looks like this. For `413`, `415` and `422` it must include `tool`, or the server treats it as a broken answer.

```json
{
  "schema_version": 1,
  "tool": { "name": "my-extractor", "release": "1.4.0", "extractor_version": 1, "flavor": "standard" },
  "error": { "code": "unreadable", "message": "the file could not be parsed" }
}
```

| Status | When | What the server does |
|---|---|---|
| `400` | The request doesn't follow this interface. | Doesn't count it against the file, shows **Incompatible version** and sends no more files until the health answer names a different tool (name, release, version or flavour). |
| `401` | Wrong or missing secret. | Doesn't count it, shows **Secret doesn't match**. |
| `413` | The file is larger than you accept, or your disk can't hold a file of this size. | Marks the file **Failed** (`too_large`) and goes on with the next one. |
| `415` | You don't read this type. | Marks the file **Unsupported format**. |
| `422` | You can't extract this file. `error.code` says why. | Marks the file **Failed**, with the first 100 characters of `error.code`. |
| `503` | You are busy with another request, or your disk is full for now. Free the slot before you send the answer: the server may send the next request as soon as it has it. | Doesn't count it, shows **Can't reach the extractor**, and tries again after the next health check. |
| anything else | `500`, another status, a broken answer, a dropped connection, or no answer within `timeout_ms` + 10 seconds + 1 second for every 10 MiB of the file. | Counts one try against the file, and shows **Can't reach the extractor**. After three tries the file is **Failed** (`sidecar_error`). |

A connection that can't be made at all doesn't count against the file. A file marked **Failed** or **Unsupported format** isn't sent again until `extractor_version` changes, or, if it has parts with `source` `none`, an admin presses **Recognise scanned pages again**, or, for a failed file, someone presses **Retry**. A file that had text before keeps it when a later try fails.

The codes the bundled extractor uses for `422` are `unreadable`, `encrypted`, `limits_exceeded`, `timeout` (no text at all before the time limit; Word, PowerPoint, Excel and text files only, and a PDF only when opening it has already used 90 % of the time limit; a PDF whose first page has started ends as `partial`, or as `worker_killed` while no page read so far has text) and `worker_killed` (stopped by its memory or time limit).

## `POST /v1/render`

The bundled extractor also turns PDF pages into PNG images: `POST /v1/render?pages=3,5-7&long_edge=1600` with a PDF as the body (at most 10 pages; `long_edge` from 512 to 2048 pixels, 1600 by default) answers `{"schema_version": 1, "pages": [{"number", "width", "height", "png_base64"}]}`. The server doesn't call it in this release, so your extractor doesn't need it; report `"render": false`.
