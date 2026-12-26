import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { uploadServedName, type NoteDto, type NoteSearchHitDto, type NoteSearchResultDto } from "@knotebook/shared";
import { buildTestApp, freshLimiters, testConfig } from "./helpers.js";
import type { Db } from "../src/db/index.js";
import { attachmentExtractions, attachmentSegments, noteReferences, noteSearchSections, spaceItems, uploads } from "../src/db/schema.js";
import { ATTACHMENT_SOURCE } from "../src/notes/search-source.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedShare, seedUser } from "./group-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { seedFolder } from "./folder-helpers.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import type { Blk } from "./search-doc.js";
import { referenceItem, seedLibraryFileWithText } from "./reference-text-helpers.js";

type Auth = { cookies: Record<string, string> } | { headers: Record<string, string> };
const asUser = async (userId: string): Promise<Auth> => ({ cookies: await cookieOf(userId) });

function get(app: FastifyInstance, auth: Auth | null, qs: string) {
  return app.inject({ method: "GET", url: `/api/search${qs}`, ...(auth ?? {}) });
}
async function ok(app: FastifyInstance, auth: Auth, qs: string): Promise<NoteSearchResultDto> {
  const res = await get(app, auth, qs);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as NoteSearchResultDto;
}
const idsOf = (r: NoteSearchResultDto) => r.hits.map(h => h.note.id);
const enc = encodeURIComponent;
const body = (text: string): Blk[] => [{ id: "p", text }];
function tamper(cursor: string, edit: (parts: string[]) => string[]): string {
  const parts = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  return Buffer.from(edit(parts).join("|"), "utf8").toString("base64url");
}

describe("unauthenticated", () => {
  it("no session and no token -> 401", async () => {
    const { app } = await buildTestApp();
    expect((await get(app, null, "?q=abc")).statusCode).toBe(401);
  });
});

describe("validation -> 400 invalid_body (does not charge the bucket)", () => {
  it("missing q, empty, whitespace, 201 code units, 101 emoji, NUL, limit 0/51/abc/1.5, match=title, duplicate q, unknown parameter", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const bad = [
      "", "?q=", "?q=%20%20", `?q=${"a".repeat(201)}`, `?q=${enc("😀".repeat(101))}`, "?q=a%00b",
      "?q=ab&limit=0", "?q=ab&limit=51", "?q=ab&limit=abc", "?q=ab&limit=1.5", "?q=ab&match=title", "?q=a&q=b", "?q=ab&foo=1",
    ];
    for (const qs of bad) {
      const res = await get(app, auth, qs);
      expect(res.statusCode, qs).toBe(400);
      expect(res.json().error.code, qs).toBe("invalid_body");
    }
    expect((await get(app, auth, `?q=${"a".repeat(200)}`)).statusCode).toBe(200);
    expect((await get(app, auth, `?q=${enc("😀".repeat(100))}`)).statusCode).toBe(200);
  });

  it("70 requests of 400, then one valid request is still 200 (validation failures do not charge; the search bucket is 60 per minute)", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    for (let i = 0; i < 70; i += 1) expect((await get(app, auth, "?q=%20")).statusCode).toBe(400);
    expect((await get(app, auth, "?q=ab")).statusCode).toBe(200);
  });
});

describe("trim", () => {
  it("q=%20report%20 and q=report give the same result; cursors interoperate (the fingerprint uses the trimmed text)", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    for (let i = 0; i < 3; i += 1) await seedIndexedNote(db, { ownerId: u.id }, `plain ${i}`, body("a report inside"));
    const a = await ok(app, auth, "?q=%20report%20");
    const b = await ok(app, auth, "?q=report");
    expect(a).toEqual(b);
    expect(idsOf(a).length).toBe(3);
    const first = await ok(app, auth, "?q=report&limit=1");
    const next = await ok(app, auth, `?q=%20report%20&limit=1&cursor=${first.nextCursor}`);
    expect(idsOf(next)).toEqual([idsOf(a)[1]]);
  });
});

