# Attachment text extraction

The optional extractor that reads the text of attachments and library files: what it reads, when it reads a file again, and how it is isolated. How to set it up is in [Attachment text extraction](../self-hosting.md#attachment-text-extraction-optional). Part of [Known limitations](../known-limitations.md).

## What is extracted

- **Search and `read_note_attachment` use the extracted text only while `EXTRACTOR_URL` is set.** The text is stored whether or not it is, and the Plugins page counts the files; with `EXTRACTOR_URL` removed, attachments and referenced library files aren't searched by their text and `read_note_attachment` isn't offered, but the text stays and is used again once the setting is back, without extracting the files again. What search covers, and where it stops, is in [Search](./search.md).
- **Attachments of notes in the trash aren't extracted.** Attachments in notes and files in space libraries are, including library files no note references; an attachment of a note in the trash is picked up again if the note is restored. The text of a library file is searched only through the notes in its own space that reference it (see [Search](./search.md)).
- **Only some file types are read.** PDF, Word (`.docx`), PowerPoint (`.pptx`), Excel (`.xlsx`) and text files. Images, audio and video, the older `.doc`, `.xls` and `.ppt` formats and OpenDocument files aren't, and a password-protected PDF fails as `encrypted`. An Excel file that has only chart sheets can fail as `unreadable`.
- **Text files are read only when they are UTF-8.** A text file in Big5 or another encoding, or in UTF-16, isn't extracted at all.
- **A scanned page with a little text in its text layer isn't recognised.** OCR reads only PDF pages with no text at all, so a scanned page whose text layer holds just a page number or a stamp keeps only that.
- **A PDF that lists pages that can't be loaded gets empty pages.** Each such page is stored as a page without text; with OCR on, it is also a page OCR couldn't read, so the file is **Partly extracted**.
- **In a Word file whose own style map makes a style preformatted text, backslashes before punctuation in that text are dropped.** The rest of the file's text keeps them.
- **Search indexes at most 10,000 parts and about four million characters of a note's attachment text.** All the attachments of one note count together, however much the extractor returned; see [Search](./search.md). `read_note_attachment` still reads all of it.
- **Extracted text doesn't count toward storage quotas.** It is kept in the database. The bundled extractor returns at most the **Most extracted text per file** limit for each file, but `app` doesn't check the total, so another extractor can store more.

## When a file is read, and read again

- **One file is extracted at a time.** While a long scan is recognised, or a file built to be slow is read, every other file waits, for up to the time limit (600 seconds by default). Anyone who can reach the extractor with its secret can keep it busy the same way.
- **Changing a limit, turning OCR on or switching to the OCR image doesn't extract files again.** Files done before keep what they got. **Recognise scanned pages again** reads again only files that still have pages without text; a file cut short by an older page, text or time limit stays as it is, unless it has such pages.
- **A file that failed isn't tried again** until the extractor reports a different `extractor_version`, which makes every file extracted again.
- **The tries a file has used aren't reset when the extractor changes version.** A file with two failed tries before the change fails for good after one more.
- **If the time limit runs out in the middle of a page, the whole file fails.** The extractor starts no new page, slide, sheet or section once 90 % of the time limit has passed, nor, in a PDF, a page when less than one and a half times its slowest page so far is left, and keeps what it has (`partial`). A page slower than that still runs into the limit, and then the text of the earlier pages is lost too (`worker_killed`). A Word or PowerPoint file is converted in one go before it is split, so a file whose conversion alone takes longer fails the same way.
- **A Word file with a very large table can fail.** On a development machine, a 3 MiB file with a 25,000-row, 8-column table (40 MiB of XML inside) failed as `worker_killed` with the default limits, and a 1.8 MiB one (24 MiB of XML) took about 44 seconds.
- **A PDF whose text layer alone fills the text limit isn't recognised with OCR.** Its pages without text before that point still count as waiting for **Recognise scanned pages again**, and pressing it gives the same result.
- **Files that can no longer be read stay in the "Recognise scanned pages again" count**, as do files whose pages OCR can't read; each press tries them again.
- **Each extraction round reads the row of every attachment and library file.** The check for the next file runs every 30 seconds while the extractor is connected and after each file, even when nothing is waiting; with 100,000 attachments and 20,000 library files it took about 37 ms on one development machine, growing roughly in proportion to the number of files.
- **The "Recognise scanned pages again" count is slow on a large site.** It is counted when the Plugins page loads and after a change on it, and it checks every extracted attachment and library file for a page without text, so it is the slowest number on that page; with 100,000 attachments and 20,000 library files of about 10 pages each, it took about 0.9 seconds the first time on a development machine.
- **Pressing Recognise scanned pages again right after lowering the time limit can miss a file that was being extracted.** A file that has been running for longer than the new limit plus a minute is queued, and the result of the run in progress then clears that.
- **After a switch to an extractor that reads fewer types, files of the dropped types can stay in Not yet extracted.**

## Running it

- **When the server stops in the middle of a file, that file waits for the time limit plus a minute.** If the server can't record within 2 seconds that it gave the file up, the file is taken as abandoned only after that time, and is then extracted again.
- **A file cut short on disk while it is extracted waits for the time limit.** It then counts as one failed try, and the extractor shows as not reachable until its next health check. Attachments and library files aren't changed after they are uploaded, so only something else writing to the uploads volume does this.
- **The extractor's health check stays healthy when its worker processes can't start.** Each file then fails with an internal error, and after three tries is marked **Failed** (`sidecar_error`).
- **The internal network doesn't separate the extractor from `app` or the Docker host.** The extractor can reach `app` on that network, and the host's address on it, so any service on the host that listens on all interfaces, including ports other containers publish that way; the host can reach the extractor. A flaw in a file parser could reach those. See [Network](../self-hosting.md#network).
- **Connections to the extractor aren't capped.** It starts a thread for each one, and threads count toward its limit of 256 processes and threads; a client on its network or on the host that opens many connections can leave no room to start a worker.
- **The extractor can use swap.** No swap limit is set, so with Docker's default it may use up to 2 GiB of the host's swap on top of its 2 GiB of memory.
- **On some virtual machines, the extractor logs one onnxruntime warning per file.** A `[W:onnxruntime:…]` line about `GetPciBusId`; it is harmless, and the log is rotated.
