# Compare view

The compare view shows two notes together, side by side or one above the other (#579). Each of them is a complete note page, with its own header, text and corner buttons: both can be edited, other people's changes appear in both as they are made, and each scrolls on its own. It is a way of looking at two notes and isn't saved in either of them. To put blocks next to each other inside one note, use [side-by-side columns](./columns.md); to compare two versions of the same note, use [version history](./versions.md).

## Opening it

- **Compare side by side…** in the `⋮` menu of a note's header (or its button, if you [put it in the header](header-buttons.md)) opens **Compare with…**, a list of the notes in your sidebar without the ones already open. Type in its box to narrow the list by title, and choose a note to open it as the second note. Only the first note's menu has this item; choosing a note while two are open replaces the second one.
- **Open alongside** in the `⋮` menu of a note in the sidebar opens that note as the second note, beside the note you are reading. A note that is already open, on either side, doesn't have it.

The second note's title takes the keyboard focus once it shows. The address keeps the second note as `?pane=` followed by its id, so reloading the page or opening a copied link shows the same two notes, and Back closes the second note again. When the second note in an address doesn't exist, is in the trash or isn't one you can read, **This link is invalid or the note doesn't exist.** appears and only the first note stays. The same note is never open twice: an address that names the first note again as `?pane=` shows it once.

Both items are there only in a window at least 640 pixels wide (see [On a phone](#on-a-phone)).

## Side by side or one above the other

The two notes are side by side when the area for notes is at least 812 pixels wide: 400 pixels for each note and 12 for the line between them. An open panel takes its width and a 12-pixel gap from that area (see [Panels](#panels)), and so does the sidebar where it sits beside the notes, from 1280 pixels; the sidebar that opens over the notes in a narrower window doesn't. When the area is narrower, the notes are shown one above the other, as long as it is at least 492 pixels high: 240 pixels for each note and 12 for the line. When it is lower than that too, only the first note shows. The second one stays open, hidden, and the address keeps it; it comes back as soon as there is room. While it is hidden, its row in the sidebar opens it as the only note.

The layout follows the window as you resize it, and as you open, close or resize the sidebar or a panel. Nothing is closed by it, and no width you set is changed.

## The line between the notes

Drag the line between the two notes to give one of them more room. Side by side each note keeps at least 400 pixels of width, and one above the other at least 240 pixels of height. Double-click the line to give both the same room. With the keyboard, move the focus to the line and use the arrow keys (Left and Right side by side, Up and Down one above the other), 16 pixels a press, or Home and End to give the first note its least or its most room. The share you choose is remembered in this browser, separately for side by side and for one above the other. It belongs to the place, not to the note: after a swap, the note now in the first place gets it. When the window is too small for it, the notes are shown as close to it as the minimums allow, and your share comes back when there is room.

At the start of the line (its top when the notes are side by side, its left end when they are one above the other) are two buttons, **Swap** and **Sync scrolling**.

**Swap** exchanges the two notes, so the second note moves to the first place and the first to the second, without adding a step to the browser's history. Both notes are opened again in their new places: neither keeps its scroll position, and Ctrl+Z no longer undoes what you typed before. The keyboard focus stays on the button, and an open panel moves with its note.

**Sync scrolling** keeps the two notes in step: while it is on, scrolling either note moves the other to the same share of its own length, so halfway down one note puts the other halfway down too, whatever their lengths, side by side or one above the other. Turning it on moves nothing until you next scroll. It stays on after a swap and does nothing while only the first note shows. It is off each time the compare view opens, and isn't remembered.

## Closing a note

✕ at the right end of each note's header (**Close this note**) closes that note. Closing the second note leaves the first one by itself, at its address, with the section you were linked to; closing the first leaves the second one by itself, at its own address. The keyboard focus moves to the title of the note that stays, or to its heading when you can only read it. Both add a step to the browser's history, so Back brings the closed note back.

When the first note is deleted, or you lose access to it, the second one stays by itself in the same way; when the second note is deleted or you lose access to it, the first one stays.

## Panels

Version history, comments, references and chat open in one panel at the far right, beside both notes, at every window width from 640 pixels: in the compare view a panel never floats over a note, and clicking in a note or pressing Esc doesn't close it (✕ does). There is one panel for the two notes. It belongs to the note whose button you pressed: that note has a colored line along its top edge, and the panel's header says **For** and the note's title. Pressing a button of the other note opens that note's panel in its place; typing in the other note doesn't.

The panel takes the width set for every panel. When the window leaves too little room for it, it is shown narrower, so that at least 288 pixels remain for the notes, and the width you set is kept for later.

The panel stays with its note. It moves with it on a swap, and to the first place when the first note is closed or deleted. When a link opens another note in that note's place, the panel stays open and shows the new note, as it does beside a single note. A panel that moves opens again at its start: a version being previewed goes back to the list of versions, while a comment you are writing comes along with the passage it is about, and the chat panel keeps its conversation. When the second note is hidden for lack of room, its panel is hidden with it and comes back with it.

A note too low for its corner buttons shows only the arrow button in its corner; pressing it shows that note's buttons without changing what is remembered for other notes.

## Working in two notes

- **The mouse wheel.** It scrolls the note under the pointer. In Chrome and Edge, a note that is still moving from the wheel before keeps the wheel until it stands still; click in the other note to scroll that one at once.
- **Shortcuts.** Ctrl+S (⌘S on a Mac) to save a version, Esc to end a version preview and Ctrl+Z (⌘Z) while the focus isn't in the text act on the note you last clicked or moved the keyboard focus into; the panel counts as part of its note.
- **Links.** A link in a note, or in its panel, opens its note in that note's place, and Back goes back. A link to the note open in the other place moves the focus there instead of opening it twice.
- **The sidebar.** The first note is the one highlighted. Clicking another note opens it in the first place and keeps the second; clicking the second note's row moves the focus to it. A search result in one of the two notes scrolls that note to the result.
- **Presenting.** **Present** in the first note's `⋮` or header presents it, and the compare view is back when the presentation ends. **Present** in the second note's `⋮` or header, or in its sidebar row, presents it as the only note, and it is open by itself when the presentation ends.

## On a phone

The compare view isn't offered below 640 pixels, or in a window less than 500 pixels high on a device whose main pointer is a finger, such as a phone held sideways. An address with `?pane=` opened there shows only the first note and drops the second from the address, so turning the phone or widening the window doesn't bring it back.

See [Known limitations](./known-limitations/compare-view.md).