describe("shape", () => {
  it("three matchedOn values; title's matches is []; body's sectionId = heading id and snippet contains the query; note is the same as GET /api/notes except sizeBytes, tags and hasKnowledge", async () => {
    const { app, db } = await buildTestApp();
    const [u, other] = await Promise.all([seedUser(db), seedUser(db)]);
    const auth = await asUser(u.id);
    const t = await seedIndexedNote(db, { ownerId: u.id }, "kappa title", body("nothing"));
    const bo = await seedIndexedNote(db, { ownerId: u.id }, "kappa both", [{ id: "hb", type: "heading", level: 1, text: "Sec" }, { id: "p", text: "kappa here" }]);
    const shared = await seedIndexedNote(db, { ownerId: other.id }, "plain shared", [{ id: "hs", type: "heading", level: 2, text: "Shared sec" }, { id: "p", text: "the kappa word" }]);
    await seedShare(db, shared.id, u.id, "editor");
    const g = await seedGroup(db, "G", [{ userId: other.id, role: "admin" }, { userId: u.id, role: "member" }]);
    const gn = await seedIndexedNote(db, { groupId: g.id }, "plain group", body("group kappa"));
    const r = await ok(app, auth, "?q=kappa");
    const byId = new Map(r.hits.map(h => [h.note.id, h]));
    expect(byId.get(t.id)!.matchedOn).toBe("title");
    expect(byId.get(t.id)!.matches).toEqual([]);
    expect(byId.get(bo.id)!.matchedOn).toBe("both");
    expect(byId.get(shared.id)!.matchedOn).toBe("body");
    const m = byId.get(shared.id)!.matches[0]!;
    expect(m.sectionId).toBe("hs");
    expect(m.heading).toBe("Shared sec");
    expect(m.snippet).toContain("kappa");
    expect(Object.keys(m).sort()).toEqual(["heading", "sectionId", "snippet"]);
    const list = (await app.inject({ method: "GET", url: "/api/notes", ...auth })).json() as NoteDto[];
    for (const id of [t.id, bo.id, shared.id, gn.id]) {
      const hit = byId.get(id)!;
      const { sizeBytes, tags, hasKnowledge, ...rest } = list.find(n => n.id === id)!;
      expect(sizeBytes, "清單有 sizeBytes").toBeTypeOf("number");
      expect(tags, "list rows carry tags").toEqual([]);
      expect(hasKnowledge, "list rows carry hasKnowledge").toBe(false);
      expect(hit.note, id).toEqual(rest);
      expect("sizeBytes" in hit.note).toBe(false);
      expect("tags" in hit.note).toBe(false);
      expect("hasKnowledge" in hit.note).toBe(false);
    }
    expect(byId.get(shared.id)!.note.role).toBe("editor");
    expect(Object.keys(r).sort()).toEqual(["hits", "nextCursor"]);
  });
});

describe("truncation and snippet length", () => {
  it("300-char heading -> 200 code units; body of 400 double-quote characters, query for one -> snippet length 150-160 code units", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    await seedIndexedNote(db, { ownerId: u.id }, "h", [{ id: "hh", type: "heading", level: 1, text: "H".repeat(300) }, { id: "p", text: "omega" }]);
    await seedIndexedNote(db, { ownerId: u.id }, "q", body('"'.repeat(400)));
    const h = (await ok(app, auth, "?q=omega")).hits[0]!.matches[0]!;
    expect(h.heading.length).toBe(200);
    const s = (await ok(app, auth, `?q=${enc('"')}`)).hits[0]!.matches[0]!;
    expect(s.snippet.length).toBeGreaterThanOrEqual(150);
    expect(s.snippet.length).toBeLessThanOrEqual(160);
  });

  it("query with emoji: the matched segment counts code points (qlen), and whitespace after the hit still collapses to one", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    // Three spaces right after the hit: qlen counts code points = 2, the matched segment is the emoji plus x and the following
    // whitespace collapses to one; with code units (3) the matched segment would swallow the first space (matched segments do
    // not collapse whitespace), leaving two spaces.
    await seedIndexedNote(db, { ownerId: u.id }, "e", body(`${"a".repeat(60)} 😀x   ${"b".repeat(200)}`));
    const s = (await ok(app, auth, `?q=${enc("😀x")}`)).hits[0]!.matches[0]!;
    expect(s.snippet).toContain("😀x b");
    expect(s.snippet).not.toContain("😀x  ");
    expect(s.snippet.length).toBeLessThanOrEqual(160);
  });
});

