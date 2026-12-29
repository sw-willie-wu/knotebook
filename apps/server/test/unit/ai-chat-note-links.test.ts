import { describe, expect, it } from "vitest";
import { withCheckedNoteLinks, type NoteLinksFor } from "../../src/ai/chat/notes/links.js";

const ORIGIN = "https://notes.example.test";
const REAL = "5b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c90";
const OTHER = "6b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c91";
const GONE = "00000000-0000-4000-8000-000000000001";
const G1 = "aaaaaaaa-1111-4111-8111-111111111111";
const G2 = "bbbbbbbb-2222-4222-8222-222222222222";
const TEAMS = "7b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c92";
const ROWS = [
  { id: REAL, title: "Well log", slug: "well-log", groupId: null, ownerHandle: "alice" },
  { id: OTHER, title: "Pipes | valves [draft]", slug: "pipes", groupId: null, ownerHandle: "alice" },
  { id: TEAMS, title: "Team plan", slug: "team-plan", groupId: G1, ownerHandle: null },
];

/** Every query gives the same rows, as if the person could read exactly these notes. */
function db() {
  let queries = 0;
  const chain: unknown = new Proxy(() => undefined, {
    get: (_t, key) => (key === "then" ? (resolve: (rows: unknown[]) => void) => ((queries += 1), resolve(ROWS)) : () => chain),
  });
  return { chain: chain as never, queries: () => queries };
}
const check = (text: string, use: NoteLinksFor = { groupId: null }) => withCheckedNoteLinks(db().chain, "u", text, ORIGIN, use);

describe("links to a note that isn't there", () => {
  it.each<[string, string, string]>([
    ["a bare address in square brackets", `Two wells [/notes/${GONE}#b-3]`, "Two wells"],
    ["before a full stop", `Two wells [/notes/${GONE}#b-3].`, "Two wells."],
    ["right after full-width text", `兩個站（第IV頁）[/notes/${GONE}#b-3]，都已啟用`, "兩個站（第IV頁），都已啟用"],
    ["in full-width brackets", `兩個站（/notes/${GONE}#b-3）。`, "兩個站。"],
    ["run on after Chinese text", `詳見/notes/${GONE}`, "詳見"],
    ["in the middle of a sentence", `Two wells /notes/${GONE} were painted`, "Two wells were painted"],
    ["at the start of a line", `/notes/${GONE} says so`, "says so"],
    ["several in one pair of brackets", `Done [/notes/${GONE}#b-1, /notes/${GONE}#b-2] twice`, "Done twice"],
    ["brackets in brackets", `Done ([/notes/${GONE}#b-1]) twice`, "Done twice"],
    ["next to other text in the brackets", `Done (page 3, /notes/${GONE}) twice`, "Done (page 3) twice"],
    ["before other text in the brackets", `Done (/notes/${GONE}, page 3) twice`, "Done (page 3) twice"],
    ["emphasis around it", `Done */notes/${GONE}* twice`, "Done twice"],
    ["an anchor that is no block's", `Done [/notes/${GONE}#page=3] twice`, "Done twice"],
    ["with this site's own address", `Done <${ORIGIN}/notes/${GONE}#b-1> twice`, "Done twice"],
    ["a list item that was nothing else", `Sources\n- /notes/${GONE}\n- a book`, "Sources\n- a book"],
    ["a paragraph that was nothing else", `One\n\n[/notes/${GONE}]\n\nTwo`, "One\n\nTwo"],
    ["the address as its own link text", `Done [/notes/${GONE}](/notes/${GONE}) twice`, "Done twice"],
    ["a link with text", `See [the survey](/notes/${GONE}#b-1).`, "See the survey."],
    ["a link with brackets in its text", `See [the [2nd] survey](/notes/${GONE}).`, "See the [2nd] survey."],
    ["a doubled label", `See [[the survey]](/notes/${GONE}).`, "See the survey."],
    ["a link with a title", `See [the survey](/notes/${GONE} "Survey").`, "See the survey."],
    ["a link to something that is no note id", "See [the survey](/notes/report.pdf#page=3).", "See the survey."],
    ["a link by owner and slug", "See [the survey](/n/alice/no-such-note).", "See the survey."],
    ["a table cell", `| a | b |\n| --- | --- |\n| /notes/${GONE} | x |`, "| a | b |\n| --- | --- |\n| | x |"],
    ["a nested list item keeps its indent", `- a\n    - /notes/${GONE} b`, "- a\n    - b"],
  ])("%s", async (_name, text, expected) => {
    expect(await check(text)).toBe(expected);
    expect(await check(text, { groupId: G1 })).toBe(expected);
    expect(await check(text, "draft")).toBe(expected);
  });

  it("before a real one, only the missing one goes", async () => {
    expect(await check(`See /notes/${GONE} [Log](/notes/${REAL})`)).toBe(`See [Log](/notes/${REAL})`);
    expect(await check(`- /notes/${GONE} [Log](/notes/${REAL})`)).toBe(`- [Log](/notes/${REAL})`);
    expect(await check(`Done (/notes/${GONE}, /notes/${REAL})`)).toBe(`Done ([Well log](/notes/${REAL}))`);
    expect(await check(`Done (/notes/${REAL}, /notes/${GONE})`)).toBe(`Done ([Well log](/notes/${REAL}))`);
  });
});

