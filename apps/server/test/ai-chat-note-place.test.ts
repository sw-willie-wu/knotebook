import { expect, it } from "vitest";
import { loadAskedPlace } from "../src/ai/chat/notes/place.js";
import { buildTestApp } from "./helpers.js";
import { seedGroup, seedRole, seedUser, setMemberRole } from "./group-helpers.js";

it("looks only at the person's own groups, with the right they have now", async () => {
  const { db } = await buildTestApp();
  const [alice, bob] = await Promise.all([seedUser(db), seedUser(db, { isAdmin: true })]);
  const design = await seedGroup(db, "Design", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "admin" }]);
  await seedGroup(db, "Design", [{ userId: bob.id, role: "admin" }]);
  await seedGroup(db, "Sales", [{ userId: alice.id, role: "admin" }]);
  const unknown = { place: { kind: "unknown" }, groupId: null };

  // Bob's second "Design" must not make Alice's ambiguous.
  expect(await loadAskedPlace(db, alice.id, "design", "put it in Design")).toEqual({ place: { kind: "group", canCreate: true, named: true }, groupId: design.id });
  expect(await loadAskedPlace(db, bob.id, "design", "put it in Design")).toEqual(unknown);
  // A site admin gets nothing extra.
  expect(await loadAskedPlace(db, bob.id, "Sales", "put it in Sales")).toEqual(unknown);
  expect(await loadAskedPlace(db, alice.id, null, "put it in Design")).toEqual({ place: { kind: "own" }, groupId: null });

  // The group's other roles can still create; only Alice's counts.
  await setMemberRole(db, design.id, alice.id, await seedRole(db, design.id, "Reader", { canRead: true }));
  expect(await loadAskedPlace(db, alice.id, "design", "put it in Design")).toEqual({ place: { kind: "group", canCreate: false, named: true }, groupId: null });
});