describe("visibility", () => {
  it("a stranger's private note 0; after sharing 1; group member sees it, non-member 0; trashed 0", async () => {
    const { app, db } = await buildTestApp();
    const [a, b, c] = await Promise.all([seedUser(db), seedUser(db), seedUser(db)]);
    const n = await seedIndexedNote(db, { ownerId: a.id }, "plain", body("visprobe"));
    expect(idsOf(await ok(app, await asUser(b.id), "?q=visprobe"))).toEqual([]);
    await seedShare(db, n.id, b.id, "viewer");
    expect(idsOf(await ok(app, await asUser(b.id), "?q=visprobe"))).toEqual([n.id]);
    const g = await seedGroup(db, "G", [{ userId: a.id, role: "admin" }, { userId: b.id, role: "member" }]);
    const gn = await seedIndexedNote(db, { groupId: g.id }, "g", body("grpprobe"));
    expect(idsOf(await ok(app, await asUser(b.id), "?q=grpprobe"))).toEqual([gn.id]);
    expect(idsOf(await ok(app, await asUser(c.id), "?q=grpprobe"))).toEqual([]);
    const del = await app.inject({ method: "DELETE", url: `/api/notes/${n.id}`, cookies: await cookieOf(a.id) });
    expect(del.statusCode, del.body).toBeLessThan(300);
    expect(idsOf(await ok(app, await asUser(a.id), "?q=visprobe"))).toEqual([]);
    expect(idsOf(await ok(app, await asUser(b.id), "?q=visprobe"))).toEqual([]);
  });
});

describe("folderId (caller's perspective)", () => {
  it("a sharee puts the note in their own folder -> note.folderId is the sharee's, not the owner's", async () => {
    const { app, db } = await buildTestApp();
    const [owner, sharee] = await Promise.all([seedUser(db), seedUser(db)]);
    const n = await seedIndexedNote(db, { ownerId: owner.id }, "plain", body("fldprobe"));
    const of = await seedFolder(db, { personal: owner.id });
    const sf = await seedFolder(db, { shared: sharee.id });
    await db.execute(sql`update notes set folder_id = ${of.id}::uuid where id = ${n.id}::uuid`);
    await seedShare(db, n.id, sharee.id, "viewer");
    await db.execute(sql`insert into note_placements (user_id, note_id, folder_id) values (${sharee.id}::uuid, ${n.id}::uuid, ${sf.id}::uuid)`);
    expect((await ok(app, await asUser(sharee.id), "?q=fldprobe")).hits[0]!.note.folderId).toBe(sf.id);
    expect((await ok(app, await asUser(owner.id), "?q=fldprobe")).hits[0]!.note.folderId).toBe(of.id);
  });
});

describe("rate limit (shared with MCP) and tokens", () => {
  it("search bucket 1 -> second request 429; REST first, then MCP search_notes -> too_many_requests", async () => {
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ search: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) }) });
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    expect((await get(app, auth, "?q=ab")).statusCode).toBe(200);
    const second = await get(app, auth, "?q=ab");
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe("too_many_requests");

    const { app: app2, db: db2 } = await buildTestApp({ limiters: freshLimiters({ search: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) }) });
    const v = await seedUser(db2);
    const { token } = await seedTokenForUser(db2, v.id, "notes:read");
    expect((await get(app2, await asUser(v.id), "?q=ab")).statusCode).toBe(200);
    const res = await mcpPost(app2, rpc("tools/call", { name: "search_notes", arguments: { query: "ab" } }), { token });
    const result = res.json().result as { isError?: true; structuredContent: { code: string } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.code).toBe("too_many_requests");
  });

  it("notes:read token -> 200; the same bucket charges tokens too", async () => {
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ search: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) }) });
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    await seedIndexedNote(db, { ownerId: u.id }, "plain", body("tokprobe"));
    const auth: Auth = { headers: bearer(token) };
    expect(idsOf(await ok(app, auth, "?q=tokprobe")).length).toBe(1);
    expect((await get(app, auth, "?q=tokprobe")).statusCode).toBe(429);
  });
});

describe("match=body", () => {
  it("title-only matches do not appear; they appear without match", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const t = await seedIndexedNote(db, { ownerId: u.id }, "lambda title", body("nothing"));
    const b = await seedIndexedNote(db, { ownerId: u.id }, "plain", body("lambda body"));
    expect(idsOf(await ok(app, auth, "?q=lambda&match=body"))).toEqual([b.id]);
    expect(idsOf(await ok(app, auth, "?q=lambda&match=all"))).toEqual([t.id, b.id]);
    expect(idsOf(await ok(app, auth, "?q=lambda"))).toEqual([t.id, b.id]);
  });
});