describe("links to a note that is there", () => {
  it.each<[string, string, string]>([
    ["a bare address shows the title", `See /notes/${REAL}.`, `See [Well log](/notes/${REAL}).`],
    ["in square brackets, which aren't text", `See [/notes/${REAL}#b-41fa].`, `See [Well log](/notes/${REAL}#b-41fa).`],
    ["in round brackets", `Done (/notes/${REAL.toUpperCase()}#b-41fa)`, `Done ([Well log](/notes/${REAL}#b-41fa))`],
    ["the address as its own link text", `See [/notes/${REAL}](/notes/${REAL})`, `See [Well log](/notes/${REAL})`],
    ["a title with brackets", `See /notes/${OTHER}`, `See [Pipes | valves \\[draft\\]](/notes/${OTHER})`],
    ["a title with a bar in a table", `| /notes/${OTHER} |`, `| [Pipes \\| valves \\[draft\\]](/notes/${OTHER}) |`],
    ["an address by owner and slug", "See /n/alice/well-log.", `See [Well log](/notes/${REAL}).`],
    ["an address by group and slug", `See /g/${G1}/team-plan`, `See [Team plan](/notes/${TEAMS})`],
    ["a cut-off anchor", `See /notes/${REAL}#b- now`, `See [Well log](/notes/${REAL}) now`],
  ])("%s", async (_name, text, expected) => {
    expect(await check(text)).toBe(expected);
    expect(await check(expected)).toBe(expected);
    const draft = await check(text, "draft");
    expect(draft).not.toMatch(/Well log|valves/);
    expect(await check(draft)).toBe(expected);
  });

  it.each([
    `[Log](/notes/${REAL}#b-nosuchblock)`,
    `[A [b] c](/notes/${REAL} "t")`,
    "[Log](/n/alice/well-log)",
    `[Log](${ORIGIN}/notes/${REAL})`,
  ])("a link with text stays as written: %s", async text => {
    for (const use of ["draft", { groupId: null }, { groupId: G1 }] as const) expect(await check(`See ${text}, please`, use)).toBe(`See ${text}, please`);
  });
});

