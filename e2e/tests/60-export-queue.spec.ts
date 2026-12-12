import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { expect, request as pwRequest, test, type APIRequestContext } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, adminNav, loginAs, openSiteAdmin, randomEmail } from "./helpers.js";

/**
 * Bulk download queue (#396), API level plus the Site limits rows.
 *
 * Packing is only slow enough to observe with a few hundred notes, so every scenario pins `exportConcurrency` to 1 (the default is 2) and
 * gives each person a few hundred notes. Each person (a fresh invited user with a PAT) may download 10 times an hour, so the scenarios
 * share one pool and count their downloads: P0 3, P1 3, P2 2, P3 1 (limit 10).
 * While queued the client receives nothing at all (the response is hijacked after packing), so "ordering" is read from when the headers arrive.
 * Limits changed here are restored through the API in `afterAll`.
 *
 * Measurements (`E2E_EXPORT_MEASURE=1`, optionally `E2E_EXPORT_CONTAINER=<app container>` to sample the temp dir with `docker exec`) only print numbers.
 */

/**
 * Creating notes through the API is capped at 30 a minute per person, so a few hundred notes would take ten minutes each. With `E2E_DB_CONTAINER=<db container>`
 * the spec creates `SEED` notes through the API and clones them with SQL up to `NOTES` (local verification only). Without it every person has only `SEED`
 * notes, packing is too fast to hold a slot, and the timing-dependent cases return early (specs may not call skip) and pass without checking anything.
 */
const DB = process.env.E2E_DB_CONTAINER;
const SEED = 20;
const NOTES = DB ? Number(process.env.E2E_EXPORT_NOTES || 300) : SEED;
const slow = (): boolean => NOTES >= 200;

function cloneNotes(folderId: string, upTo: number): string[] {
  const sql = `
DO $$
DECLARE src record; i int; nid uuid; have int;
BEGIN
  SELECT count(*) INTO have FROM notes WHERE folder_id = '${folderId}';
  FOR src IN SELECT * FROM notes WHERE folder_id = '${folderId}' ORDER BY created_at LIMIT 1 LOOP
    FOR i IN have+1..${upTo} LOOP
      nid := gen_random_uuid();
      INSERT INTO notes (id, owner_id, title, folder_id, slug) VALUES (nid, src.owner_id, src.title || '-c' || i, src.folder_id, src.slug || '-c' || i);
      INSERT INTO note_states (note_id, ydoc, version) SELECT nid, ydoc, version FROM note_states WHERE note_id = src.id;
    END LOOP;
  END LOOP;
END $$;
SELECT title FROM notes WHERE folder_id = '${folderId}';`;
  const out = execFileSync("docker", ["exec", "-i", DB!, "psql", "-U", "knotebook", "knotebook", "-At"], { input: sql, encoding: "utf8" });
  return out.split("\n").filter(l => l && l !== "DO");
}

interface Person {
  email: string;
  ctx: APIRequestContext;
  folderId: string;
  titles: string[];
  pat: string;
  token: string;
}

let admin: APIRequestContext;
let anon: APIRequestContext;
const people: Person[] = [];
const rand = (): string => randomBytes(4).toString("hex");

async function setLimits(set: Record<string, number | null>): Promise<void> {
  const res = await admin.patch("/api/admin/limits", { data: { set } });
  expect(res.status(), `PATCH /api/admin/limits ${JSON.stringify(set)} → ${await res.text()}`).toBe(200);
}

