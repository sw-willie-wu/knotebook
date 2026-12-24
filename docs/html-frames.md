# HTML frames

A note can contain an **HTML frame**: a block that shows a piece of HTML, CSS or SVG inside the note, for example
a styled card, a small chart drawn as SVG, or a layout that a note's normal blocks cannot make. A frame is stored as
its **source text**, not as an image, so it stays editable, searchable and readable by agents, and it is shown in a
sandbox that keeps it apart from the rest of the page.

In this version a frame is **static**: it is drawn, but scripts in it do not run. If the source has something that
looks executable, the frame says **Scripts off** (see [What a reader sees](#what-a-reader-sees)).

## Using HTML frames

**Insert one** with the slash menu: type `/frame` (`/html`, `/iframe`, `/embed`, `/animation` and `/動畫` also find
it) and pick **HTML frame** (**HTML 區塊** in Traditional Chinese). You get a block with its source open for typing.
The menu item is not offered inside a table cell.

**Type a fence.** In an empty paragraph, type ```` ```frame ```` and press `Enter` or `Space`. The paragraph turns into
a frame with its source open, the same way typing ```` ```mermaid ```` makes a [diagram](./diagrams.md).

**Paste** a fenced ```` ```frame ```` code block and it becomes a frame, the same way a pasted ```` ```mermaid ```` block
becomes a diagram.

**Edit** with the **Edit** button in the block's top-right corner (it appears when you point at the block, or focus
it, and is always shown, faintly, on a touch screen): the frame turns into a plain text area with the source.
`Enter` inserts a newline. Press `Esc`, or click somewhere else, to show the frame again. An empty frame shows
**Click to add HTML**. If you can only read the note, the same button is labelled **Show source** and the text area
is read-only. The copy button next to it puts the source on the clipboard, not a picture.

**Resize** by dragging the bar under the frame, or by focusing it and pressing the up and down arrow keys, which
change the height in steps of 16 px. The height is between 80 and 2000 px and starts at 320 px. Only people who can
edit the note see the bar.

**Size limit.** The source of one frame can be at most **128 KB** (131,072 bytes). Over that:

- in the source editor, the text area stays open with a message that says how large the source is, and it can't be
  saved until it is shortened. From 80% of the limit it shows how much of the limit is used;
- a pasted ```` ```frame ```` block over the limit stays an ordinary code block holding the source, so nothing is lost;
- an [AI action](./ai.md) whose result contains such a frame is rejected, and nothing in the note changes;
- writing one over the API or MCP is refused, and nothing is written ([AI editing](./ai-editing.md#markdown-round-trip));
- a frame that is over the limit, however it got into the note, is not shown in the editor: the block says it is over the limit.
  Open its source to shorten it.

A frame can't load scripts, styles, images or fonts from other addresses. Put styles in a `<style>` element or a
`style` attribute, and put images in as `data:` URLs.

## What a reader sees

The frame is drawn in a sandbox where the block is, at the height stored with the block. A frame is
loaded when it comes within about 600 px of the visible part of the page, and stays loaded after that.

- **Scripts off.** When the source looks like it holds something executable (a `<script` tag, an event handler
  attribute such as `onclick=`, `javascript:`, or `srcdoc`), the block shows a **Scripts off** label among its buttons (**不執行程式** in
  Traditional Chinese). It only says that scripts do not run here. It is a plain text search of the source, so it can
  appear when the source only mentions one of these words, and it can miss executable code that is written in an
  unusual way. Do not use it to decide whether a frame is safe: scripts are refused by the host page's policy (see
  [For self-hosters](#for-self-hosters)), whether or not the label shows.
- **A frame that loads its own page again** (for example through a link to its own address) is stopped. The block says
  so and offers **Show again**. Links to other addresses don't open; see
  [HTML frames](./known-limitations/html-frames.md).
- **A frame that can't be loaded** shows **This frame couldn't be loaded.** and **Show again**. This happens when the
  page that hosts frames doesn't answer within 10 seconds, or when a reverse proxy has removed its security policy (see
  [For self-hosters](#for-self-hosters)).
- **Read-only views**, such as a public link, draw the frame the same way and offer **Show source**.

## Running scripts

This version does not run scripts in a frame.

## Copying and exporting

A frame is written as a fenced block with the language `frame`, the way a diagram is written as ```` ```mermaid ````:

~~~~
```frame
<div style="padding:1em;border:1px solid #888">Hello</div>
```
~~~~

Exporting a note, and reading it over the API or MCP, gives that fence, so agents can read and write frames. Writing a ```` ```frame ````
fence restores a real frame block. The round trip is not byte for byte: a carriage return (`\r`,
or `\r\n`) in the source becomes a line feed, and one line feed at the very end of the source is dropped when the
fence is read back. The size limit above applies to every write of a fence. The fence carries no height: a frame an agent
writes as a fence that is new, or whose source it changes, gets the default height of 320 px, and a frame it leaves as it was keeps its
height. See [AI editing](./ai-editing.md#markdown-round-trip).

The copy button on a frame puts its HTML source on the clipboard.

## Presentations and search

**Search.** A frame's source text is searched like the source of a diagram or a formula: the sidebar, the API and MCP
find a note by what is inside a frame, and a result shows the matching source as plain text. Find in a note looks
in it too. After an upgrade, notes are indexed again in the background (see
[Search](./known-limitations/search.md)).

**Presentations.** A frame is shown in a slide as a static frame, on presentations opened from the app and from public
links. Every frame in a presentation is loaded when the presentation opens
([Presentations](./known-limitations/presentations.md)).

## For self-hosters

**What a frame can reach.** Each frame is an `<iframe>` with `sandbox="allow-scripts"` and no other sandbox
permission, so it has no access to the app's cookies, local storage, notes or API, and can't open windows, submit
forms or navigate the page. `allow` is empty (no camera, location or other browser features) and the referrer is
not sent.

**A separate page hosts the frame.** The iframe loads `/frame-host`, a fixed page that Knotebook serves with its own
`Content-Security-Policy`: nothing may be loaded from anywhere (`default-src 'none'`), styles may be inline, images and
media only as `data:` or `blob:` URLs, fonts only as `data:` URLs, no forms, and no page but Knotebook itself may
embed it. The page runs one built-in script, and the policy allows that script and no other, so a script written in a
frame's source is refused by the browser. The note's page never reads the source as HTML: it sends the text to the
frame by `postMessage` once the host page reports that it is ready, and the host page parses it into an inert document.
In that step it removes `iframe`, `frame`, `frameset`, `object`, `embed`, `fencedframe`, `portal`, `noscript`, `link` and
`meta http-equiv` elements.

**The page checks its own protection.** Before it shows anything, the host page tries to run an inline script and to
fetch a `data:` address. If either works, its policy is not in force (for example a proxy removed it), and the frame
shows **This frame couldn't be loaded.** instead of the source. The browser's console logs a few Content Security
Policy errors for each frame as it loads: these are that check being refused, and are expected.

**Proxy settings matter.** The app's own policy lists `/frame-host` and the upload paths in `frame-src`, with the
origin written out. See [Self-hosting](./self-hosting.md#content-security-policy) for what a reverse proxy must and
must not do.

**What this does not promise.** The sandbox is what keeps a frame from the rest of the app, and it is a browser
feature: it is as strong as the browser's. Like an image in a note, a frame may still make a reader's browser send a
request to another address, and some behaviours differ by browser. These and the rest are listed in
[HTML frames](./known-limitations/html-frames.md).