describe("a note for a group", () => {
  it.each<[string, string, string]>([
    ["a bare address", `Two wells [/notes/${REAL}#b-3].`, "Two wells."],
    ["the address as its own link text", `Two wells [/notes/${REAL}](/notes/${REAL}) here`, "Two wells here"],
    ["a link without text", `Two wells [](/notes/${REAL}) here`, "Two wells here"],
    ["an address by owner and slug as its own text", "Two wells [/n/alice/well-log](/n/alice/well-log) here", "Two wells here"],
    ["with this site's own address", `Two wells ${ORIGIN}/notes/${REAL}`, "Two wells"],
    ["an address by owner and slug", "Two wells /n/alice/well-log here", "Two wells here"],
    ["the same with this site's own address", `Two wells ${ORIGIN}/n/alice/well-log.`, "Two wells."],
    ["beside one of the group's", `Two wells (/notes/${REAL}, /notes/${TEAMS})`, `Two wells ([Team plan](/notes/${TEAMS}))`],
  ])("%s of a note outside it goes like a missing one, with no title and no id", async (_name, text, expected) => {
    expect(await check(text, { groupId: G1 })).toBe(expected);
    // Also when the draft was made for somewhere else.
    expect(await check(await check(text, "draft"), { groupId: G1 })).toBe(expected);
  });

  it("its own notes get their title; for another group, and in capitals, it is the id that decides", async () => {
    const text = `See /notes/${TEAMS}`;
    expect(await check(text, { groupId: G1.toUpperCase() })).toBe(`See [Team plan](/notes/${TEAMS})`);
    expect(await check(text, { groupId: null })).toBe(`See [Team plan](/notes/${TEAMS})`);
    expect(await check(text, { groupId: G2 })).toBe("See");
  });
});

describe("a draft", () => {
  it.each<[string, string]>([
    [`See [/notes/${REAL}#b-3]now`, `See [/notes/${REAL}#b-3]now`],
    [`See[](/notes/${REAL})now`, `See[/notes/${REAL}](/notes/${REAL})now`],
    ["See [/n/alice/well-log](/n/alice/well-log)", `See [/notes/${REAL}](/notes/${REAL})`],
  ])("%s keeps an address that is still found when the note is created", async (text, expected) => {
    expect(await check(text, "draft")).toBe(expected);
    expect(await check(expected)).toContain(`[Well log](/notes/${REAL}`);
  });
});

describe("what isn't touched", () => {
  it.each([
    ["inline code", `Call \`/notes/${GONE}\` and \`\`[x](/notes/${GONE}) \` y\`\`.`],
    ["a fenced block", `\`\`\`\n/notes/${GONE}\n\n[x](/notes/${GONE})\n\`\`\`\nend`],
    ["a tilde fence in a list", `- a\n  ~~~js\n  /notes/${GONE}\n  ~~~\n- b`],
    ["a fence that is never closed", `a\n\n\`\`\`\n/notes/${GONE}`],
    ["another site's address", `https://other.example/notes/${GONE} and [x](https://other.example/notes/${GONE}) and https://外站/notes/${GONE}`],
    ["a longer id", `x /notes/${GONE}ab`],
    ["files and other pages", "[x](/api/uploads/00000000-0000-4000-8000-000000000001) [y](/settings) ![z](/api/uploads/1)"],
    ["spaces and brackets that were there before", "a  b ( ) [ ] - \n\n\n\nc"],
  ])("%s", async (_name, text) => {
    for (const use of ["draft", { groupId: null }, { groupId: G1 }] as const) expect(await check(text, use)).toBe(text);
  });

  it("a stray backtick in one list item doesn't make code of the next", async () => {
    expect(await check(`- a \` b\n- /notes/${GONE} c \` d`)).toBe("- a ` b\n- c ` d");
  });
});

it("the number of queries doesn't depend on the number of links, and text without links asks nothing", async () => {
  const many = db();
  await withCheckedNoteLinks(many.chain, "u", Array.from({ length: 300 }, (_, i) => `/notes/${GONE.slice(0, -3)}${100 + i}`).join("\n"), ORIGIN, "draft");
  const one = db();
  await withCheckedNoteLinks(one.chain, "u", `/notes/${GONE}`, ORIGIN, "draft");
  expect(many.queries()).toBe(one.queries());
  const none = db();
  await withCheckedNoteLinks(none.chain, "u", "No links.", ORIGIN, "draft");
  expect(none.queries()).toBe(0);
});

it.each([
  ["spaces", " ".repeat(40_000)],
  ["opening brackets", "[".repeat(40_000)],
  ["backticks", "` ".repeat(20_000)],
  ["addresses", `/notes/${GONE} `.repeat(900)],
  ["half links", "[a](/n/".repeat(5_000)],
])("40,000 characters of %s take no time", async (_name, text) => {
  const started = performance.now();
  await check(`${text}/notes/${GONE}`);
  expect(performance.now() - started).toBeLessThan(1_000);
});
