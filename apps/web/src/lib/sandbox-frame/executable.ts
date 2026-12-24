const EVENT_ATTRIBUTE = /[\t\n\f\r "'/]on[a-z]+[\t\n\f\r ]*=/i;

// A text scan, not a parse: the page would have to parse the untrusted source, and the parser's copies of reopened
// elements with all their attributes make that quadratic. It only decides whether Run is offered, so prose that
// mentions `javascript:` or `<script` shows it needlessly and a form hidden behind character references misses it;
// static frames are kept inert by the host's policy, not by this test.
export function hasExecutableContent(html: string): boolean {
  if (typeof html !== "string" || html === "") return false;
  const lower = html.toLowerCase();
  if (lower.includes("<script") || lower.includes("srcdoc")) return true;
  if (EVENT_ATTRIBUTE.test(html)) return true;
  return html.replace(/[\u0000-\u0020]+/g, "").toLowerCase().includes("javascript:");
}
