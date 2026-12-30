import { inspect } from "node:util";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { canonicalNotePath, SEARCH_FILE_TYPES_MAX, SEARCH_QUERY_MAX, type NoteDto, type SearchGroupKind, type SearchGroupsDto, type SearchGroupsLine, type SearchPlacesDto } from "@knotebook/shared";
import type { BuildAppOptions } from "../src/app.js";
import { createDb } from "../src/db/index.js";
import { createPool } from "../src/db/pool.js";
import { noteShares } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { SearchGate } from "../src/notes/search-gate.js";
import type { SearchGroupsTestHooks } from "../src/routes/search-groups.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedShare, seedUser } from "./group-helpers.js";
import { buildTestApp, freshDb, freshLimiters, testConfig } from "./helpers.js";
import { captureLogs } from "./helpers/admin-auth.js";
import { referenceItem } from "./reference-text-helpers.js";
import { attachment, libraryFile, note } from "./search-groups-helpers.js";

type Headers = Record<string, string>;
const enc = encodeURIComponent;
const NDJSON: Headers = { accept: "application/x-ndjson" };
const withExtractor = { ...testConfig, extractor: { url: new URL("http://127.0.0.1:9"), secret: "x".repeat(32) } };

async function cookieHeader(userId: string): Promise<Headers> {
  return { cookie: Object.entries(await cookieOf(userId)).map(([k, v]) => `${k}=${v}`).join("; ") };
}
const get = (app: FastifyInstance, headers: Headers, path: string) => app.inject({ method: "GET", url: `/api/search/${path}`, headers });
const linesOf = (body: string) => body.trimEnd().split("\n").map(l => JSON.parse(l) as SearchGroupsLine);

/** A note, an attachment with three pages of "mud" and two library files, all of alice's. */
async function scene(o: { config?: typeof testConfig; hooks?: SearchGroupsTestHooks; options?: BuildAppOptions } = {}) {
  const t = await buildTestApp({ config: o.config ?? withExtractor, searchGroupsTestHooks: o.hooks }, o.options);
  const alice = (await seedUser(t.db)).id;
  const n = await note(t.db, { ownerId: alice }, "mud plan", "mud");
  const f = await attachment(t.db, n, alice, { name: "log.pdf", pages: ["mud 1", "mud 2", "mud 3", "mud 4", "mud 5"] });
  const items = [await libraryFile(t.db, { ownerId: alice }, { name: "mud a.pdf" }), await libraryFile(t.db, { ownerId: alice }, { name: "mud b.pdf" })];
  return { ...t, alice, n, f, items, headers: await cookieHeader(alice) };
}

interface Gate {
  wait: Promise<void>;
  open: () => void;
}
function held(): Gate {
  let open!: () => void;
  const wait = new Promise<void>(resolve => (open = resolve));
  return { wait, open };
}
/** Call it once the app exists: these run last to first, and closing the database waits for a search still held. */
const openWhenDone = (gate: Gate) => onTestFinished(() => gate.open());

async function until(what: string, pred: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !pred(); ) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

async function listening(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  onTestFinished(() => app.close());
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP address after listen");
  return `http://127.0.0.1:${address.port}`;
}