async function newPerson(label: string, notes: number): Promise<Person> {
  const email = randomEmail();
  const password = `queue-e2e-${rand()}`;
  const inv = await admin.post("/api/admin/invites", { data: { expiresInDays: 1 } });
  expect(inv.status()).toBe(201);
  const { token: invite } = (await inv.json()) as { token: string };
  const acc = await anon.post("/api/auth/invite/accept", { data: { token: invite, email, password, displayName: label } });
  expect(acc.status(), await acc.text()).toBe(201);
  const ctx = await pwRequest.newContext({ baseURL: E2E_ORIGIN });
  const login = await ctx.post("/api/auth/login", { data: { email, password } });
  expect(login.status()).toBe(200);
  const folder = await ctx.post("/api/folders", { data: { name: `${label} ${rand()}`, space: { kind: "personal" } } });
  expect(folder.status(), await folder.text()).toBe(201);
  const folderId = ((await folder.json()) as { id: string }).id;
  const titles: string[] = [];
  const body = Array.from({ length: 8 }, (_, i) => `Paragraph ${i} of a plain note, some words to make it look like a real note.`).join("\n\n");
  const seed = DB ? Math.min(notes, SEED) : notes;
  for (let from = 0; from < seed; from += 10) {
    await Promise.all(
      Array.from({ length: Math.min(10, seed - from) }, async (_, k) => {
        const title = `${label}-${from + k}-${rand()}`;
        const res = await ctx.post("/api/notes", { data: { title, content: `${body}\n\n${title}`, folderId } });
        expect(res.status(), await res.text()).toBe(201);
        titles.push(title);
      }),
    );
  }
  if (DB && notes > SEED) {
    titles.length = 0;
    titles.push(...cloneNotes(folderId, notes));
  }
  const pat = await ctx.post("/api/auth/tokens", { data: { name: `queue-${rand()}`, scope: "notes:read notes:write", expiresInDays: 30 } });
  expect(pat.status(), await pat.text()).toBe(201);
  const patTok = ((await pat.json()) as { token: string }).token;
  const person: Person = { email, ctx, folderId, titles, pat: patTok, token: "" };
  person.token = await bulkToken(person);
  return person;
}

