/**
 * The personal_ai_actions length CHECKs match the shared limits, and the latest migration that writes each one says the same as schema.ts,
 * so changing either side without regenerating the migration fails here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import { INSTRUCTION_MAX_CODE_POINTS, PERSONAL_AI_ACTION_NAME_MAX } from "@knotebook/shared";
import { personalAiActions } from "../../src/db/schema.js";

const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");

function schemaCheckSql(name: string): string {
  const check = getTableConfig(personalAiActions).checks.find(c => c.name === name);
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

function bounds(sql: string, column: string): [number, number] {
  const match = new RegExp(`^char_length\\("personal_ai_actions"\\."${column}"\\) between (\\d+) and (\\d+)$`).exec(sql);
  expect(match, sql).not.toBeNull();
  return [Number(match![1]), Number(match![2])];
}

describe("personal AI actions: CHECKs match the shared limits", () => {
  it("name CHECK bounds equal 1 and PERSONAL_AI_ACTION_NAME_MAX", () => {
    expect(bounds(schemaCheckSql("personal_ai_actions_name_chk"), "name")).toEqual([1, PERSONAL_AI_ACTION_NAME_MAX]);
  });

  it("instruction CHECK bounds equal 1 and INSTRUCTION_MAX_CODE_POINTS", () => {
    expect(bounds(schemaCheckSql("personal_ai_actions_instruction_chk"), "instruction")).toEqual([1, INSTRUCTION_MAX_CODE_POINTS]);
  });

  it("the latest migration writing each CHECK has the same expression as schema.ts", () => {
    for (const name of ["personal_ai_actions_name_chk", "personal_ai_actions_instruction_chk", "personal_ai_actions_position_chk"]) {
      expect(migrationCheckSql(name), name).toBe(schemaCheckSql(name));
    }
  });
});
