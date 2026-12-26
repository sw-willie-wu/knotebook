/** The server cuts the title from the first question as typed, line breaks included; it is null before the first question. */
export function singleLineTitle(title: string | null, untitled: string): string {
  if (title === null) return untitled;
  const line = title.replace(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/g, " ");
  return line.trim() === "" ? untitled : line;
}
