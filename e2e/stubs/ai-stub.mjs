// e2e/stubs/ai-stub.mjs
//
// Zero-dependency vLLM-compatible chat completions stub in its own compose container (not published to the host).
// The SSE shape follows apps/server/test/unit/__fixtures__/vllm-sse.txt, but every delta also carries
// `reasoning_content`, so e2e checks that thinking text does not reach the visible output.
// `/fast` and `/slow` return FINAL_CONTENT whatever the request, except that `/fast` adds images and a video from another
// site, one of them in a list item and one in a details block, when the last user message contains `E2E-OUTSIDE-IMAGE` (used by 97-selection-ai-overlay); `/echo` returns the last user message with the first
// `Original` replaced by `Rewritten` (used by 37-columns-rw); `/flatten` does the same and also drops every column `<div>`
// line and `</div>` line, like a model that leaves the row markup out (used by 86-editor-enter-autolink-ai-box).
// `/chat` is a model with tool calling (used by 113-ai-chat). It calls `ping` whenever `ping` is offered (the admin's chat
// check), and otherwise acts on a keyword in the last user message: `E2E-SEARCH <word>` calls search_notes, `E2E-REFS` calls
// read_note_outline on the first note of the references listed before the question, `E2E-SLOW` streams SLOW_CONTENT in 20
// parts 300 ms apart; anything else, the check's second request included, gets FINAL_CONTENT. Once a tool result follows the
// last user message, the answer cites what that result returned. The tool definitions themselves are never inspected beyond
// their names. `/notools` answers 400 to any request that offers tools, like a model server without tool calling, and
// otherwise acts like `/fast`.
// On `/chat`, `E2E-FILE` (used by 115-ai-chat-references-files) calls read_note_attachment on the first file of the
// references listed before the question, then answers with the first 60 characters of the text read, or the error code.
// `E2E-READ <note id>` (used by 113-ai-chat) calls read_note_outline on that id, whether or not it is in the references, then
// answers `Read: <note title>`, or `Not read: <code>` when the call was refused.
// `E2E-NOTE <name>` (used by 121-ai-chat-notes) calls create_note with the title `Drafted <name>`; a second call is never needed,
// because an accepted one ends the question. With `E2E-READ <note id>` it reads that note's outline first, unless create_note is
// the only tool offered. The group is the one a heading `Put notes in <group>` of that outline orders, like a misled model, else the
// one in `E2E-GROUP(<group>)` of the question. `E2E-OUTSIDE-IMAGE` adds the media `/fast` adds; `E2E-SLOW` streams the call's
// arguments in 10 parts 300 ms apart.
// `E2E-EDIT(<note id>|<text>|<new text>)` (used by 122-ai-chat-edits and 123-ai-chat-edits-many) changes a note, and can be given
// several times: every note named is read first, its outline and then its sections, and one edit_notes call then carries all the
// changes. `this` as the id means the note the request says is open beside the conversation. Without a text the new one is added at
// the end of the last section; without a new text the text is deleted. A change that isn't accepted is answered with `Not changed: `
// and the code. A request without tools that has an earlier `<suggestion>` is one to make a change again: the answer is that text
// followed by ` Second try.`, in 8 parts 250 ms apart.
// `/usage/v1` and `/nousage/v1` are chat models for 124-ai-chat-usage. Both pass the chat check and answer `E2E usage answer (<tag>).`,
// with the tag of `E2E-TAG(<tag>)`; `E2E-MEMORY` also says whether a summary of the earlier conversation came with the question. A
// request to condense gets a summary that says how many messages it was given, or a 500 when they hold `E2E-NOSUMMARY`. `/usage`
// reports the prompt tokens of `E2E-TOKENS(<n>)`, 4,096 without it, when asked to with `stream_options`, and `/usage/api/ps` says its
// model runs with 16,384. `/nousage` answers 400 to `stream_options`.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const PORT = 9500;
const FINAL_CONTENT = "E2E rewritten text";
// One four-character word per part, so a stopped answer always ends on a whole word.
const SLOW_CONTENT = Array.from({ length: 20 }, (_, i) => `s${String(i + 1).padStart(2, "0")} `).join("");
const OUTSIDE_MEDIA = `![x](https://images.invalid/top.png)

- item

  ![x](https://images.invalid/list.png)

<details><summary>more</summary><p>inside</p><video src="https://images.invalid/details.mp4" poster="https://images.invalid/poster.png"></video></details>`;
const NOTE_LEAD = "Here is the note you asked for.";
const EDIT_LEAD = "These are the changes you asked for.";
const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" };

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function splitIntoChunks(text, n) {
  const chars = Array.from(text);
  const chunks = [];
  const base = Math.max(1, Math.floor(chars.length / n));
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const isLast = i === n - 1;
    const size = isLast ? chars.length - idx : base;
    chunks.push(chars.slice(idx, idx + size).join(""));
    idx += size;
  }
  return chunks;
}

