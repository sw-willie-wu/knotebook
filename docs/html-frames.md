# HTML frames

A note can contain an **HTML frame**: a block that shows a piece of HTML, CSS or SVG inside the note, for example
a styled card, a small chart drawn as SVG, or a layout that a note's normal blocks cannot make. A frame is stored as
its **source text**, not as an image, so it stays editable, searchable and readable by agents, and it is shown in a
sandbox that keeps it apart from the rest of the page.

A frame is **static** until a reader runs it: it is drawn, but scripts in it do not run. If the source has something
that looks executable, the block offers **Run** where the site allows scripts and says **Scripts off** where it does not
(see [What a reader sees](#what-a-reader-sees) and [Running scripts](#running-scripts)).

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
edit the note see the bar. An agent can ask for a height in the source ([Height in the source](#height-in-the-source)).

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

## Colors and the dark theme

A frame takes the theme that the reader has chosen in Knotebook, not the one of the operating system. It follows a change
of theme at once, without loading again, and a running frame keeps running.

- **No colors set**: the frame is transparent, so the note's own background shows through, and text, links and form
  controls have the browser's default colors for that theme: dark text in the light theme, light text in the dark one.
- **Set `color` and `background` together, or neither.** Knotebook doesn't adjust colors. A card with a light
  `background` and no `color` gets light text in the dark theme and can't be read, and dark text with no `background` is
  lost on a dark note.
- **For a version of your own for each theme**, use `@media (prefers-color-scheme: dark)`. It answers for the reader's
  Knotebook theme.
- **To keep one look in both themes**, set `color-scheme` on the page, for example `<style>:root { color-scheme: light }</style>`:
  the frame then has the browser's white background and dark text everywhere. What the source says about `color-scheme`,
  in CSS or in a `<meta name="color-scheme">`, comes before what Knotebook sets.
- **In a script**, find your own `<style>` by an `id`: the first one in a running frame can be the one Knotebook adds.

For example, a card that is readable in both themes:

~~~~html
<style>
  .card { color: #1c1917; background: #eef2ff; padding: 1em; border-radius: 8px }
  @media (prefers-color-scheme: dark) { .card { color: #e7e5e4; background: #1e2a4a } }
</style>
<div class="card">Hello</div>
~~~~

This is the same in the editor, read-only views, public pages, version previews and presentations. A
[standalone HTML export](#copying-and-exporting) has no Knotebook theme: the file, and the frames in it, follow the
reader's browser or operating system. Browser differences are in
[HTML frames](./known-limitations/html-frames.md).

## What a reader sees

The frame is drawn in a sandbox where the block is, at the height stored with the block. A frame is
loaded when it comes within about 600 px of the visible part of the page, and stays loaded after that.

- **Scripts off.** When the source looks like it holds something executable (a `<script` tag, an event handler
  attribute such as `onclick=`, `javascript:`, or `srcdoc`) and **Run** isn't offered on the page you are looking at, the
  block shows a **Scripts off** label among its buttons (**不執行程式** in Traditional Chinese). It only says that scripts
  do not run here; [Running scripts](#running-scripts) says where **Run** is offered. It is a plain text search of the
  source, so it can appear when the source only mentions one of these words, and it can miss executable code that is
  written in an unusual way. **Run** is offered by the same search, so a frame that the search misses shows neither the
  label nor **Run**, and its scripts do not run. Do not use the label to decide whether a frame is safe: scripts in a
  frame that has not been run are refused by the host page's policy (see [For self-hosters](#for-self-hosters)),
  whether or not the label shows.
- **A frame that loads its own page again** (for example through a link to its own address) is stopped. The block says
  so and offers **Show again**. Links to other addresses don't open; see
  [HTML frames](./known-limitations/html-frames.md).
- **A frame that can't be loaded** shows **This frame couldn't be loaded.** and **Show again**. This happens when the
  page that hosts frames doesn't answer within 10 seconds, or when a reverse proxy has removed its security policy (see
  [For self-hosters](#for-self-hosters)).
- **Read-only views**, such as a public link, draw the frame the same way and offer **Show source**.

## Running scripts

A frame never runs scripts because its note was opened. A reader starts them, one frame at a time, and only where the
site allows it ([Who can run scripts](#who-can-run-scripts)).

**Run.** When the source looks like it holds something executable (the same search as for the **Scripts off** label),
a frame that is shown has a **▶ Run** button among its buttons (**執行** in Traditional Chinese), if the site's setting
allows scripts on the page you are looking at. A frame that is being edited, is over the size limit or has not been
shown yet has no **Run**. Pressing **Run** first asks the server for the site's current setting, and the scripts start
only if it still allows them.

**Stop.** While the scripts run, the button reads **■ Stop** (**停止**). It puts the frame back as the static frame it
was, with **Run** again.

**A run is not remembered.** Reloading the page, opening the note again, another browser tab and another person's view
all show the frame static. A run also ends, and does not start again by itself, when:

- the frame's source changes, whether you or someone else changed it: press **Run** again to run the new source;
- you open the source with **Edit** (**Show source** if you can only read the note);
- the note moves the frame, for example when you drag it: it comes back as a static frame with **Run**;
- the site's setting changes to one that doesn't allow scripts on this page, as soon as the page reads it again;
- the frame loads its own page again (for example through a link to its own address): it is stopped and offers
  **Show again**.

Switching the interface language is different: it restarts a running frame, so its scripts begin again from the
start.

**Where Run is not offered.** A frame whose source looks executable shows **Scripts off** instead of **Run** in:

- the preview of an earlier version in the version history, and a note in the trash;
- a public page, unless the site's setting is **Visitors of public pages can run them too**. A signed-in person who
  opens a public page counts as a visitor there;
- every page, when the setting is **Never run**.

There is no **Run** either while the page has not yet read the site's setting, or when it could not read it.

**When the site has turned scripts off.** If the server answers a request to run a frame with the static page, the
block shows **Scripts are turned off on this site.** among its buttons in place of **Run**, and the frame stays static.
It happens when a site admin has just chosen **Never run**, and also when the server could not read the setting at that
moment. Reload the page to try again.

**Presentations.** A frame in a slide has the same **Run** and **Stop**, and the same rule for where they appear; a
presentation opened from a public link follows the public page rule. **Run** works only on the slide that is showing:
leaving the slide, closing the presentation, or the slide being rebuilt after an edit stops the frame. In the overview
(`O`), a click on a slide only goes to that slide. Frames start static whenever a presentation opens, and a frame that
is running in the note keeps running behind the open presentation.

### What a running frame can do

A frame that has not been run cannot run scripts. A running frame stays in the sandbox described under
[For self-hosters](#for-self-hosters). In the browsers tested:

- It can't read the note, the app's cookies or storage, or anything the app's API returns.
- Its ordinary web requests (fetch, XHR, WebSocket, EventSource, beacons, images, CSS images, pop-ups and form
  submissions) were blocked in Chromium, Firefox and WebKit, and links and forms inside it go nowhere.
- That does not make a running frame unable to send data out. In Chromium it can, through WebRTC and through prerender
  links, and a frame it creates opens a connection to another host. So whatever you type into a running frame can reach
  a server that the frame's author chose, which also learns your network address.
- In Chromium, when you have allowed notifications for the site, a running frame can show a notification that looks
  as if it comes from the site. A frame that has not been run can't.

The entries are in [HTML frames](./known-limitations/html-frames.md), with what else a running frame can do to the
page it is on.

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
fence is read back. The size limit above applies to every write of a fence. See [AI editing](./ai-editing.md#markdown-round-trip).

### Height in the source

The fence itself carries no height, so a frame that is written as a fence says how high it should be in a comment at the very start
of its source:

~~~~
```frame
<!-- height: 500 -->
<div>Hello</div>
```
~~~~

The number is in pixels (`500px` works too); one below 80 or above 2000 becomes 80 or 2000. Anything else, such as
`height: tall` or a comment that isn't first, is an ordinary comment and has no effect. The comment is read when a fence
turns into a frame: written over the API or MCP, sent back in a file, pasted, or in the result of an AI action. Typing it in the
source editor doesn't change the height of the frame you are editing, and dragging the bar doesn't change the comment.

When a write replaces frames that are already in the note, each frame's height is the first of these that applies:

1. A frame with the same source as one of the frames being replaced keeps that frame's height, whatever its comment says.
2. A frame whose source changed, and whose comment asks for the same height as the comment of a frame being replaced,
   keeps that frame's height. So a height you dragged stays when an agent edits the rest of the source.
3. A frame with a height comment gets that height.
4. A changed frame without a height comment keeps the height of the frame in the same place: the frames that rules 1 and 2
   leave over are paired in the order they have in the note. This also holds when the comment was taken out. It applies only
   when as many frames are left over on both sides, that is, when none was added or removed among them.
5. Any other frame gets the default height of 320 px.

Restoring a version brings back the heights that version had.

The copy button on a frame puts its HTML source on the clipboard.

**Standalone HTML export.** In a note exported as standalone HTML, every frame starts static (`sandbox=""`), just as in the app. When the site's **Scripts in HTML frames** setting at the time of the export is **Signed-in members can run them** or **Visitors of public pages can run them too**, any frame whose source looks executable gets a **▶ Run** button that swaps in a running iframe (`sandbox="allow-scripts"`) and **■ Stop** to return to the static frame; when the setting is **Never run**, no button is included. Because a standalone file cannot tell who is signed in, anyone who receives a file exported under **Signed-in members can run them** can press **Run**, and changing the site setting afterwards does not affect files that were already exported.

## Presentations and search

**Search.** A frame's source text is searched like the source of a diagram or a formula: the sidebar, the API and MCP
find a note by what is inside a frame, and a result shows the matching source as plain text. Find in a note looks
in it too. After an upgrade, notes are indexed again in the background (see
[Search](./known-limitations/search.md)).

**Presentations.** A frame is shown in a slide as a static frame, on presentations opened from the app and from public
links, and can be run there ([Running scripts](#running-scripts)). Every frame in a presentation is loaded when the
presentation opens ([Presentations](./known-limitations/presentations.md)).

## For self-hosters

**What a frame can reach.** Each frame is an `<iframe>` with `sandbox="allow-scripts"` and no other sandbox
permission, so it can't read the app's cookies, local storage or notes, or what the app's API returns, and can't open
windows, submit forms or load another page in place of the note, except that in Firefox and WebKit a running frame can
send the note page back in history (see [HTML frames](./known-limitations/html-frames.md)). `allow` is empty (no camera, location or other browser features) and the referrer is
not sent. A running frame is held by the same sandbox; that does not cut it off from the network (see
[What a running frame can do](#what-a-running-frame-can-do)).

**A separate page hosts the frame.** The iframe loads `/frame-host`, a fixed page that Knotebook serves with its own
`Content-Security-Policy`: nothing may be loaded from anywhere (`default-src 'none'`), styles may be inline, images and
media only as `data:` or `blob:` URLs, fonts only as `data:` URLs, no forms, and no page but Knotebook itself may
embed it. For a frame that has not been run, the page runs one built-in script, and the policy allows that script and no
other, so a script written in a frame's source is refused by the browser. The note's page never reads the source as
HTML: it sends the text to the frame by `postMessage` once the host page reports that it is ready, and the host page
parses it into an inert document. In that step it removes `iframe`, `frame`, `frameset`, `object`, `embed`,
`fencedframe`, `portal`, `noscript`, `link` and `meta http-equiv` elements.

**The run page.** A frame that is being run loads `/frame-host?mode=run` instead. Its policy is the same except that
scripts are allowed (`script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'`); it still allows nothing to be
loaded from anywhere (`default-src 'none'`), no forms, and no framing but by Knotebook itself. The source is written
into the page as it is, without removing any element. The server serves the run page only when the request's `mode`
parameter is `run` (once, in lower case) and the setting is **Signed-in members can run them** or **Visitors of public pages can run them too**;
every other request, a run request under **Never run**, and a run request while the server can't read the setting get
the static page. The server does not check who is asking: under **Signed-in members can run them**, it is the app's
pages that don't offer **Run** on a public page.

**The page checks its own protection.** Before it shows anything, the host page tries to run an inline script and to
fetch a `data:` address. If either works, its policy is not in force (for example a proxy removed it), and the frame
shows **This frame couldn't be loaded.** instead of the source. The run page makes only the second check, because its
policy allows inline scripts. The browser's console logs a few Content Security
Policy errors for each frame as it loads: these are that check being refused, and are expected.

**Proxy settings matter.** The app's own policy lists `/frame-host` and the upload paths in `frame-src`, with the
origin written out. See [Self-hosting](./self-hosting.md#content-security-policy) for what a reverse proxy must and
must not do.

**What this does not promise.** The sandbox is what keeps a frame from the rest of the app, and it is a browser
feature: it is as strong as the browser's. Like an image in a note, a frame may still make a reader's browser send a
request to another address, a running frame can send data out in Chromium, and some behaviours differ by browser.
These and the rest are listed in [HTML frames](./known-limitations/html-frames.md).

### Who can run scripts

A site admin chooses under **Site admin → Content**, in the group **HTML frames**, **Scripts in HTML frames**. A choice
is saved as soon as it is selected.

| Setting | Who can press **Run** |
|---|---|
| **Never run** | No one. Frames show HTML, CSS and SVG only. |
| **Signed-in members can run them** (the default, also for a site that is upgraded) | A signed-in person who opens a note in the app. A public page has no **Run**. |
| **Visitors of public pages can run them too** | The same people, and anyone who opens a public page, signed in or not. |

What the choice means:

- Scripts in a frame are written by whoever can edit the note, and they run in the browser of whoever presses **Run**.
  Under **Signed-in members can run them**, that is every member who can read the note. On a site whose members don't
  all trust each other, anyone who can edit a note can put scripts in front of its readers; they start only when a
  reader presses **Run**, and what they can do is listed under
  [What a running frame can do](#what-a-running-frame-can-do).
- **Never run** takes all of that away for every run after the change (frames already running in an open tab: see
  below), since no frame runs a script. A frame that has not been run still behaves as
  described in [HTML frames](./known-limitations/html-frames.md).
- A public page can run scripts only under **Visitors of public pages can run them too**, so choose it only if frames on
  public pages need to run their scripts. A visitor needs no account.

The setting is stored in `site_settings` (migration 0064). The web app reads it from the `frameScripts` field of
`GET /api/auth/config`, which needs no sign-in, and the server reads it each time the run page is requested. Admins can
read and change it with `GET` and `PATCH /api/admin/content-settings` ([API](./api.md)). A change applies to the next
run at once. A frame that is already running in an open tab stops when that tab is shown again or reloaded.