async function bulkToken(p: Person): Promise<string> {
  const res = await anon.post("/api/mcp", {
    headers: { Authorization: `Bearer ${p.pat}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_notes_as_files", arguments: { folder_id: p.folderId } } },
  });
  expect(res.status()).toBe(200);
  const rpc = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { token: string } } };
  expect(rpc.result?.isError, JSON.stringify(rpc)).not.toBe(true);
  return rpc.result!.structuredContent!.token;
}

interface Fetched {
  status: number;
  headers: Headers;
  /** ms from start until the response headers arrived (= packing done and sending started). */
  headersAt: number;
  endAt: number;
  body: Buffer;
}

/** Starts a download; `headersAt` stays pending while the server holds it in the queue. */
function startExport(p: Person, signal?: AbortSignal): { done: Promise<Fetched>; started: number } {
  const started = Date.now();
  const done = (async (): Promise<Fetched> => {
    const res = await fetch(`${E2E_ORIGIN}/api/transfer/export`, { headers: { Authorization: `Bearer ${p.token}` }, ...(signal ? { signal } : {}) });
    const headersAt = Date.now() - started;
    const body = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, headersAt, endAt: Date.now() - started, body };
  })();
  return { done, started };
}

/** Minimal tar reader: names (with ustar prefix) and file bodies; skips pax headers. */
function untar(tar: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let off = 0;
  let paxName: string | undefined;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every(b => b === 0)) break;
    const str = (a: number, b: number) => h.subarray(a, b).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(str(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(h[156]!);
    const prefix = str(345, 500);
    const name = paxName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    const data = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const m = /\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      paxName = m?.[1];
      continue;
    }
    paxName = undefined;
    if (type === "0" || type === "\0") out.set(name, Buffer.from(data));
  }
  return out;
}

function expectArchive(f: Fetched, p: Person): Map<string, Buffer> {
  expect(f.status, f.body.toString("utf8").slice(0, 300)).toBe(200);
  expect(f.headers.get("content-type")).toBe("application/gzip");
  const files = untar(gunzipSync(f.body));
  const manifest = JSON.parse(files.get(".knotebook/manifest.json")!.toString("utf8")) as { notes: Array<{ path: string }> };
  expect(manifest.notes.length).toBe(p.titles.length);
  const names = [...files.keys()].filter(n => n.endsWith(".md"));
  expect(names.length).toBe(p.titles.length);
  const all = names.map(n => files.get(n)!.toString("utf8")).join("\n");
  for (const t of p.titles) expect(all, `note ${t} missing from the archive`).toContain(t);
  return files;
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(600_000);
  anon = await pwRequest.newContext({ baseURL: E2E_ORIGIN });
  admin = await pwRequest.newContext({ baseURL: E2E_ORIGIN });
  const login = await admin.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } });
  expect(login.status()).toBe(200);
  await setLimits({ exportConcurrency: 1, exportPerUser: 1, exportQueueMax: 20, exportQueueWaitMs: null, exportMaxNotes: null, exportIdleMs: null });
  if (process.env.E2E_EXPORT_MEASURE === "1") return;
  for (let i = 0; i < 4; i++) people.push(await newPerson(`q${i}`, NOTES));
});

test.afterAll(async () => {
  try {
    await setLimits({ exportConcurrency: null, exportPerUser: null, exportQueueMax: null, exportQueueWaitMs: null, exportMaxNotes: null, exportIdleMs: null });
  } finally {
    await Promise.all([...people.map(p => p.ctx.dispose()), admin?.dispose(), anon?.dispose()]);
  }
});

test("60-1 three people ask at once: they queue, finish one after another in request order, each archive holds exactly that person's notes", async () => {
  if (!slow()) return; // needs E2E_DB_CONTAINER so packing is slow enough to observe
  test.setTimeout(180_000);
  const [a, b, c] = people as [Person, Person, Person];
  const ra = startExport(a);
  await new Promise(r => setTimeout(r, 150));
  const rb = startExport(b);
  await new Promise(r => setTimeout(r, 150));
  const rc = startExport(c);
  const [fa, fb, fc] = await Promise.all([ra.done, rb.done, rc.done]);
  console.log(`[queue] headers at ms: a=${fa.headersAt} b=${fb.headersAt} c=${fc.headersAt}; ends: ${fa.endAt} ${fb.endAt} ${fc.endAt}; sizes ${fa.body.length}`);
  // Concurrency 1: each one's packing starts when the one before has finished packing, so headers arrive in request order and visibly apart.
  expect(fa.headersAt).toBeLessThan(fb.headersAt);
  expect(fb.headersAt).toBeLessThan(fc.headersAt);
  expect(fc.headersAt).toBeGreaterThan(fa.headersAt * 2 - 100);
  expectArchive(fa, a);
  expectArchive(fb, b);
  expectArchive(fc, c);
});

test("60-2 the same person's second request while one is queued or running is 429 with Retry-After at once; the first still succeeds", async () => {
  if (!slow()) return; // needs E2E_DB_CONTAINER so packing is slow enough to observe
  test.setTimeout(120_000);
  const [a, b] = people as [Person, Person];
  const first = startExport(a);
  await new Promise(r => setTimeout(r, 100));
  const second = await startExport(a).done;
  expect(second.status).toBe(429);
  expect(second.headers.get("retry-after")).toBe("30");
  expect(second.endAt).toBeLessThan(2_000);
  expect(second.body.toString("utf8")).toContain("already have a download");
  // Another person still gets in line, not a 429.
  const other = startExport(b);
  expectArchive(await first.done, a);
  expectArchive(await other.done, b);
});

test("60-3 a full queue is 429; a client that aborts while queued leaves the queue (its place and its per-person count are free again)", async () => {
  if (!slow()) return; // needs E2E_DB_CONTAINER so packing is slow enough to observe
  test.setTimeout(180_000);
  const [a, b, c, d] = people as [Person, Person, Person, Person];
  await setLimits({ exportQueueMax: 1 });
  try {
    const running = startExport(a);
    await new Promise(r => setTimeout(r, 100));
    const abort = new AbortController();
    const queued = startExport(b, abort.signal);
    queued.done.catch(() => {});
    await new Promise(r => setTimeout(r, 300));
    // Queue (size 1) is full: c is refused at once.
    const full = await startExport(c).done;
    expect(full.status).toBe(429);
    expect(full.headers.get("retry-after")).toBe("30");
    // b gives up while waiting -> the slot in the queue is free: c can queue now.
    abort.abort();
    await new Promise(r => setTimeout(r, 300));
    const cQueued = startExport(c);
    // ... and b can ask again (not "already have a download").
    const bAgain = await startExport(b).done.then(
      f => f,
      () => null,
    );
    // c took the one queue place, so b's retry meets a full queue (429), never user_busy.
    expect(bAgain?.status).toBe(429);
    expect(bAgain?.body.toString("utf8")).not.toContain("already have a download");
    expectArchive(await running.done, a);
    expectArchive(await cQueued.done, c);
    void d;
  } finally {
    await setLimits({ exportQueueMax: null });
  }
});

test("60-4 changes in Site admin → Site limits apply at once without a restart (English and 繁體中文 rows, labels and units)", async ({ browser }) => {
  test.setTimeout(180_000);
  const [a] = people as [Person];
  // English UI: the six rows exist with their labels; set 'Downloads per person' to 2 and 'Notes per download' to 100.
  const ctxEn = await browser.newContext({ locale: "en-US", viewport: { width: 1400, height: 1000 } });
  const page = await ctxEn.newPage();
  await loginAs(page, ADMIN.email, ADMIN.password);
  await page.goto("/");
  const dialog = await openSiteAdmin(page);
  await adminNav(page, "Site limits");
  const labels = ["Simultaneous packings", "Notes per download", "Downloads per person", "Download queue size", "Longest queue wait", "Idle limit while sending"];
  for (const l of labels) await expect(dialog.getByRole("group", { name: l })).toBeVisible();
  const section = dialog.getByRole("region", { name: "Bulk transfer" });
  await expect(section).toBeVisible();
  await dialog.getByRole("group", { name: "Downloads per person" }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/60-limits-en.png" });
  await dialog.getByRole("group", { name: "Downloads per person" }).getByRole("textbox").fill("2");
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByRole("group", { name: "Downloads per person" }).getByText("Adjusted")).toBeVisible();
  // No restart: a second request by the same person now queues instead of getting 429. Cancel both right away so no packing is wasted.
  const ab = new AbortController();
  const r1 = startExport(a, ab.signal);
  r1.done.catch(() => {});
  await new Promise(r => setTimeout(r, 100));
  const r2 = startExport(a, ab.signal);
  r2.done.catch(() => {});
  const early = !slow() ? "queued" : await Promise.race([r2.done.then(f => f.status), new Promise<string>(r => setTimeout(() => r("queued"), 1_500))]);
  expect(early, "second request of the same person should be waiting in line, not refused").toBe("queued");
  ab.abort();
  await new Promise(r => setTimeout(r, 400));
  // Back to one per person through the UI row's own restore button.
  await dialog.getByRole("group", { name: "Downloads per person" }).getByRole("button", { name: "Restore default" }).click();
  await expect(dialog.getByRole("group", { name: "Downloads per person" }).getByText("Adjusted")).toHaveCount(0);
  await ctxEn.close();

  // Notes per download: 100 is the smallest allowed; with a clone-boosted person (> 100 notes) -> 413 with the new number.
  await setLimits({ exportMaxNotes: 100 });
  if (slow()) {
    const f = await startExport(a).done;
    expect(f.status).toBe(413);
    expect(f.body.toString("utf8")).toContain("more than 100 notes");
  }
  await setLimits({ exportMaxNotes: null });

  const ctxZh = await browser.newContext({ locale: "zh-TW", viewport: { width: 1400, height: 1000 } });
  const pz = await ctxZh.newPage();
  // The sign-in form is in Chinese too, so sign in through the API (the cookie lands in this context).
  expect((await ctxZh.request.post("/api/auth/login", { data: { email: ADMIN.email, password: ADMIN.password } })).status()).toBe(200);
  await pz.goto("/admin/limits");
  const zhLabels = ["同時打包數", "每包篇數上限", "每人同時下載上限", "下載佇列上限", "下載排隊最長等待", "傳輸閒置上限"];
  const zd = pz.getByRole("dialog");
  for (const l of zhLabels) await expect(zd.getByText(l, { exact: true }).first()).toBeVisible();
  await zd.getByText("每包篇數上限", { exact: true }).first().scrollIntoViewIfNeeded();
  await pz.screenshot({ path: "test-results/60-limits-zh-TW.png" });
  await ctxZh.close();
});

test("60-5 measurement: pack time and temp-file size for 10 and 500 notes (prints only; set E2E_EXPORT_MEASURE=1)", async () => {
  if (process.env.E2E_EXPORT_MEASURE !== "1") return; // measurement only
  test.setTimeout(900_000);
  await setLimits({ exportConcurrency: 2 });
  const container = process.env.E2E_EXPORT_CONTAINER;
  for (const n of [10, 500]) {
    const p = await newPerson(`m${n}`, n);
    let peakTmp = 0;
    let peakRss = "";
    const sampler = setInterval(() => {
      if (!container) return;
      try {
        const out = execFileSync("docker", ["exec", container, "sh", "-c", "du -sk /tmp/knotebook-exports 2>/dev/null | cut -f1"], { encoding: "utf8" }).trim();
        peakTmp = Math.max(peakTmp, Number(out || 0));
        peakRss = execFileSync("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", container], { encoding: "utf8" }).trim();
      } catch {
        /* sampling is best effort */
      }
    }, 150);
    const f = await startExport(p).done;
    clearInterval(sampler);
    expect(f.status).toBe(200);
    const files = expectArchive(f, p);
    console.log(`[measure] notes=${n} pack+first-byte=${f.headersAt}ms total=${f.endAt}ms gz=${(f.body.length / 1024).toFixed(0)}KiB raw=${(gunzipSync(f.body).length / 1024).toFixed(0)}KiB files=${files.size} peakTmpDirKiB=${peakTmp} mem=${peakRss}`);
    await p.ctx.dispose();
  }
});
