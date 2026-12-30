import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { NOTE_HEADER_BUTTONS } from "@knotebook/shared";
import { hashPassword } from "../src/auth/password.js";
import { users } from "../src/db/schema.js";
import { cookieOf, seedUser } from "./group-helpers.js";
import { buildTestApp } from "./helpers.js";

const URL = "/api/auth/profile";

async function call(app: FastifyInstance, method: "GET" | "PATCH", url: string, who: string, payload?: object) {
  return app.inject({ method, url, cookies: await cookieOf(who), ...(payload !== undefined ? { payload } : {}) });
}

describe("noteHeaderButtons in PATCH /api/auth/profile", () => {
  it("starts as favorite and width; a new list is stored in its order, and the response, /me and the next sign-in carry it", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const password = "correct-horse-battery";
    await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, u.id));
    expect((await call(app, "GET", "/api/auth/me", u.id)).json().noteHeaderButtons).toEqual(["favorite", "width"]);

    const list = ["export", "favorite", "present"];
    const saved = await call(app, "PATCH", URL, u.id, { noteHeaderButtons: list });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ id: u.id, handle: u.handle, autoVersions: true, noteHeaderButtons: list });
    // The first read above filled the 60 s cache.
    expect((await call(app, "GET", "/api/auth/me", u.id)).json().noteHeaderButtons).toEqual(list);
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: u.email, password } });
    expect(login.json()).toMatchObject({ id: u.id, noteHeaderButtons: list });
  });

  it("takes every button at once, and an empty list", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    for (const list of [[...NOTE_HEADER_BUTTONS].reverse(), []]) {
      const r = await call(app, "PATCH", URL, u.id, { noteHeaderButtons: list });
      expect(r.statusCode).toBe(200);
      expect((await call(app, "GET", "/api/auth/me", u.id)).json().noteHeaderButtons).toEqual(list);
    }
  });

  it("refuses unknown and repeated names and other types, and stores nothing of that request", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    for (const bad of [["delete"], ["share"], ["favorite", "favorite"], ["Favorite"], [null], "favorite", null, { 0: "favorite" }]) {
      const r = await call(app, "PATCH", URL, u.id, { noteHeaderButtons: bad, displayName: "Changed" });
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
      expect(r.json().error.code).toBe("invalid_body");
    }
    const [row] = await db.select({ buttons: users.noteHeaderButtons, name: users.displayName }).from(users).where(eq(users.id, u.id));
    expect(row!.buttons).toEqual(["favorite", "width"]);
    expect(row!.name).not.toBe("Changed");
  });

  it("changes only the caller's account, leaves the other settings alone, and is left alone by them", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    await call(app, "PATCH", URL, alice.id, { noteHeaderButtons: ["copy_link"] });
    expect((await call(app, "GET", "/api/auth/me", bob.id)).json().noteHeaderButtons).toEqual(["favorite", "width"]);
    expect((await call(app, "PATCH", URL, alice.id, { autoVersions: false })).json()).toMatchObject({ autoVersions: false, noteHeaderButtons: ["copy_link"] });
    const renamed = await call(app, "PATCH", URL, alice.id, { handle: `${alice.handle}-x`, noteHeaderButtons: ["export"] });
    expect(renamed.json()).toMatchObject({ handle: `${alice.handle}-x`, autoVersions: false, noteHeaderButtons: ["export"] });
  });

  it("needs a signed-in person", async () => {
    const { app } = await buildTestApp();
    expect((await app.inject({ method: "PATCH", url: URL, payload: { noteHeaderButtons: [] } })).statusCode).toBe(401);
  });
});
