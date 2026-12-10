# Diagrams (Mermaid)

Notes can contain diagrams written in [Mermaid](https://mermaid.js.org/) — flowcharts, sequence
diagrams, ER diagrams, state machines, and everything else Mermaid supports. Diagrams are stored as
their **source text**, not as images, so they stay editable, diff-able and searchable, and they follow
the light/dark theme instead of being baked into one.

## Using diagrams

**Insert one** with the slash menu: type `/diagram` (`/圖表` in Traditional Chinese) and pick
**Diagram**. You get an empty block; click it to type the source.

**Edit** by clicking the diagram — it turns into a plain text area with the source. Press `Escape`, or
click somewhere else, to draw it again. `Enter` inserts a newline, because diagram source is
multi-line by nature.

**Paste** a fenced ```` ```mermaid ```` code block and it becomes a diagram automatically. This covers
the common case of copying a diagram out of a chat with an AI, out of a GitHub README, or out of
another note.

**Show the source** with the button in the block's top-right corner — labelled **Edit** if you can
edit the note, **Show source** if you are only reading it (readers get the same text area, read-only).
There is always a way back to the diagram: `Escape`, or clicking somewhere else. The block never stops
being a diagram block, so you can never get stuck looking at source you cannot render (an earlier
design converted the block into a plain code block, which was a one-way trip).

**Syntax errors** don't lose your work: the block shows Mermaid's error message next to the source you
wrote, so you can fix it in place. It never renders Mermaid's own "Syntax error" graphic.

### Zooming in

**Open a diagram full screen** with the zoom button in the block's top-right corner, to the right of
**Edit** (or **Show source**). On a computer the buttons appear when you point at the diagram; on a
touch screen they are always shown, faintly. On a read-only page, such as a public link, you can also
click or tap the diagram itself, or focus it with Tab and press `Enter` (on a touch screen that page
leaves the zoom button out, since tapping the diagram does the same). Images work the same way: the
zoom button sits at (or, for short images, just above) the image's own top-right corner and appears when you point at the image or
select it, and on a read-only page clicking or tapping the image opens it.

In the full-screen view, scroll or pinch to zoom and drag to move. On the keyboard, `+` and `-` zoom,
`0` fits the diagram to the window, and the arrow keys move it. Double-click (or double-tap) the diagram to
switch between fitting the window and zooming in. Press `Escape`, click the dark background or use the close
button to go back to the note. The zoomed diagram is the same SVG as in the note, so it stays sharp at
any size.

## Copying diagrams out

**Copy the source** with the copy button, the last one in the block's top-right corner (after the zoom button):
it puts the diagram's Mermaid source on the clipboard, not a picture, and shows **Copied** for a moment. It is
there for readers too. It appears with the other buttons, when you point at the diagram, and on a touch screen it
is always shown, faintly. Code blocks and [formulas](./math.md#copying-and-exporting) have the same button; on a
code block it copies the code without the language name, and it also appears while the caret is in the code.

Copying a diagram out of Knotebook (or exporting a note) produces the ```` ```mermaid ```` source, not
an SVG. So it renders as a diagram on GitHub, Obsidian, and anywhere else that understands Mermaid,
and it remains editable there. Somewhere that doesn't understand Mermaid shows the source, which is
still more useful than a broken image.

## For self-hosters

**Mermaid is loaded on demand.** It's the largest single dependency in the web app (roughly 680KB for
the core, plus per-diagram-type chunks it fetches itself), so it is downloaded only the first time a
note actually draws a diagram. Opening notes that contain no diagrams costs nothing extra. A CI check
(`scripts/check-bundle-size.mjs`) fails the build if Mermaid ever ends up bundled into the main
application chunk.

**Rendering happens in the browser**, in the reader's own tab. No diagram source is sent anywhere for
rendering.

**Diagrams can reference remote images**, the same way a note can embed an image by URL — a diagram
that points at `https://example.com/logo.png` makes every reader's browser fetch it, exactly as an
image block with that URL would. That is the app's existing policy for note content, not something
specific to diagrams. If you need a deployment where opening a note never contacts a third party, that
is a `Content-Security-Policy` decision for the whole app rather than a per-block one — tracked in
[issue #101](https://github.com/sw-willie-wu/knotebook/issues/101).

**Security posture.** What Knotebook does enforce is that a diagram cannot make anything *execute*:

- `securityLevel: "strict"` — Mermaid's built-in sanitizer (DOMPurify) processes the output, so
  `<script>`, event-handler attributes and `javascript:` URLs never survive.
- `htmlLabels: false`, and `themeCSS`, `htmlLabels`, `fontFamily` and `altFontFamily` are added to
  Mermaid's `secure` list so a diagram's own `%%{init: …}%%` directive cannot switch them back on.
  Labels stay SVG text rather than embedded HTML, which shrinks the injection surface. It is a
  hardening measure, not a wall: a label containing `$$` makes Mermaid enable HTML labels on its own so
  it can draw KaTeX, and the sanitizer above is what actually stops script from running.
- Mermaid's `bindFunctions` is never called, so `click` directives inside a diagram never become real
  event handlers. A diagram cannot make anything happen when you click it — `click X href` still
  produces an ordinary link, which navigates only when a reader clicks it.

These are enforced in `apps/web/src/lib/mermaid.ts`, which is the only place allowed to import Mermaid.
