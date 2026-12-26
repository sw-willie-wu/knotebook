# Math (LaTeX)

Notes can contain math formulas written in [LaTeX](https://katex.org/docs/supported.html) and drawn with
[KaTeX](https://katex.org/). A formula is a block of its own, shown centred on its own line. It is stored as
its **source text**, not as an image, so it stays editable, diff-able and searchable, and it follows the
light/dark theme.

## Using math

**Insert one** with the slash menu: type `/math` (`/formula`, `/數學` and `/公式` also find it) and pick
**Math** (**數學式** in Traditional Chinese). You get an empty block; click it to type the source.

**Type a fence.** In an empty paragraph, type ```` ```math ```` and press `Enter` or `Space`, or type `$$`
on its own and press `Enter` or `Space`. The paragraph turns into a formula block with its source open for
typing, the same way typing ```` ```mermaid ```` makes a [diagram](./diagrams.md). `Esc` closes the source and
puts the caret back in the note, where one undo gives back the fence or the `$$` you typed.

**Type the whole formula.** On a line of its own, type the formula between `$$`, such as `$$x^2$$`, and press
`Enter`. The line turns into that formula, drawn, and the caret moves to a new empty line below it, also when
there is text further down (if the line has blocks nested under it, the caret goes into the first of those
instead); the source doesn't open, so click the formula to change it. One undo gives back the line you typed. `Space` doesn't do this, so the formula
can have spaces in it, but not straight after the opening `$$`: `$$` and a space opens an empty formula. The line
is read the same way as a pasted one ([What becomes a formula](#what-becomes-a-formula)), so typing `$$x^2$$` and
pasting it give the same formula. A line with formatted text or a line break in it stays text.

`$$` or a whole formula typed after other text, in a heading, a list item, a table cell or a code block does
nothing special, and a fence in another language, such as ```` ```latex ````, makes the usual code block.

**Edit** by clicking the formula — it turns into a plain text area with the source. Press `Escape`, or click
somewhere else, to draw it again. `Enter` inserts a newline.

**Show the source** with the button in the block's top-right corner — labelled **Edit** if you can edit the
note, **Show source** if you are only reading it (readers get the same text area, read-only).

**Syntax errors** don't lose your work: KaTeX shows the source in red, and its message appears when you point
at it. A command KaTeX doesn't know is marked in red where it stands, and the rest of the formula is still drawn.
Fix it in place. A block with no source shows a hint to click it to people who can edit the note.

**Chinese inside a formula** (for example `\text{速度}`) is drawn in the note's body font; the Latin letters
and symbols keep KaTeX's own fonts.

**On a phone**, a formula that is wider than the screen scrolls sideways, with a fade at the edge, the same as a
wide table.

**A very tall formula** (for example one pushed far down with `\raisebox` or a negative `\rule` depth) is cut
off at three quarters of the screen's height and scrolls up and down inside its block, in the editor, on a public
page and in presentation mode, so what follows it stays within reach.

## What becomes a formula

These turn into formula blocks, in the editor and everywhere text enters a note:

- a fenced ```` ```math ```` block, when you **paste** it, **import** a file or **send** it over the API or MCP,
  or when an **AI edit** writes it;
- a paragraph that is only `$$…$$` — on one line, or as `$$`, the lines of the formula, and `$$` on lines of
  their own, with no blank line in between — standing alone between blank lines. Indented up to three spaces
  under a list item (`- item`, a blank line, then `  $$x$$`), it becomes a formula inside that item. Typed in the
  editor, a one-line `$$…$$` paragraph becomes a formula when you press `Enter` at its end.

Spaces and tabs before a formula of one line are not kept: `  $$x$$` outside a list, a `$$` paragraph whose one
formula line is indented, or a ```` ```math ```` fence whose only line starts with spaces, gives a formula with
the source `x`. A formula of more lines keeps the spaces in front of its lines, except that when its fence or its
`$$` lines are indented (in a list item: indented past the item's text), each line loses up to that indentation.
The text area keeps what you type, so a one-line formula saved there with spaces in front loses them the next
time that part of the note is written from Markdown (an AI edit, the API or MCP, a file sent back).

Pasted HTML is read per paragraph: a `<p>` that holds only `$$…$$` becomes a formula unless it merges into
text that is already in the note. A formula split over several `<p>` elements is not recognised.

These stay as they are:

- ```` ```latex ````, ```` ```tex ```` and every other fence. A ```` ```latex ```` block is an ordinary code
  block: it is colored, not drawn, and never becomes a formula block. The language name is matched whole and
  without regard to case, as for every code block language: ```` ```Math ```` and ```` ```MATH ```` make a
  formula block too, ```` ```LaTeX ```` is a LaTeX code block, and ```` ```mathx ```` stays a plain code block.
  A ```` ```tex ```` block is not colored either: `tex` is not one of the code block languages (nor a name for LaTeX).
- `$$` inside a sentence (`so $$x$$ here`), inline `$…$`, a paragraph that is only `$x^2$`, amounts such as `$5`,
  `\(…\)` and `\[…\]`. Knotebook has no inline math.
- `$$` inside a code fence, `$$` that starts a quote, a list item or a table cell, and, in Markdown text that is
  pasted, imported or sent over the API or MCP, `$$` indented four or more spaces or with a tab, which includes a
  `$$` paragraph under a nested list item. Typed in the editor, spaces before the `$$` don't keep it as text.
- An empty `$$$$`, and a formula that contains a blank line or another `$$`.

When you paste text into a paragraph that already has text, a `$$` paragraph at the very start or the very end
of what you paste stays text, because it merges with the text around the caret. Everything else pasted is
converted.

## Copying and exporting

**Copy a formula's LaTeX** with the copy button in the block's top-right corner, after **Edit** (or **Show
source**): it puts the source, such as `\frac{a}{b}`, on the clipboard and shows **Copied** for a moment. Readers
have it too. It appears with the other buttons, when you point at the formula, and on a touch screen it is always
shown, faintly.

Exporting a note, and reading it over MCP or the API, gives each formula as a ```` ```math ```` fenced block with
the LaTeX source, and writing that back keeps the formula. A `$$` paragraph you write comes back as a ```` ```math ```` fence: same formula, different form
(see [AI editing](./ai-editing.md#markdown-round-trip)). Copying and pasting a formula inside Knotebook keeps it
a formula block.

## Presentations and search

Formulas are drawn in presentation mode too (see [Presentations](./known-limitations/presentations.md)), and on a
touch screen a formula wider or taller than its block scrolls instead of changing slides when you swipe on it.

Search looks at a formula's source: searching for text that is in a formula finds the note, and clicking the result
jumps to that block ([Search](./known-limitations/search.md)).

## For self-hosters

**KaTeX is loaded on demand.** Its script is about 260 KB and its stylesheet about 29 KB before compression,
plus the font files, which the browser fetches as formulas use them. They are downloaded only the first time a
note actually draws a formula; opening notes without formulas costs nothing extra. The text of the math block's
own menu and hints is split out the same way. A CI check (`scripts/check-bundle-size.mjs`) fails the build if
KaTeX, its stylesheet or those strings end up in the main application chunk, or if the main chunk, the note page or
the presentation imports KaTeX at load time.

**Rendering happens in the browser.** No formula is sent anywhere. KaTeX and its fonts come from your own
server; the app's `Content-Security-Policy` needed no change for them.

**A formula cannot make anything execute.** KaTeX runs with `trust` off, so `\href`, `\url` and the `\html…`
commands don't work (the command's name shows in red, and its arguments, such as a link's text, are not shown), `maxSize` caps the boxes a formula asks
for, and `maxExpand` stops macros that expand without end. `maxSize` limits only positive sizes (KaTeX lets a negative
one through), so the height of a formula block is also capped, at three quarters of the screen, and the formula scrolls
inside it. These are set in `apps/web/src/lib/katex.ts`, the only place allowed to import KaTeX.

**The fonts** are KaTeX's own, used unchanged; their license (SIL Open Font License 1.1) is in
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

**Upgrading.** Math adds a block type, so [the upgrade](./self-hosting.md#upgrading-and-rolling-back) asks open
tabs to reload and indexes existing notes for search again in the background. Rolling back removes the formulas
from any note that someone who can edit it opens, or that an MCP or API write changes, afterwards: back up the
database before upgrading, and read [the rolling-back notes](./self-hosting.md#upgrading-and-rolling-back) before you go back.
