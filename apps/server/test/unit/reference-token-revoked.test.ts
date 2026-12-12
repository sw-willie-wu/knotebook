import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { noteReferenceEvents, noteReferences, spaceItems } from "../../src/db/schema.js";
import { isActorTokenRevoked } from "../../src/references/tx/events.js";

const wrap = (e: object) => new Error("Failed query", { cause: e });
const foreignKeys = (table: PgTable) => getTableConfig(table).foreignKeys.map(fk => fk.getName());

describe("isActorTokenRevoked", () => {
  it("is true only for the event row's token_id foreign key, in both error shapes; a target's foreign key is not a revoked credential", () => {
    const names = [noteReferenceEvents, noteReferences, spaceItems].flatMap(foreignKeys);
    const token = names.filter(n => n.includes("token_id"));
    expect(token).toEqual(["note_reference_events_token_id_api_tokens_id_fk"]);
    expect(names.length).toBeGreaterThan(token.length);
    for (const name of names) {
      const expected = token.includes(name);
      expect(isActorTokenRevoked({ code: "23503", constraint: name }), name).toBe(expected);
      expect(isActorTokenRevoked(wrap({ code: "23503", constraint: name })), `wrapped ${name}`).toBe(expected);
    }
    expect(isActorTokenRevoked({ code: "23505", constraint: token[0] })).toBe(false);
    expect(isActorTokenRevoked({ code: "23503" })).toBe(false);
  });
});
