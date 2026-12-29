import { describe, expect, it } from "vitest";
import type { ChatNoteReason, ChatWriteChoice, ChatWriteMode } from "@knotebook/shared";
import { decideNewNote, type AskedPlace } from "../../src/ai/chat/notes/decide.js";

const MODES: readonly ChatWriteMode[] = ["ask", "auto", "custom"];
const CHOICES: readonly ChatWriteChoice[] = ["ask", "auto"];
const BOOLS = [true, false] as const;
const OWN: AskedPlace = { kind: "own" };
const UNKNOWN: AskedPlace = { kind: "unknown" };
const group = (canCreate: boolean, named: boolean, confirmed = true): AskedPlace => ({ kind: "group", canCreate, named, confirmed });
const PLACES: readonly AskedPlace[] = [OWN, UNKNOWN, ...BOOLS.flatMap(c => BOOLS.flatMap(n => BOOLS.map(f => group(c, n, f))))];

interface Case { mode: ChatWriteMode; newOwnNote: ChatWriteChoice; newGroupNote: ChatWriteChoice; groupsAutomatic: boolean; place: AskedPlace }
const ALL: Case[] = MODES.flatMap(mode => CHOICES.flatMap(newOwnNote => CHOICES.flatMap(newGroupNote => BOOLS.flatMap(groupsAutomatic => PLACES.map(place => ({ mode, newOwnNote, newGroupNote, groupsAutomatic, place }))))));
/** The person's default is set to the opposite of the question's mode, so reading it shows. */
const decide = (c: Case) => decideNewNote({ writing: { mode: c.mode === "ask" ? "auto" : "ask", newOwnNote: c.newOwnNote, newGroupNote: c.newGroupNote, editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: c.groupsAutomatic }, mode: c.mode, place: c.place });

describe("decideNewNote", () => {
  it("creates in exactly these cases out of all combinations", () => {
    const key = (c: Case) => [c.mode, `own:${c.newOwnNote}`, `group:${c.newGroupNote}`, `site:${c.groupsAutomatic}`, c.place.kind].join(" ");
    const created = ALL.filter(c => decide(c).create);
    expect(ALL).toHaveLength(240);
    expect(created.map(key).sort()).toEqual([
      ...CHOICES.flatMap(o => CHOICES.flatMap(g => BOOLS.map(s => `auto own:${o} group:${g} site:${s} own`))),
      ...CHOICES.flatMap(g => BOOLS.map(s => `custom own:auto group:${g} site:${s} own`)),
      ...CHOICES.flatMap(o => CHOICES.map(g => `auto own:${o} group:${g} site:true group`)),
      ...CHOICES.map(o => `custom own:${o} group:auto site:true group`),
    ].sort());
    for (const c of created) if (c.place.kind === "group") expect(c.place).toEqual(group(true, true, true));
    for (const c of created) expect(decide(c)).toEqual({ create: true });
  });

  it("an unknown group and a missing right come before everything else, in every mode", () => {
    for (const c of ALL) {
      if (c.place.kind === "unknown") expect(decide(c)).toEqual({ create: false, reason: "group_unknown" });
      if (c.place.kind === "group" && !c.place.canCreate) expect(decide(c)).toEqual({ create: false, reason: "group_no_create" });
    }
  });

  const base: Case = { mode: "auto", newOwnNote: "auto", newGroupNote: "auto", groupsAutomatic: true, place: group(true, true) };
  it.each<[string, Partial<Case>, ChatNoteReason | undefined]>([
    ["ask mode, own space", { mode: "ask", place: OWN }, undefined],
    ["ask mode, group, although the site switch is off and the group isn't named", { mode: "ask", groupsAutomatic: false, place: group(true, false) }, undefined],
    ["custom, own notes on ask", { mode: "custom", newOwnNote: "ask", place: OWN }, undefined],
    ["custom, group notes on ask, although the site switch is off and the group isn't named", { mode: "custom", newGroupNote: "ask", groupsAutomatic: false, place: group(true, false) }, undefined],
    ["the site switch comes before the name", { groupsAutomatic: false, place: group(true, false) }, "site_off"],
    ["site switch off, group named", { groupsAutomatic: false }, "site_off"],
    ["group not named", { place: group(true, false) }, "group_not_named"],
    ["custom, group not named", { mode: "custom", place: group(true, false) }, "group_not_named"],
    ["the name comes before the confirmation", { place: group(true, false, false) }, "group_not_named"],
    ["the site switch comes before the confirmation", { groupsAutomatic: false, place: group(true, true, false) }, "site_off"],
    ["group not confirmed", { place: group(true, true, false) }, "group_first"],
    ["custom, group not confirmed", { mode: "custom", place: group(true, true, false) }, "group_first"],
    ["confirmation not looked up", { place: { kind: "group", canCreate: true, named: true } }, "group_first"],
    ["ask mode, group not confirmed", { mode: "ask", place: group(true, true, false) }, undefined],
  ])("a draft: %s", (_name, over, reason) => {
    expect(decide({ ...base, ...over })).toEqual(reason === undefined ? { create: false } : { create: false, reason });
  });

  it("a mode or choice it doesn't know is a draft", () => {
    expect(decide({ ...base, mode: "later" as ChatWriteMode })).toEqual({ create: false });
    expect(decide({ ...base, mode: "custom", newGroupNote: "later" as ChatWriteChoice })).toEqual({ create: false });
  });
});