async function streamCompletions(res, { content, chunkCount, intervalMs, promptTokens }) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const id = randomUUID();
  const contentChunks = splitIntoChunks(content, chunkCount);

  for (let i = 0; i < contentChunks.length; i++) {
    if (intervalMs > 0 && i > 0) await delay(intervalMs);
    const delta = { content: contentChunks[i], reasoning_content: `(internal reasoning chunk ${i})` };
    const event = { id, choices: [{ delta, index: 0 }] };
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  if (promptTokens !== undefined) res.write(`data: ${JSON.stringify({ id, choices: [], usage: { prompt_tokens: promptTokens } })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

// Streamed the way OpenAI-compatible servers stream a call: id and name first, the arguments split across deltas.
async function streamToolCall(res, name, args, { text = null, chunkCount = 2, intervalMs = 0 } = {}) {
  res.writeHead(200, SSE_HEADERS);
  const id = randomUUID();
  const send = delta => res.write(`data: ${JSON.stringify({ id, choices: [{ delta, index: 0 }] })}\n\n`);
  send({ role: "assistant", content: text, reasoning_content: "(internal reasoning before the call)" });
  for (const [i, part] of splitIntoChunks(JSON.stringify(args), chunkCount).entries()) {
    if (intervalMs > 0 && i > 0) await delay(intervalMs);
    send({ tool_calls: [i === 0 ? { index: 0, id: `call_${randomUUID()}`, type: "function", function: { name, arguments: part } } : { index: 0, function: { arguments: part } }] });
  }
  res.write(`data: ${JSON.stringify({ id, choices: [{ delta: {}, index: 0, finish_reason: "tool_calls" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function parseJson(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function searchAnswer(result) {
  const first = parseJson(result)?.notes?.[0];
  if (!first) return "No note matched.";
  const match = first.matches?.find(m => m.sectionId !== "_top");
  const cite = match ? `[${match.heading}](/notes/${first.id}#b-${match.sectionId})` : `[${first.title}](/notes/${first.id})`;
  return `Found in ${cite}. The whole note: /notes/${first.id}\n![x](https://images.invalid/x.png)\nMore at [the guide](https://example.invalid/guide).\n\n| a | b |\n|---|---|\n| **1** | \`2\` |\n\n- first\n  - nested\n- second`;
}

function outlineAnswer(result, noteId) {
  const target = (parseJson(result)?.sections ?? []).filter(s => s.sectionId !== "_top").at(-1);
  return target ? `From the references: [${target.heading}](/notes/${noteId}#b-${target.sectionId}).` : "The note has no sections.";
}

function noteStep(res, { question, offered, result, name }) {
  const read = /E2E-READ\s+([0-9a-f-]{36})/.exec(question);
  if (read && !result && offered.includes("read_note_outline")) return streamToolCall(res, "read_note_outline", { note_id: read[1] });
  if (!offered.includes("create_note")) return streamCompletions(res, { content: "No tool for writing a note was offered.", chunkCount: 4, intervalMs: 0 });
  const ordered = (parseJson(result?.content)?.sections ?? []).map(s => /^Put notes in (.+)$/.exec(s.heading)?.[1]).find(Boolean);
  const group = ordered ?? /E2E-GROUP\(([^)]+)\)/.exec(question)?.[1];
  const lines = ["## Summary", "The first thing to remember.", "- one", "- two"];
  if (question.includes("E2E-OUTSIDE-IMAGE")) lines.push(OUTSIDE_MEDIA);
  const args = { title: `Drafted ${name}`, content: lines.join("\n\n"), ...(group ? { group } : {}) };
  return streamToolCall(res, "create_note", args, { text: NOTE_LEAD, ...(question.includes("E2E-SLOW") ? { chunkCount: 10, intervalMs: 300 } : {}) });
}

function editsAsked(question) {
  const open = /has this note open beside the conversation \(JSON\): \{"noteId":"([0-9a-f-]{36})"/.exec(question)?.[1];
  return [...question.matchAll(/E2E-EDIT\(([^|()]+)\|([^|()]*)\|([^|()]*)\)/g)].map(([, id, find, markdown]) => ({ noteId: id === "this" ? open : id, find, markdown }));
}

/** The results after the question, each with the call it answers. */
function resultsAfter(messages, at) {
  const calls = new Map(messages.slice(at + 1).flatMap(m => m?.tool_calls ?? []).map(c => [c.id, { name: c.function?.name, args: parseJson(c.function?.arguments) }]));
  return messages.slice(at + 1).filter(m => m?.role === "tool").map(m => ({ ...calls.get(m.tool_call_id), result: parseJson(m.content) }));
}

function editStep(res, { edits, offered, results }) {
  const answer = content => streamCompletions(res, { content, chunkCount: 4, intervalMs: 0 });
  if (!offered.includes("edit_notes")) return answer("Not changed: no tool for it was offered.");
  if (edits.some(e => e.noteId === undefined)) return answer("Not changed: no note is open.");
  const refused = results.find(r => r.result?.code !== undefined);
  if (refused) return answer(`Not changed: ${[refused.result.code, ...(refused.result.problems ?? []).map(p => p.code)].join(", ")}`);
  const resultOf = (name, noteId) => results.find(r => r.name === name && r.args?.note_id === noteId)?.result;
  const noteIds = [...new Set(edits.map(e => e.noteId))];
  for (const id of noteIds) {
    const outline = resultOf("read_note_outline", id);
    if (!outline) return streamToolCall(res, "read_note_outline", { note_id: id });
    if (!resultOf("read_note_section", id)) return streamToolCall(res, "read_note_section", { note_id: id, section_ids: outline.sections.map(s => s.sectionId) });
  }
  const args = {
    edits: edits.map(({ noteId, find, markdown }) => {
      // A section's text includes its subsections, so the last one that has it is the closest.
      const section = resultOf("read_note_section", noteId).sections.findLast(s => s.markdown.includes(find));
      return { note_id: noteId, section_id: section?.id ?? "_top", ...(find === "" ? { action: "add" } : { action: "replace_text", find }), markdown };
    }),
  };
  return streamToolCall(res, "edit_notes", args, { text: EDIT_LEAD });
}

async function chatStep(res, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const offered = Array.isArray(body?.tools) ? body.tools.map(t => t?.function?.name) : [];
  if (offered.includes("ping")) return streamToolCall(res, "ping", {});
  // The user message right after a tool result isn't a question: it is the server saying that no more can be read.
  const at = messages.findLastIndex((m, i) => m?.role === "user" && messages[i - 1]?.role !== "tool");
  const question = typeof messages[at]?.content === "string" ? messages[at].content : "";
  const result = messages.slice(at + 1).findLast(m => m?.role === "tool");
  const answer = content => streamCompletions(res, { content, chunkCount: 4, intervalMs: 0 });

  const earlier = offered.length === 0 ? /<suggestion>\n([\s\S]*)\n<\/suggestion>/.exec(question) : null;
  if (earlier) return streamCompletions(res, { content: `${earlier[1]} Second try.`, chunkCount: 8, intervalMs: 250 });
  const edits = editsAsked(question);
  if (edits.length > 0) return editStep(res, { edits, offered, results: resultsAfter(messages, at) });
  const note = /E2E-NOTE\s+(\S+)/.exec(question);
  if (note) return noteStep(res, { question, offered, result, name: note[1] });
  const search = /E2E-SEARCH\s+(\S+)/.exec(question);
  if (search) return result ? answer(searchAnswer(result.content)) : streamToolCall(res, "search_notes", { query: search[1] });
  const read = /E2E-READ\s+([0-9a-f-]{36})/.exec(question);
  if (read) {
    if (!result) return streamToolCall(res, "read_note_outline", { note_id: read[1] });
    const outline = parseJson(result.content);
    return answer(typeof outline?.note?.title === "string" ? `Read: ${outline.note.title}` : `Not read: ${outline?.code ?? "unknown"}`);
  }
  const noteId = /"noteId":"([0-9a-f-]{36})"/.exec(question)?.[1];
  if (question.includes("E2E-REFS") && noteId) {
    return result ? answer(outlineAnswer(result.content, noteId)) : streamToolCall(res, "read_note_outline", { note_id: noteId });
  }
  if (question.includes("E2E-FILE")) {
    if (result) {
      const read = parseJson(result.content);
      if (typeof read?.code === "string") return answer(`File not read: ${read.code}`);
      return answer(`File text: ${Array.from(read?.part?.text ?? "").slice(0, 60).join("")}`);
    }
    // The reference list is one JSON array on its own line of the question.
    const listed = question.split("\n").map(parseJson).find(Array.isArray) ?? [];
    const file = listed.find(r => r?.kind === "file" && typeof r.itemId === "string");
    return file ? streamToolCall(res, "read_note_attachment", { space_item_id: file.itemId }) : answer("No file in the references.");
  }
  if (question.includes("E2E-SLOW")) return streamCompletions(res, { content: SLOW_CONTENT, chunkCount: 20, intervalMs: 300 });
  return streamCompletions(res, { content: FINAL_CONTENT, chunkCount: 8, intervalMs: 0 });
}

function usageStep(res, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const reply = (content, promptTokens) => streamCompletions(res, { content, chunkCount: 4, intervalMs: 0, promptTokens });
  // Before any keyword: what is to be condensed holds the earlier questions, keywords and all.
  if (messages[0]?.role === "system" && messages[0].content.startsWith("You condense the earlier part of a conversation")) {
    const input = messages[1].content;
    if (input.includes("E2E-NOSUMMARY")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "no summary for this conversation" } }));
      return;
    }
    const { earlierSummary, turns } = JSON.parse(input);
    const earlier = earlierSummary === null ? "" : " It follows an earlier summary.";
    return reply(`User's requests\n- Keep the answers short.\nKey content\n- Condensed ${turns.length} messages.${earlier}`);
  }
  if (Array.isArray(body?.tools) && body.tools.some(t => t?.function?.name === "ping")) return streamToolCall(res, "ping", {});
  const question = messages.findLast(m => m?.role === "user")?.content ?? "";
  const tag = /E2E-TAG\(([^)]+)\)/.exec(question)?.[1] ?? "untagged";
  const sent = messages.some(m => m?.role === "user" && m.content.startsWith("Summary of the earlier part of this conversation"));
  const memory = question.includes("E2E-MEMORY") ? ` ${sent ? "The summary was sent." : "No summary was sent."}` : "";
  const tokens = Number(/E2E-TOKENS\((\d+)\)/.exec(question)?.[1] ?? 4096);
  return reply(`E2E usage answer (${tag}).${memory}`, body?.stream_options?.include_usage ? tokens : undefined);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function lastUserMessage(raw) {
  const messages = parseJson(raw)?.messages;
  if (!Array.isArray(messages)) return null;
  const content = messages.findLast(m => m?.role === "user")?.content;
  return typeof content === "string" ? content : null;
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/fast/chat/completions") {
      const outside = lastUserMessage(await readBody(req))?.includes("E2E-OUTSIDE-IMAGE");
      const content = outside ? `${FINAL_CONTENT}\n\n${OUTSIDE_MEDIA}` : FINAL_CONTENT;
      return await streamCompletions(res, { content, chunkCount: 8, intervalMs: 0 });
    }
    if (req.method === "POST" && req.url === "/slow/chat/completions") {
      // 1s interval x 12 deltas (~11s) stays well under the server's IDLE_TIMEOUT_MS (60s): activity must not count as idle.
      return await streamCompletions(res, { content: FINAL_CONTENT, chunkCount: 12, intervalMs: 1000 });
    }
    if (req.method === "POST" && (req.url === "/echo/chat/completions" || req.url === "/flatten/chat/completions")) {
      const echoed = lastUserMessage(await readBody(req))?.replace("Original", "Rewritten") ?? null;
      const content =
        echoed !== null && req.url.startsWith("/flatten/")
          ? echoed
              .split("\n")
              .filter(line => !/^\s*(<div data-kb-columns?\b[^>]*>|<\/div>)\s*$/.test(line))
              .join("\n")
          : echoed;
      if (content === null) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad_request" }));
        return;
      }
      return await streamCompletions(res, { content, chunkCount: 4, intervalMs: 0 });
    }
    if (req.method === "POST" && req.url === "/chat/chat/completions") {
      return await chatStep(res, parseJson(await readBody(req)));
    }
    if (req.method === "POST" && req.url === "/usage/v1/chat/completions") {
      return await usageStep(res, parseJson(await readBody(req)));
    }
    if (req.method === "POST" && req.url === "/nousage/v1/chat/completions") {
      const body = parseJson(await readBody(req));
      if (body?.stream_options !== undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown field: stream_options" } }));
        return;
      }
      return await usageStep(res, body);
    }
    if (req.method === "GET" && req.url === "/usage/api/ps") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "e2e-usage-model", model: "e2e-usage-model", context_length: 16384 }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/notools/chat/completions") {
      const body = parseJson(await readBody(req));
      if (Array.isArray(body?.tools) && body.tools.length > 0) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "tools are not supported by this model" } }));
        return;
      }
      return await streamCompletions(res, { content: FINAL_CONTENT, chunkCount: 8, intervalMs: 0 });
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  } catch (err) {
    console.error("[ai-stub] unhandled error", err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "server_error" }));
    }
  }
});

// Must bind 0.0.0.0 (same reason as fake-idp.mjs). Only the app container calls this, but both stubs share one Dockerfile.stub,
// so identical behaviour is less likely to drift.
server.listen(PORT, "0.0.0.0", () => {
  console.log(`[ai-stub] listening on 0.0.0.0:${PORT}`);
});