describe("pagination", () => {
  it("25 notes: default 20 + nextCursor -> with cursor 5 + null; union equals one fetch with limit=50, no duplicates", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    for (let i = 0; i < 25; i += 1) await seedIndexedNote(db, { ownerId: u.id }, `plain ${i}`, body("pageprobe"));
    const p1 = await ok(app, auth, "?q=pageprobe");
    expect(p1.hits.length).toBe(20);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await ok(app, auth, `?q=pageprobe&cursor=${p1.nextCursor}`);
    expect(p2.hits.length).toBe(5);
    expect(p2.nextCursor).toBeNull();
    const all = await ok(app, auth, "?q=pageprobe&limit=50");
    expect([...idsOf(p1), ...idsOf(p2)]).toEqual(idsOf(all));
    expect(new Set([...idsOf(p1), ...idsOf(p2)]).size).toBe(25);
  });

  it("exactly 40 notes, limit=20 -> second page has 20 and nextCursor: null", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    for (let i = 0; i < 40; i += 1) await seedIndexedNote(db, { ownerId: u.id }, `plain ${i}`, body("fortyprobe"));
    const p1 = await ok(app, auth, "?q=fortyprobe&limit=20");
    const p2 = await ok(app, auth, `?q=fortyprobe&limit=20&cursor=${p1.nextCursor}`);
    expect(p2.hits.length).toBe(20);
    expect(p2.nextCursor).toBeNull();
  });
});

describe("cursor tampering and no leaks", () => {
  it("every tampered cursor is 400 (not 500) and does not charge the bucket; an old cursor with a different q / match is also 400", async () => {
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ search: new FixedWindowLimiter({ limit: 2, windowMs: 60_000 }) }) });
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    for (let i = 0; i < 2; i += 1) await seedIndexedNote(db, { ownerId: u.id }, `plain ${i}`, body("tamperprobe"));
    const first = await ok(app, auth, "?q=tamperprobe&limit=1"); // charges 1
    const c = first.nextCursor!;
    expect(c).not.toBeNull();
    const bad = [
      "!!!notbase64",
      tamper(c, p => ["t", ...p.slice(1)]),
      tamper(c, p => p.slice(0, 4)),
      tamper(c, p => [p[0]!, p[1]!, "4", p[3]!, p[4]!]),
      tamper(c, p => [p[0]!, p[1]!, "-1", p[3]!, p[4]!]),
      tamper(c, p => [p[0]!, p[1]!, "1.0", p[3]!, p[4]!]),
      tamper(c, p => [p[0]!, p[1]!, p[2]!, "2026-13-01T00:00:00.000000Z", p[4]!]),
      tamper(c, p => [p[0]!, p[1]!, p[2]!, p[3]!.replace(/\d{6}Z$/, "00000Z"), p[4]!]),
      tamper(c, p => [p[0]!, p[1]!, p[2]!, p[3]!, "not-a-uuid"]),
    ];
    for (const cur of bad) {
      const res = await get(app, auth, `?q=tamperprobe&limit=1&cursor=${enc(cur)}`);
      expect(res.statusCode, cur).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    for (const qs of [`?q=tamperprob&limit=1&cursor=${c}`, `?q=tamperprobe&limit=1&match=body&cursor=${c}`]) {
      const res = await get(app, auth, qs);
      expect(res.statusCode, qs).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
    expect((await get(app, auth, `?q=tamperprobe&limit=1&cursor=${c}`)).statusCode).toBe(200); // charges 2 (the 11 before did not charge)
    expect((await get(app, auth, "?q=tamperprobe")).statusCode).toBe(429);
  });

  it("A's cursor given to B (same q, same match) -> 200, containing only what B can see", async () => {
    const { app, db } = await buildTestApp();
    const [a, b] = await Promise.all([seedUser(db), seedUser(db)]);
    await seedIndexedNote(db, { ownerId: a.id }, "a1", body("leakcur"));
    await seedIndexedNote(db, { ownerId: a.id }, "a2", body("leakcur"));
    const bn = await seedIndexedNote(db, { ownerId: b.id }, "b1", body("leakcur"));
    await db.execute(sql`update notes set updated_at = '2000-01-01T00:00:00Z' where id = ${bn.id}::uuid`);
    const first = await ok(app, await asUser(a.id), "?q=leakcur&limit=1");
    const r = await ok(app, await asUser(b.id), `?q=leakcur&limit=1&cursor=${first.nextCursor}`);
    expect(idsOf(r)).toEqual([bn.id]);
    const hit: NoteSearchHitDto = r.hits[0]!;
    expect(hit.note.ownerId).toBe(b.id);
  });
});