describe("GET /api/search/groups", () => {
  it("answers in the order notes, attachments, library files, with what a reader needs to open each", async () => {
    const s = await scene();
    const res = await get(s.app, s.headers, "groups?q=mud");
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as SearchGroupsDto;
    expect(body.fileText).toBe(true);
    expect(body.groups.map(g => [g.kind, g.total])).toEqual([["note", 1], ["attachment", 1], ["library", 2]]);
    const [noteHit] = body.groups[0]!.results;
    expect(noteHit).toMatchObject({ kind: "note", id: s.n, nameMatched: true, note: { id: s.n, title: "mud plan", role: "owner" }, placeCount: 1, nextPlaces: null });
    const [file] = body.groups[1]!.results;
    expect(file).toMatchObject({ kind: "attachment", id: s.f, name: "log.pdf", noteId: s.n, noteTitle: "mud plan", nameMatched: false, placeCount: 5 });
    const { ownerHandle, groupId, slug } = (noteHit as { note: NoteDto }).note;
    expect((file as { notePath: string }).notePath).toBe(canonicalNotePath({ ownerHandle, groupId, slug }));
    expect(file!.places).toHaveLength(3);
  });

  it("sends each kind as a line of its own when asked to, and closes with a line that says it is complete", async () => {
    const s = await scene();
    const res = await get(s.app, { ...s.headers, ...NDJSON }, "groups?q=mud");
    expect(res.headers["content-type"]).toMatch(/^application\/x-ndjson/);
    expect(res.headers["x-accel-buffering"]).toBe("no");
    const lines = linesOf(res.body);
    expect(lines.at(-1)).toEqual({ done: true, fileText: true });
    const groups = lines.slice(0, -1).map(l => (l as { group: SearchGroupsDto["groups"][number] }).group);
    expect(new Set(groups.map(g => g.kind)).size).toBe(3);
    const whole = (await get(s.app, s.headers, "groups?q=mud")).json() as SearchGroupsDto;
    expect([...groups].sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([...whole.groups].sort((a, b) => a.kind.localeCompare(b.kind)));
  });

  it("the first page of all kinds hands out cursors that work for one kind", async () => {
    const s = await scene();
    const first = (await get(s.app, s.headers, "groups?q=mud&limit=1")).json() as SearchGroupsDto;
    const library = first.groups[2]!;
    expect(library.results).toHaveLength(1);
    const next = (await get(s.app, s.headers, `groups?q=mud&limit=1&kinds=library&cursor=${library.nextCursor!}`)).json() as SearchGroupsDto;
    expect(next.groups).toHaveLength(1);
    expect(next.groups[0]).toMatchObject({ kind: "library", total: 2, nextCursor: null });
    expect([library.results[0]!.id, next.groups[0]!.results[0]!.id].sort()).toEqual([...s.items].sort());
    for (const qs of [`q=mud&kinds=attachment`, `q=gravel&kinds=library`, `q=mud`, `q=mud&kinds=library,note`]) {
      const res = await get(s.app, s.headers, `groups?${qs}&cursor=${library.nextCursor!}`);
      expect([res.statusCode, res.json().error.code], qs).toEqual([400, "invalid_body"]);
    }
  });

  it("file types leave notes out, without searching them", async () => {
    const kinds: SearchGroupKind[] = [];
    const s = await scene({ hooks: { beforeStatement: async (_tx, _step, kind) => void kinds.push(kind) } });
    const body = (await get(s.app, s.headers, `groups?q=${enc("filetype:pdf mud")}`)).json() as SearchGroupsDto;
    expect(body.groups[0]).toEqual({ kind: "note", total: 0, results: [], nextCursor: null, notApplicable: true });
    expect(body.groups.slice(1).map(g => g.total)).toEqual([1, 2]);
    expect(kinds).not.toContain("note");
    const only = (await get(s.app, s.headers, `groups?q=${enc("filetype:pdf")}&kinds=note`)).json() as SearchGroupsDto;
    expect(only.groups).toHaveLength(1);
  });

  it("says when the site reads no text out of files", async () => {
    const s = await scene({ config: { ...testConfig, extractor: null } });
    const body = (await get(s.app, s.headers, "groups?q=mud")).json() as SearchGroupsDto;
    expect(body.fileText).toBe(false);
    expect(body.groups.map(g => g.total)).toEqual([1, 0, 2]);
  });

  it("another person gets nothing of it", async () => {
    const s = await scene();
    const bob = (await seedUser(s.db)).id;
    const body = (await get(s.app, await cookieHeader(bob), "groups?q=mud")).json() as SearchGroupsDto;
    expect(body.groups.map(g => [g.total, g.results.length])).toEqual([[0, 0], [0, 0], [0, 0]]);
  });

  it("needs a session or a token that may read notes", async () => {
    const s = await scene();
    for (const path of ["groups?q=mud", `places?q=mud&kind=note&id=${s.n}`]) {
      expect((await get(s.app, {}, path)).statusCode, path).toBe(401);
      const { token } = await seedTokenForUser(s.db, s.alice, "notes:read");
      expect((await get(s.app, bearer(token), path)).statusCode, path).toBe(200);
    }
  });

  it("refuses what it can't search for with the reason, without counting it as a search", async () => {
    const t = await buildTestApp({ config: withExtractor, limiters: freshLimiters({ search: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) }) });
    const headers = await cookieHeader((await seedUser(t.db)).id);
    const refused = async (qs: string) => {
      const res = await get(t.app, headers, `groups?${qs}`);
      expect(res.statusCode, qs).toBe(400);
      return res.json().error as { code: string; reason?: string };
    };
    expect((await refused("q=%20")).reason).toBe("empty");
    expect((await refused(`q=${enc("-draft")}`)).reason).toBe("only_excluded");
    expect((await refused(`q=${enc(Array.from({ length: SEARCH_FILE_TYPES_MAX + 1 }, (_, i) => `filetype:x${i}`).join(" "))}`)).reason).toBe("too_many");
    for (const qs of ["", `q=${"x".repeat(SEARCH_QUERY_MAX + 1)}`, "q=a%00b", "q=a&kinds=", "q=a&kinds=folder", "q=a&limit=0", "q=a&limit=51", "q=a&limit=1.5", "q=a&kinds=note&cursor=nonsense", "q=a&extra=1"]) {
      expect((await refused(qs)).code, qs).toBe("invalid_body");
    }
    expect((await refused("q=a&tags=nope")).code).toBe("invalid_tags");
    expect((await get(t.app, headers, "groups?q=a")).statusCode).toBe(200);
    const limited = await get(t.app, headers, "groups?q=a");
    expect([limited.statusCode, limited.json().error.code]).toEqual([429, "too_many_requests"]);
  });

  it("one kind that fails is marked, in lines and in one piece; when all fail it is an ordinary error", async () => {
    let failing: SearchGroupKind[] = ["library"];
    const s = await scene({ hooks: { beforeStatement: async (tx, _step, kind) => void (failing.includes(kind) && (await tx.execute(sql`select 1/0`))) } });
    const failed = { kind: "library", total: 0, results: [], nextCursor: null, failed: true };
    const streamed = await get(s.app, { ...s.headers, ...NDJSON }, "groups?q=mud");
    const lines = linesOf(streamed.body);
    expect(lines).toHaveLength(4);
    expect(lines).toContainEqual({ group: failed });
    expect(lines.at(-1)).toEqual({ done: true, fileText: true });
    expect(streamed.body).not.toContain("division");
    const whole = (await get(s.app, s.headers, "groups?q=mud")).json() as SearchGroupsDto;
    expect(whole.groups[2]).toEqual(failed);
    expect(whole.groups.slice(0, 2).map(g => g.total)).toEqual([1, 1]);
    failing = ["note", "library", "attachment"];
    for (const q of ["mud", enc("filetype:pdf mud")]) {
      const res = await get(s.app, { ...s.headers, ...NDJSON }, `groups?q=${q}`);
      expect(res.statusCode, q).toBe(500);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
    }
    expect(s.app.searchGate.running).toBe(0);
  });

  it("a search that fails doesn't leave its words in the log", async () => {
    let failing: SearchGroupKind[] = ["library"];
    const logs = captureLogs();
    const s = await scene({ options: logs.options, hooks: { beforeStatement: async (tx, _step, kind) => void (failing.includes(kind) && (await tx.execute(sql`select 1/0, ${"querysecret"}::text`))) } });
    expect((await get(s.app, s.headers, "groups?q=querysecret")).statusCode).toBe(200);
    failing = ["note", "library", "attachment"];
    expect((await get(s.app, s.headers, "groups?q=querysecret")).statusCode).toBe(500);
    // Every request is logged with its address.
    const own = logs.lines.filter(l => l.msg !== "incoming request" && l.msg !== "request completed");
    expect(own.filter(l => l.msg === "search of one kind failed")).toHaveLength(4);
    expect(inspect(own, { depth: 8 })).not.toContain("querysecret");
  });

  it("when no kind gets a turn in time it is an ordinary 429, also when lines were asked for", async () => {
    const s = await scene();
    const full = new SearchGate({ concurrency: 1, perUser: 1, waitMs: 50 });
    await full.acquire("someone else");
    vi.spyOn(s.app.searchGate, "acquire").mockImplementation((userId, o) => full.acquire(userId, o));
    for (const headers of [s.headers, { ...s.headers, ...NDJSON }]) {
      const res = await get(s.app, headers, "groups?q=mud");
      expect([res.statusCode, res.json().error.code]).toEqual([429, "too_many_requests"]);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
    }
  });
});

