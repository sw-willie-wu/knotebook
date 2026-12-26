import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/auth/tx/delete-user.ts");
const code = readFileSync(FILE, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

// An account's lists can hold more ids than PostgreSQL's 65,535 bind parameters; the integration size case only reaches that for the library delete.
describe("account deletion binds no list one parameter per id (#73)", () => {
  it("inArray( appears only in the two-row users lock", () => {
    expect([...code.matchAll(/\binArray\(([^)]*)\)/g)].map(m => m[1])).toEqual(["users.id, [input.targetId, input.by]"]);
  });
  it("the library delete and the admin's share delete each take one uuid[] parameter", () => {
    expect(code.match(/= any\(\$\{sql\.param\(/g)).toHaveLength(2);
  });
  it("deleted notes reach deleteNotesInTx only in chunks below the limit", () => {
    expect(code.match(/\bdeleteNotesInTx\(/g)).toEqual(["deleteNotesInTx("]);
    expect(code).toContain("for (const part of chunks(deletedNotes.map(n => n.id))) fileIds.push(...(await deleteNotesInTx(tx, part)));");
    expect(Number(/const CHUNK = (\d+);/.exec(code)?.[1])).toBeLessThanOrEqual(65_535);
  });
});