describe("#399 several keywords", () => {
  it("keywords=all (default) / any, matchedTerms on hits and matches, quoted phrase, keywords=other / terms=any -> 400, 9 keywords -> 400", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const both = await seedIndexedNote(db, { ownerId: u.id }, "rest multi", body("zulu and yankee"));
    const one = await seedIndexedNote(db, { ownerId: u.id }, "rest single", body("only yankee"));
    const all = await ok(app, auth, `?q=${enc("zulu yankee")}`);
    expect(idsOf(all)).toEqual([both.id]);
    expect(all.hits[0]).toMatchObject({ matchedOn: "body", matchedTerms: ["zulu", "yankee"] });
    expect(all.hits[0]!.matches[0]!.matchedTerms).toEqual(["zulu", "yankee"]);
    const any = await ok(app, auth, `?q=${enc("zulu yankee")}&keywords=any`);
    expect(idsOf(any)).toEqual([both.id, one.id]);
    expect(any.hits[1]!.matchedTerms).toEqual(["yankee"]);
    expect(idsOf(await ok(app, auth, `?q=${enc('"and yankee"')}`))).toEqual([both.id]);
    const single = await ok(app, auth, "?q=yankee");
    expect(single.hits[0]).not.toHaveProperty("matchedTerms");
    for (const qs of ["?q=ab&keywords=some", "?q=ab&terms=any", `?q=${enc("a b c d e f g h i")}`]) {
      const res = await get(app, auth, qs);
      expect(res.statusCode, qs).toBe(400);
      expect(res.json().error.code, qs).toBe("invalid_body");
    }
  });

  it("cursor: pages an any-mode query; bound to the mode; a rank the query can't produce is 400", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    for (let i = 0; i < 3; i += 1) await seedIndexedNote(db, { ownerId: u.id }, `xray ${i}`, body(i === 0 ? "whiskey xray" : "whiskey"));
    const q = enc("xray whiskey");
    const first = await ok(app, auth, `?q=${q}&keywords=any&limit=2`);
    expect(first.hits).toHaveLength(2);
    const second = await ok(app, auth, `?q=${q}&keywords=any&limit=2&cursor=${first.nextCursor}`);
    expect(new Set([...idsOf(first), ...idsOf(second)]).size).toBe(3);
    expect((await get(app, auth, `?q=${q}&limit=2&cursor=${first.nextCursor}`)).statusCode).toBe(400); // keywords=all fingerprint differs
    // Two keywords in any mode go up to rank 9; 10 is impossible.
    const c = first.nextCursor!;
    for (const [rank, status] of [["9", 200], ["10", 400]] as const) {
      const res = await get(app, auth, `?q=${q}&keywords=any&limit=2&cursor=${enc(tamper(c, p => [p[0]!, p[1]!, rank, p[3]!, p[4]!]))}`);
      expect(res.statusCode, rank).toBe(status);
    }
    // Pre-#399 cursor for a query with spaces (no multi-term marker in its fingerprint) -> 400 instead of wrong position.
    const pre399Fp = (text: string) => createHash("sha256").update(`all\0${text}`, "utf8").digest("hex").slice(0, 16);
    const oldMultiCursor = tamper(c, p => [p[0]!, pre399Fp("xray whiskey"), "3", p[3]!, p[4]!]);
    const stale = await get(app, auth, `?q=${q}&limit=2&cursor=${enc(oldMultiCursor)}`);
    expect(stale.statusCode).toBe(400);
    expect(stale.json().error.code).toBe("invalid_body");
    // Single-keyword pre-#399 cursor still verifies.
    const singleFirst = await ok(app, auth, "?q=xray&limit=1");
    const oldSingleCursor = tamper(singleFirst.nextCursor!, p => [p[0]!, pre399Fp("xray"), p[2]!, p[3]!, p[4]!]);
    expect((await get(app, auth, `?q=xray&limit=1&cursor=${enc(oldSingleCursor)}`)).statusCode).toBe(200);
  });
});