describe("GET /api/search, which these replace", () => {
  it("says so in every answer, and the new ones don't", async () => {
    const s = await scene();
    for (const [headers, status] of [[s.headers, 200], [{}, 401]] as const) {
      const old = await s.app.inject({ method: "GET", url: "/api/search?q=mud", headers });
      expect(old.statusCode).toBe(status);
      expect(old.headers.deprecation).toMatch(/^@\d+$/);
      expect(Number(String(old.headers.deprecation).slice(1)) * 1000).toBeLessThanOrEqual(Date.now());
      expect(old.headers.link).toBe('</api/search/groups>; rel="successor-version"');
    }
    expect((await get(s.app, s.headers, "groups?q=mud")).headers).not.toHaveProperty("deprecation");
  });

  it("shares its search budget with them, for a token too", async () => {
    const t = await buildTestApp({ limiters: freshLimiters({ search: new FixedWindowLimiter({ limit: 2, windowMs: 60_000 }) }) });
    const alice = (await seedUser(t.db)).id;
    const n = await note(t.db, { ownerId: alice }, "mud", "mud");
    const { token } = await seedTokenForUser(t.db, alice, "notes:read");
    expect((await t.app.inject({ method: "GET", url: "/api/search?q=mud", headers: bearer(token) })).statusCode).toBe(200);
    expect((await get(t.app, bearer(token), "groups?q=mud&kinds=note&limit=50")).statusCode).toBe(200);
    expect((await get(t.app, bearer(token), `places?q=mud&kind=note&id=${n}`)).statusCode).toBe(429);
  });
});

