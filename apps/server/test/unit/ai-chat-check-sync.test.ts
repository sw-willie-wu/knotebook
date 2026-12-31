/**
 * The ai_messages and ai_chat_notes CHECK numbers are the range maxima of the matching site limits, in schema.ts and in the latest migration that writes each
 * CHECK, so raising a limit's maximum without a migration fails here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PgDialect, getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { CHAT_EDIT_KINDS, CHAT_EDIT_REASONS, CHAT_EDIT_STATES, SITE_LIMITS } from "@knotebook/shared";
import { SOURCES_MAX } from "../../src/ai/chat/loop.js";
import { RECORD_JSON_MAX, RECORD_ROWS_MAX } from "../../src/ai/chat/record.js";
import { aiChatNotes, aiEditSuggestions, aiMessages } from "../../src/db/schema.js";

const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");

function schemaCheckSql(table: PgTable, name: string): string {
  const check = getTableConfig(table).checks.find(c => c.name === name);
  expect(check, `${name} is declared`).toBeDefined();
  return new PgDialect().sqlToQuery(check!.value).sql;
}

/** The CHECK body of the last migration in journal order that adds the constraint. */
function migrationCheckSql(name: string): string {
  const journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta/_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] };
  const marker = `ADD CONSTRAINT "${name}" CHECK (`;
  const inline = `CONSTRAINT "${name}" CHECK (`;
  for (const entry of [...journal.entries].sort((a, b) => b.idx - a.idx)) {
    const text = readFileSync(path.join(drizzleDir, `${entry.tag}.sql`), "utf8");
    const at = text.includes(marker) ? text.indexOf(marker) + marker.length : text.includes(inline) ? text.indexOf(inline) + inline.length : -1;
    if (at < 0) continue;
    let depth = 1;
    let i = at;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    return text.slice(at, i - 1);
  }
  throw new Error(`no migration adds ${name}`);
}

describe("ai_messages and ai_chat_notes CHECKs match the site-limit range maxima", () => {
  it.each([
    [aiMessages, "ai_messages_text_chk", `between 1 and ${SITE_LIMITS.aiChatQuestionChars.max}`],
    [aiMessages, "ai_messages_text_chk", `<= ${SITE_LIMITS.aiChatStepTextChars.max}`],
    [aiMessages, "ai_messages_sources_chk", `<= ${SOURCES_MAX}`],
    [aiMessages, "ai_messages_read_record_chk", `<= ${RECORD_ROWS_MAX}`],
    [aiMessages, "ai_messages_read_record_chk", `<= ${RECORD_JSON_MAX}`],
    [aiChatNotes, "ai_chat_notes_markdown_chk", `<= ${SITE_LIMITS.aiChatStepTextChars.max}`],
    [aiChatNotes, "ai_chat_notes_sources_chk", `<= ${SOURCES_MAX}`],
  ])("$1 contains $2 in schema.ts and in the migration", (table, name, fragment) => {
    const bounded = new RegExp(`${fragment}(?!\\d)`);
    expect(schemaCheckSql(table, name)).toMatch(bounded);
    expect(migrationCheckSql(name)).toMatch(bounded);
  });
});

describe("ai_edit_suggestions CHECKs list the shared words", () => {
  it.each([
    ["ai_edit_suggestions_kind_chk", CHAT_EDIT_KINDS],
    // "Undone" is read from the edit record, never stored on the suggestion.
    ["ai_edit_suggestions_state_chk", CHAT_EDIT_STATES.filter(s => s !== "reverted")],
    ["ai_edit_suggestions_reason_chk", CHAT_EDIT_REASONS],
  ] as const)("%s", (name, words) => {
    const list = `in (${words.map(w => `'${w}'`).join(",")})`;
    expect(schemaCheckSql(aiEditSuggestions, name)).toContain(list);
    expect(migrationCheckSql(name)).toContain(list);
  });
});
