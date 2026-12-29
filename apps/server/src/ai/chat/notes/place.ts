import { and, eq } from "drizzle-orm";
import { aiChatNotes, aiConversations, aiMessages, groupMembers, groupRoles, groups } from "../../../db/schema.js";
import type { DbOrTx } from "../../../db/tx.js";
import type { AskedPlace } from "./decide.js";

export interface MemberGroup { id: string; name: string; canCreate: boolean }
/** `groupId`: the group to create in or to suggest; null means the person's own space, also when the group is unknown or closed to them. */
export interface ResolvedPlace { place: AskedPlace; groupId: string | null }

const MIN_NAME_CHARS = 2;
/** Longer names are never looked for: normalizing takes quadratic time on a long run of combining marks. */
export const NAME_CHARS_MAX = 1_000;
// ー is listed by itself because its Script is Common.
const UNSPACED = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]`;
// Combining marks, joiners and the soft hyphen stand inside a word: Indic vowel signs are marks, and pasted text has soft hyphens.
const WORD_CHAR = String.raw`(?!${UNSPACED})[\p{L}\p{N}\p{M}\p{Join_Control}\u00AD_]`;
const STARTS_IN_WORD = new RegExp(`^${WORD_CHAR}`, "u");
const ENDS_IN_WORD = new RegExp(`${WORD_CHAR}$`, "u");
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Words found in ordinary questions that can also be a group's name: "make a note of it" doesn't name IT.
const PLAIN_WORDS = new Set("all any as at be by do for go he here in is it me my new no note notes now of on one or our so that them these this those to up us we you 筆記 笔记 ノート".split(" "));

const asWritten = (s: string): string => s.normalize("NFKC").trim().replace(/\s+/g, " ");
export const normalized = (s: string): string => asWritten(s).toLowerCase();

// Graphemes, not code points: one emoji can be several code points.
export const graphemeCount = (s: string): number => [...graphemes.segment(s)].length;

export function occurrences(text: string, part: string): number[] {
  const at: number[] = [];
  for (let i = text.indexOf(part); i !== -1; i = text.indexOf(part, i + 1)) at.push(i);
  return at;
}

/** Whether the question contains the name, and not only inside a longer word or inside a longer one of `otherNames`: the names of everything of its kind the person can see, this one too if need be. */
export function questionNames(question: string, ownName: string, otherNames: readonly string[]): boolean {
  const name = normalized(ownName);
  if (graphemeCount(name) < MIN_NAME_CHARS) return false;
  const written = asWritten(question);
  const text = written.toLowerCase();
  const nameAsWritten = asWritten(ownName);
  const plainWord = PLAIN_WORDS.has(name);
  if (plainWord && nameAsWritten === name) return false;
  const startsInWord = STARTS_IN_WORD.test(name);
  const endsInWord = ENDS_IN_WORD.test(name);
  const longerNames = otherNames.map(normalized).filter(n => n !== name).flatMap(longer => occurrences(longer, name).map(offset => ({ longer, offset })));
  return occurrences(text, name).some(at => {
    const end = at + name.length;
    // Lower-casing can change the length, and then the places don't match.
    if (plainWord && (written.length !== text.length || written.slice(at, end) !== nameAsWritten)) return false;
    // Two code units always hold the whole character next to the name.
    if (startsInWord && ENDS_IN_WORD.test(text.slice(Math.max(0, at - 2), at))) return false;
    if (endsInWord && STARTS_IN_WORD.test(text.slice(end, end + 2))) return false;
    return !longerNames.some(({ longer, offset }) => at >= offset && text.startsWith(longer, at - offset));
  });
}

/** `asked` is the group the model gave, null when it gave none. `question` must be only what the person typed: the message sent to the model also holds titles of references, and those must not count as naming a group. */
export function resolveAskedPlace(memberOf: readonly MemberGroup[], asked: string | null, question: string): ResolvedPlace {
  if (asked === null) return { place: { kind: "own" }, groupId: null };
  const wanted = asked.length > NAME_CHARS_MAX ? null : normalized(asked);
  const [group, another] = memberOf.filter(g => normalized(g.name) === wanted);
  if (group === undefined || another !== undefined) return { place: { kind: "unknown" }, groupId: null };
  return {
    place: { kind: "group", canCreate: group.canCreate, named: questionNames(question, group.name, memberOf.map(g => g.name)) },
    groupId: group.canCreate ? group.id : null,
  };
}

/** Reads the person's groups and rights now. `asked` and `question` as for `resolveAskedPlace`. */
export async function loadAskedPlace(db: DbOrTx, userId: string, asked: string | null, question: string): Promise<ResolvedPlace> {
  if (asked === null) return resolveAskedPlace([], null, question);
  const memberOf = await db
    .select({ id: groups.id, name: groups.name, canCreate: groupRoles.canCreate })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .innerJoin(groupRoles, eq(groupRoles.id, groupMembers.roleId))
    .where(eq(groupMembers.userId, userId));
  return resolveAskedPlace(memberOf, asked, question);
}

/** Whether the person has created a chat note in this group themselves. Notes made automatically don't count: they would keep the group open after the conversation it was confirmed in is deleted. */
export async function hasConfirmedGroup(db: DbOrTx, userId: string, groupId: string): Promise<boolean> {
  const rows = await db
    .select({ confirmedBy: aiChatNotes.id })
    .from(aiChatNotes)
    .innerJoin(aiMessages, eq(aiMessages.id, aiChatNotes.messageId))
    .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
    .where(and(eq(aiConversations.userId, userId), eq(aiChatNotes.groupId, groupId), eq(aiChatNotes.state, "created"), eq(aiChatNotes.automatic, false)))
    .limit(1);
  return rows.length > 0;
}