describe("GET /api/search/places", () => {
  it("goes on from the three places of a result", async () => {
    const s = await scene();
    const file = ((await get(s.app, s.headers, "groups?q=mud&kinds=attachment")).json() as SearchGroupsDto).groups[0]!.results[0]!;
    const res = await get(s.app, s.headers, `places?q=mud&kind=attachment&id=${s.f}&cursor=${file.nextPlaces!}`);
    const body = res.json() as SearchPlacesDto;
    expect([...file.places, ...body.places].map(p => p.sectionId)).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(body.nextCursor).toBeNull();
  });

  it("a document the reader can't see answers as one that doesn't exist, and a cursor is good for its own document only", async () => {
    const s = await scene();
    const bob = (await seedUser(s.db)).id;
    const bobs = await cookieHeader(bob);
    const answers = await Promise.all([
      get(s.app, bobs, `places?q=mud&kind=attachment&id=${s.f}`),
      get(s.app, bobs, "places?q=mud&kind=attachment&id=00000000-0000-4000-8000-000000000000"),
      get(s.app, bobs, "places?q=mud&kind=attachment&id=nonsense"),
    ]);
    expect(answers.map(a => a.statusCode)).toEqual([404, 404, 404]);
    expect(new Set(answers.map(a => a.body)).size).toBe(1);
    await seedShare(s.db, s.n, bob, "viewer");
    expect((await get(s.app, bobs, `places?q=mud&kind=attachment&id=${s.f}`)).statusCode).toBe(200);
    const file = ((await get(s.app, s.headers, "groups?q=mud&kinds=attachment")).json() as SearchGroupsDto).groups[0]!.results[0]!;
    for (const qs of [`q=mud&kind=note&id=${s.n}`, `q=mu&kind=attachment&id=${s.f}`]) {
      expect((await get(s.app, s.headers, `places?${qs}&cursor=${file.nextPlaces!}`)).statusCode, qs).toBe(400);
    }
  });

  it("a cursor stops working with the right to see what it goes on from", async () => {
    const s = await scene();
    const bob = (await seedUser(s.db)).id;
    const bobs = await cookieHeader(bob);
    const pages = ["mud 1", "mud 2", "mud 3", "mud 4"];
    const cited = [await libraryFile(s.db, { ownerId: s.alice }, { name: "mud c.pdf", pages }), await libraryFile(s.db, { ownerId: s.alice }, { name: "mud d.pdf", pages })];
    for (const id of cited) await referenceItem(s.db, s.n, id);
    await seedShare(s.db, s.n, bob, "viewer");

    const first = ((await get(s.app, bobs, "groups?q=mud&kinds=library&limit=1")).json() as SearchGroupsDto).groups[0]!;
    expect(first.total).toBe(2);
    const [hit] = first.results;
    const more = `places?q=mud&kind=library&id=${hit!.id}&cursor=${hit!.nextPlaces!}`;
    const nextPage = `groups?q=mud&kinds=library&limit=1&cursor=${first.nextCursor!}`;
    expect((await get(s.app, bobs, more)).json()).toMatchObject({ places: [{ sectionId: "p4" }] });
    expect(((await get(s.app, bobs, nextPage)).json() as SearchGroupsDto).groups[0]!.results).toHaveLength(1);
    expect((await get(s.app, bobs, `places?q=mud&kind=library&id=${s.items[0]!}`)).statusCode).toBe(404);

    await s.db.delete(noteShares).where(eq(noteShares.noteId, s.n));
    expect((await get(s.app, bobs, more)).statusCode).toBe(404);
    expect(((await get(s.app, bobs, nextPage)).json() as SearchGroupsDto).groups[0]).toMatchObject({ total: 0, results: [], nextCursor: null });
  });

  it("running out of time gives the cursor back", async () => {
    const s = await scene({ hooks: { tuning: { groupMs: 200, minStatementMs: 20 }, beforeStatement: async (tx, step) => void (step === "places" && (await tx.execute(sql`select pg_sleep(3)`))) } });
    expect((await get(s.app, s.headers, `places?q=mud&kind=attachment&id=${s.f}`)).json()).toEqual({ places: [], nextCursor: null, timedOut: true });
  });
});

