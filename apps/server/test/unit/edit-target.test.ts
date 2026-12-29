/** #779: a change to a note is found again by the ids and fingerprints of its top-level blocks. */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DEFAULT_KNOWLEDGE_FIELD_VIEW, YDOC_FRAGMENT } from "@knotebook/shared";
import type { EditTarget } from "../../src/ai/edits/types.js";
import { checkTarget, guardForTarget, opForTarget } from "../../src/notes/editing/edit-target.js";
import { topLevelFingerprints } from "../../src/notes/editing/fingerprint.js";
import { containerItems } from "../../src/notes/editing/live-watch.js";
import { EditingRuntime } from "../../src/notes/editing/runtime.js";
import { yjsNote, type YjsBlockSpec } from "./fixtures/yjs-note.js";

const rt = new EditingRuntime({ baseUrl: "http://localhost/" });
rt.installGlobals();

const note = (...blocks: Array<[id: string, text: string]>): Y.XmlFragment =>
  yjsNote(blocks.length, (i): YjsBlockSpec => ({ id: blocks[i]![0], type: "p", text: blocks[i]![1] })).getXmlFragment(YDOC_FRAGMENT);
const base = () => note(["a", "one"], ["b", "two"], ["c", "three"]);
const over = (kind: "rewrite" | "delete", ...ids: string[]): EditTarget => {
  const all = topLevelFingerprints(base());
  return { kind, ids, fps: ids.map(id => all.fps[all.ids.indexOf(id)]!) };
};
const insert = (prevId: string | null, nextId: string | null): EditTarget => ({ kind: "insert", prevId, nextId });

describe("checkTarget", () => {
  it.each(["rewrite", "delete"] as const)("%s: the same blocks next to each other, whatever is around them", kind => {
    expect(checkTarget(base(), over(kind, "a", "b"))).toEqual({ ok: true, blockIds: ["a", "b"] });
    expect(checkTarget(note(["x", "new"], ["b", "two"], ["c", "three"], ["y", "new"]), over(kind, "b", "c"))).toEqual({ ok: true, blockIds: ["b", "c"] });
  });

  it.each<[string, Y.XmlFragment]>([
    ["changed text", note(["a", "one"], ["b", "TWO"])],
    ["a block between them", note(["a", "one"], ["x", "new"], ["b", "two"])],
    ["swapped", note(["b", "two"], ["a", "one"])],
    ["the last one gone", note(["a", "one"])],
    ["the first one gone", note(["b", "two"])],
    ["an empty note", new Y.Doc().getXmlFragment(YDOC_FRAGMENT)],
  ])("rewrite of a and b fails with %s", (_name, fragment) => {
    expect(checkTarget(fragment, over("rewrite", "a", "b"))).toEqual({ ok: false });
  });

  it("no blocks, or fewer fingerprints than blocks, is never a match", () => {
    expect(checkTarget(base(), { kind: "rewrite", ids: [], fps: [] })).toEqual({ ok: false });
    expect(checkTarget(base(), { kind: "delete", ids: ["a", "b"], fps: topLevelFingerprints(base()).fps.slice(0, 1) })).toEqual({ ok: false });
  });

  it("insert: the two neighbours are still next to each other, their text doesn't matter", () => {
    expect(checkTarget(base(), insert("a", "b"))).toEqual({ ok: true, blockIds: ["a"] });
    expect(checkTarget(note(["a", "ONE"], ["b", "TWO"]), insert("a", "b"))).toEqual({ ok: true, blockIds: ["a"] });
    expect(checkTarget(base(), insert(null, "a"))).toEqual({ ok: true, blockIds: [] });
    expect(checkTarget(base(), insert("c", null))).toEqual({ ok: true, blockIds: ["c"] });
  });

  it.each<[string | null, string | null]>([["a", "c"], [null, "b"], ["b", null], ["gone", "a"], ["gone", null], ["a", "gone"], ["b", "a"], [null, null]])("insert between %s and %s fails", (prevId, nextId) => {
    expect(checkTarget(base(), insert(prevId, nextId))).toEqual({ ok: false });
  });

  it("insert into an empty note: no blocks, or one empty paragraph", () => {
    expect(checkTarget(new Y.Doc().getXmlFragment(YDOC_FRAGMENT), insert(null, null))).toEqual({ ok: true, blockIds: [] });
    expect(checkTarget(note(["a", ""]), insert(null, null))).toEqual({ ok: true, blockIds: [] });
    expect(checkTarget(note(["a", ""], ["b", ""]), insert(null, null))).toEqual({ ok: false });
  });
});

it.each(["rewrite", "delete"] as const)("%s of a block whose id another block has too: target_changed, with nothing to merge", async kind => {
  const f = note(["a", "one"], ["b", "two"], ["c", "three"], ["b", "OTHER two"]);
  const target: EditTarget = { kind, ids: ["c", "b"], fps: topLevelFingerprints(f).fps.slice(2) };
  const state = Y.encodeStateAsUpdate(f.doc!);
  const out = await rt.runDoc("u", {
    kind: "edit", noteId: "00000000-0000-4000-8000-000000000000", fields: DEFAULT_KNOWLEDGE_FIELD_VIEW, state, op: opForTarget(target), target,
    ...(kind === "rewrite" ? { blocks: [{ type: "paragraph", content: "new" }] } : {}),
  });
  expect(out).toEqual({ ok: false, code: "target_changed" });
});

it("the write each target makes, and what a merge must find untouched", () => {
  const f = base();
  const items = (...ids: string[]) => containerItems(f, ids);
  expect(items("a", "b")).toHaveLength(2);
  const of = (t: EditTarget) => [opForTarget(t), guardForTarget(f, t)];
  expect(of(over("rewrite", "a", "b"))).toEqual(["replace_section", { kind: "blocks", items: items("a", "b"), anchors: [] }]);
  expect(of(over("delete", "c"))).toEqual(["delete_section", { kind: "blocks", items: items("c"), anchors: [] }]);
  expect(of(insert("a", "b"))).toEqual(["insert_after", { kind: "blocks", items: [], anchors: items("a", "b") }]);
  expect(of(insert(null, "a"))).toEqual(["insert_after", { kind: "blocks", items: [], anchors: items("a") }]);
  expect(of(insert("c", null))).toEqual(["insert_after", { kind: "blocks", items: [], anchors: items("c") }]);
  expect(of(insert(null, null))).toEqual(["replace_all", { kind: "any" }]);
});