describe("attachment and reference matches (#664)", () => {
  const configured = { ...testConfig, extractor: { url: new URL("http://127.0.0.1:9"), secret: "s".repeat(40) } };

  async function seedAttachment(db: Db, noteId: string, seg: { text: string; label?: string; source?: "text_layer" | "ocr" | "vlm"; kind?: "page" | "slide"; number?: number }, fileName: string | null = "report.pdf"): Promise<string> {
    const [u] = await db.insert(uploads).values({ noteId, mime: "application/pdf", size: 1000, fileName }).returning({ id: uploads.id });
    const uploadId = u!.id;
    const kind = seg.kind ?? "page";
    const number = seg.number ?? 2;
    await db.insert(attachmentExtractions).values({ uploadId, status: "done", extractorVersion: 1, flavor: "standard", toolRelease: "0.22.0", extractedAt: new Date() });
    await db.insert(attachmentSegments).values({ uploadId, ord: 0, kind, number, label: seg.label ?? "", format: "text", source: seg.source ?? "text_layer", text: seg.text });
    await db.insert(noteSearchSections).values({ noteId, sourceKind: ATTACHMENT_SOURCE, sourceId: uploadId, sectionId: `${kind === "page" ? "p" : "s"}${number}`, ord: 0, heading: seg.label ?? "", body: seg.text });
    return uploadId;
  }

  async function seedReference(db: Db, noteId: string, space: { ownerId: string } | { groupId: string }, fileName: string): Promise<string> {
    const [i] = await db.insert(spaceItems).values({ ...space, kind: "file", fileName, mime: "application/pdf", size: 10 }).returning({ id: spaceItems.id });
    await db.insert(noteReferences).values({ noteId, targetItemId: i!.id });
    return i!.id;
  }

  it("configured: an attachment hit carries attachment with the served file name and machineRecognized for ocr", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", body("nothing here"));
    const scan = await seedAttachment(db, n.id, { text: "scanned quokkaword text", source: "ocr", label: "Cover", number: 3 });
    const r = await ok(app, auth, "?q=quokkaword");
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]!.matchedOn).toBe("body");
    const m = r.hits[0]!.matches[0]!;
    expect(m).toMatchObject({ sectionId: "p3", heading: "Cover" });
    expect(m.snippet).toContain("quokkaword");
    expect(m.attachment).toEqual({ uploadId: scan, name: "report.pdf", kind: "page", number: 3, label: "Cover", machineRecognized: true });
    expect(m.reference).toBeUndefined();

    const layer = await seedAttachment(db, n.id, { text: "typed zebraword text", source: "text_layer", number: 1 });
    const t = (await ok(app, auth, "?q=zebraword")).hits[0]!.matches[0]!;
    expect(t.attachment).toEqual({ uploadId: layer, name: "report.pdf", kind: "page", number: 1 });
    expect(t.attachment).not.toHaveProperty("label");
    expect(t.attachment).not.toHaveProperty("machineRecognized");

    await seedAttachment(db, n.id, { text: "described gnuword text", source: "vlm", number: 5 });
    const v = (await ok(app, auth, "?q=gnuword")).hits[0]!.matches[0]!;
    expect(v.attachment).not.toHaveProperty("machineRecognized");

    const unnamed = await seedAttachment(db, n.id, { text: "anonymous yakword text", number: 6 }, null);
    const a = (await ok(app, auth, "?q=yakword")).hits[0]!.matches[0]!;
    expect(a.attachment!.name).toBe(`${unnamed}.pdf`);
  });

  it("not configured: the same data returns no attachment field and the attachment-only word is not a hit", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "kappa plain", body("kappa body"));
    await seedAttachment(db, n.id, { text: "kappa and quokkaword" });
    expect((await ok(app, auth, "?q=quokkaword")).hits).toEqual([]);
    const r = await ok(app, auth, "?q=kappa");
    expect(r.hits).toHaveLength(1);
    for (const m of r.hits[0]!.matches) expect(m).not.toHaveProperty("attachment");
  });

  it("a reference hit has sectionId _refs, empty heading and reference", async () => {
    for (const config of [testConfig, configured]) {
      const { app, db } = await buildTestApp({ config });
      const u = await seedUser(db);
      const auth = await asUser(u.id);
      const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", body("nothing here"));
      const item = await seedReference(db, n.id, { ownerId: u.id }, "Quarterly Refword.pdf");
      const r = await ok(app, auth, "?q=refword");
      expect(r.hits[0]!.matchedOn).toBe("body");
      const m = r.hits[0]!.matches[0]!;
      expect(m).toMatchObject({ sectionId: "_refs", heading: "", reference: { itemId: item, name: "Quarterly Refword.pdf" } });
      expect(m.snippet).toContain("Refword");
      expect(m).not.toHaveProperty("attachment");
    }
  });

  it("#712 a match in a referenced file's text carries the part and the served name; a nameless file gets one too", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", body("nothing here"));
    const a = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 2, text: "scanned kestrelword", source: "ocr" }], { fileName: "minutes.pdf" });
    const b = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "typed kestrelword" }], { fileName: null });
    await referenceItem(db, n.id, a);
    await referenceItem(db, n.id, b);
    const r = await ok(app, auth, "?q=kestrelword&match=body");
    expect(idsOf(r)).toEqual([n.id]);
    expect(r.hits[0]!.matchedOn).toBe("body");
    const want = [
      { itemId: a, match: { sectionId: "p2", heading: "", snippet: expect.stringContaining("kestrelword"), reference: { itemId: a, name: "minutes.pdf", kind: "page", number: 2, machineRecognized: true } } },
      { itemId: b, match: { sectionId: "p1", heading: "", snippet: expect.stringContaining("kestrelword"), reference: { itemId: b, name: uploadServedName(null, "application/pdf", b), kind: "page", number: 1 } } },
    ].sort((x, y) => (x.itemId < y.itemId ? -1 : 1));
    expect(r.hits[0]!.matches).toEqual(want.map(w => w.match));

    const plain = await buildTestApp();
    const pu = await seedUser(plain.db);
    const pn = await seedIndexedNote(plain.db, { ownerId: pu.id }, "plain", body("nothing here"));
    await referenceItem(plain.db, pn.id, await seedLibraryFileWithText(plain.db, { ownerId: pu.id }, [{ number: 1, text: "typed kestrelword" }]));
    expect((await ok(plain.app, await asUser(pu.id), "?q=kestrelword&match=body")).hits).toEqual([]);
  });

  it("#712 a note section and a referenced file part with the same section id stay two matches, only the file's carries reference", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p1", type: "heading", text: "Intro" }, { id: "x", text: "collideword in the note" }]);
    const item = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, label: "Chapter 1", text: "collideword in the file" }], { fileName: "c.pdf" });
    await referenceItem(db, n.id, item);
    const r = await ok(app, auth, "?q=collideword");
    expect(r.hits[0]!.matches).toEqual([
      { sectionId: "p1", heading: "Intro", snippet: expect.stringContaining("in the note") },
      { sectionId: "p1", heading: "Chapter 1", snippet: expect.stringContaining("in the file"), reference: { itemId: item, name: "c.pdf", kind: "page", number: 1, label: "Chapter 1" } },
    ]);
  });

  it("attachment label is cut at 200 code units", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", body("nothing here"));
    await seedAttachment(db, n.id, { text: "longlabelword", label: "x".repeat(300) });
    const m = (await ok(app, auth, "?q=longlabelword")).hits[0]!.matches[0]!;
    expect(m.attachment!.label).toBe("x".repeat(200));
    expect(m.heading).toBe("x".repeat(200));
  });

  it("attachment file name is returned whole, however long", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const auth = await asUser(u.id);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", body("nothing here"));
    const fileName = `${"n".repeat(150)}.pdf`;
    await seedAttachment(db, n.id, { text: "longnameword" }, fileName);
    const m = (await ok(app, auth, "?q=longnameword")).hits[0]!.matches[0]!;
    expect(m.attachment!.name).toBe(fileName);
  });

  it("a cross-space reference never appears in matches of a note that matches otherwise", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const [u, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const auth = await asUser(u.id);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", body("a crossword here"));
    await seedReference(db, n.id, { ownerId: bob.id }, "crossword-secret.pdf");
    await seedReference(db, n.id, { ownerId: u.id }, "crossword-own.pdf");
    const r = await ok(app, auth, "?q=crossword");
    const names = r.hits[0]!.matches.map(m => m.reference?.name);
    expect(names).toContain("crossword-own.pdf");
    expect(names).not.toContain("crossword-secret.pdf");
  });
});