describe("many searches at once", () => {
  async function onPool(max: number, beforeStatement: NonNullable<SearchGroupsTestHooks["beforeStatement"]>) {
    const fresh = await freshDb();
    const pool = createPool({ databaseUrl: fresh.url, databasePoolMax: max, databasePoolConnectionTimeoutMs: 5_000 });
    onTestFinished(() => pool.end());
    const t = await buildTestApp({ db: createDb(pool), config: { ...withExtractor, databasePoolMax: max }, searchGroupsTestHooks: { beforeStatement } });
    const person = async () => cookieHeader((await seedUser(t.db)).id);
    return { ...t, pool, person, borrowed: () => pool.totalCount - pool.idleCount };
  }

  it("slow searches leave connections for everything else, on a pool of two", async () => {
    const gate = held();
    const t = await onPool(2, () => gate.wait);
    openWhenDone(gate);
    const people = await Promise.all(Array.from({ length: 5 }, t.person));
    const searches = people.map(h => get(t.app, h, "groups?q=mud"));
    await until("one runs and the rest wait", () => t.app.searchGate.running === 1 && t.app.searchGate.queued === 14);
    const started = Date.now();
    expect((await t.app.inject({ method: "GET", url: "/api/notes", headers: people[0] })).statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(1_000);
    gate.open();
    expect((await Promise.all(searches)).map(r => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
  });

  it("however many people search, no more connections are used than there are places", async () => {
    const gate = held();
    let atGate = 0;
    let most = 0;
    const t = await onPool(10, async () => {
      atGate += 1;
      most = Math.max(most, atGate);
      await gate.wait;
      atGate -= 1;
    });
    openWhenDone(gate);
    const people = await Promise.all(Array.from({ length: 6 }, t.person));
    const searches = people.map(h => get(t.app, h, "groups?q=mud"));
    await until("every place is taken", () => atGate === 4 && t.app.searchGate.queued === 14);
    expect(t.borrowed()).toBe(4);
    gate.open();
    const bodies = (await Promise.all(searches)).map(r => r.json() as SearchGroupsDto);
    expect(bodies.flatMap(b => b.groups).filter(g => g.timedOut || g.failed)).toEqual([]);
    expect(most).toBe(4);
    expect([t.app.searchGate.running, t.app.searchGate.queued, t.borrowed()]).toEqual([0, 0, 0]);
  });

  it("one person's five all finish, three kinds at a time, and another person doesn't wait for them", async () => {
    const gate = held();
    let block = true;
    let atGate = 0;
    const s = await scene({
      hooks: {
        beforeStatement: async () => {
          if (!block) return;
          atGate += 1;
          await gate.wait;
        },
      },
    });
    openWhenDone(gate);
    const { token } = await seedTokenForUser(s.db, s.alice, "notes:read");
    const mine = Array.from({ length: 5 }, () => get(s.app, bearer(token), "groups?q=mud"));
    await until("three run and the rest wait", () => atGate === 3 && s.app.searchGate.queued === 12);
    block = false;
    const bob = (await seedUser(s.db)).id;
    expect((await get(s.app, await cookieHeader(bob), "groups?q=mud")).statusCode).toBe(200);
    expect(s.app.searchGate.queued).toBe(12);
    gate.open();
    expect((await Promise.all(mine)).map(r => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect([s.app.searchGate.running, s.app.searchGate.queued]).toEqual([0, 0]);
  });

  it("a newer search typed by the same person replaces the one still waiting; more places of a result don't", async () => {
    const gate = held();
    const s = await scene({ hooks: { beforeStatement: () => gate.wait } });
    openWhenDone(gate);
    const running = get(s.app, s.headers, "groups?q=mu");
    await until("it runs", () => s.app.searchGate.running === 3);
    const places = get(s.app, s.headers, `places?q=mud&kind=note&id=${s.n}`);
    await until("one waits", () => s.app.searchGate.queued === 1);
    const waiting = get(s.app, s.headers, "groups?q=mud");
    await until("four wait", () => s.app.searchGate.queued === 4);
    const newer = get(s.app, s.headers, "groups?q=mud%20p");
    expect((await waiting).statusCode).toBe(429);
    gate.open();
    expect((await Promise.all([running, places, newer])).map(r => r.statusCode)).toEqual([200, 200, 200]);
  });

  it("the kinds arrive as they are done: attachments before library files that take long", async () => {
    const gate = held();
    const s = await scene({ hooks: { beforeStatement: (_tx, _step, kind) => (kind === "library" ? gate.wait : Promise.resolve()) } });
    openWhenDone(gate);
    const base = await listening(s.app);
    const res = await fetch(`${base}/api/search/groups?q=mud`, { headers: { ...s.headers, ...NDJSON } });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (text.split("\n").length < 3) text += (await reader.read()).value ?? "";
    expect(linesOf(text).map(l => (l as { group: { kind: string } }).group.kind).sort()).toEqual(["attachment", "note"]);
    expect(s.app.searchGate.running).toBe(1);
    gate.open();
    for (let r = await reader.read(); !r.done; r = await reader.read()) text += r.value;
    expect(linesOf(text).slice(2)).toEqual([{ group: expect.objectContaining({ kind: "library", total: 2 }) }, { done: true, fileText: true }]);
  });

  it("a reader who leaves ends the statements that run, starts none that wait, and every connection comes back", async () => {
    const seen: string[] = [];
    const t = await onPool(10, async (tx, step, kind) => {
      if (step !== "list") return;
      seen.push(kind);
      if (kind !== "note") await tx.execute(sql`select pg_sleep(60)`);
    });
    const headers = await t.person();
    const base = await listening(t.app);
    const gone = new AbortController();
    const ask = () => fetch(`${base}/api/search/groups?q=mud`, { headers: { ...headers, ...NDJSON }, signal: gone.signal }).then(r => r.text()).catch(() => null);
    const first = ask();
    await until("its files are being searched", () => seen.length === 3 && t.app.searchGate.running === 2);
    const second = fetch(`${base}/api/search/groups?q=mud&kinds=library,attachment`, { headers: { ...headers, ...NDJSON }, signal: gone.signal }).catch(() => null);
    await until("one of the second runs and one waits", () => t.app.searchGate.running === 3 && t.app.searchGate.queued === 1);
    await until("the second sleeps too", () => seen.length === 4);
    const started = Date.now();
    gone.abort();
    await Promise.all([first, second]);
    await until("every place is free", () => t.app.searchGate.running === 0 && t.app.searchGate.queued === 0);
    await until("every connection is back", () => t.borrowed() === 0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen).toHaveLength(4);
    expect((await t.app.inject({ method: "GET", url: "/api/notes", headers })).statusCode).toBe(200);
  });
});
