# Document export (Word and PDF)

Known limitations of the optional document export sidecar (`apps/exporter`, #792) that converts single notes into Word (`.docx`) and PDF. Part of [Known limitations](../known-limitations.md).

- **Formulas and Mermaid diagrams print as source text in Word and PDF.** Unlike the standalone offline HTML export (which renders KaTeX MathML and Mermaid SVGs in the browser), the server-side exporter prints `math` blocks as raw LaTeX and `mermaid` blocks as raw diagram source inside a code block (#792).
- **SVG images render in PDF, but fall back to a text placeholder in Word.** `python-docx` does not embed vector SVG images directly, so an SVG image in a note appears as `[Image: <name>]` in `.docx` exports. Raster images (PNG, JPEG, GIF, WebP, BMP, TIFF) are embedded in both Word and PDF (#792).
- **HTML frames (`/frame`) never execute in Word or PDF and appear as placeholders.** For safety, headless PDF rendering runs with scripts disabled and never injects raw `/frame` HTML; both Word and PDF output `[Embedded HTML block]` in place of a frame (#792).
- **Video, audio, and generic file attachments appear by file name only.** Word and PDF exports only bundle and embed drawn images; non-image attachments are listed as `[Attachment: <name>]` and do not count toward the exporter's 64 MiB bundle size limit (#792).
- **External image URLs are never fetched by the exporter.** To keep the sidecar isolated on an internal network with no outbound internet access, only uploads belonging to the note are bundled; external image URLs appear as placeholders (#792).
- **Links to other notes keep their text without working offline.** Internal note links (wikilinks) render as styled text in Word and PDF rather than navigating to another document (#791, #792).
- **Each person can run one archive or document export at a time by default.** Packing a document bundle shares the bulk-transfer export queue's per-person limit (1 by default; a second simultaneous export returns `429`), though the site-wide packing slot is released as soon as the bundle ZIP is written so slow conversions do not block other people's bulk downloads (#792).
