export const CLOSING_MESSAGE =
  "No more tools can be called for this question. Answer now using only what the tool results above contain. A section counts as read only if a `read_note_section` result above contains its text; a heading seen in an outline is not a read. For each note or section you did not read, say that you did not read it and do not describe its content.";

// Refusals only say what happened; how to answer is left to CLOSING_MESSAGE, so the model never sees two different "answer now" wordings.
export const INVALID_JSON_MESSAGE = "The tool arguments were not valid JSON.";
export const BUDGET_EXHAUSTED_MESSAGE = "The reading budget for this question is used up.";
// Code points, so the refusal stays a short fixed-size sentence whatever name the model invents.
export const UNKNOWN_TOOL_NAME_MAX = 100;
/** The name is echoed so a model that glued a marker onto it can see what it sent. */
export function unknownToolMessage(name: string): string {
  return `No tool named ${Array.from(name).slice(0, UNKNOWN_TOOL_NAME_MAX).join("")}.`;
}

export function refusalContent(code: string, message: string): string {
  return JSON.stringify({ code, message });
}
