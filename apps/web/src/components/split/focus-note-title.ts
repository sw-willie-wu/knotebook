/** The title input, or the read-only `h1`, made focusable by script only so it stays out of the tab order. */
export function focusNoteTitle(container: ParentNode | null): boolean {
  const input = container?.querySelector<HTMLInputElement>("input[data-note-title-input]");
  if (input) {
    input.focus();
    return true;
  }
  const heading = container?.querySelector<HTMLElement>("header h1");
  if (!heading) return false;
  if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
  heading.focus();
  return true;
}
