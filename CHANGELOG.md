# Changelog

## 1.0.0

The first stable release. Nothing changes from 0.6.5: the version says the editor is ready for everyday use. Writing in three modes, tables, images, math and diagrams, link checking, the outline, and export to HTML, PDF, formatted text and email are all in place, and later 1.x releases will not break how documents or settings work.

## 0.6.5

- Security: updated the bundled Mermaid (12.4.1, with DOMPurify 3.5.1), KaTeX (0.19.1) and CodeMirror to their latest versions, which include fixes for published DOMPurify advisories.

## 0.6.4

- **Copy Image** on the right-click menu of a picture in the editor: copies it as an image, ready to paste into a mail, a document, a chat or an image editor.
- **Copy as Formatted Text** now carries the document's local images. Word, Google Docs and desktop mail apps keep them; web mail may drop them. Drawings and pictures in formats other apps may not read (SVG, WebP, AVIF) go as PNG. Email Document still leaves local images out.

## 0.6.3

- **Copy as Formatted Text** in the Export menu: the same copy as Email Document, without opening the mail app, for pasting into a mail, a document or a chat.
- Fixed: typing in a tall table, one with long cells, could make the view jump away and send the next keys into the text below the table instead of the cell.

## 0.6.2

- Code blocks and raw mode follow your `editor.tokenColorCustomizations`: the shorthands (`comments`, `strings`, `keywords`, `numbers`, `types`, `functions`), `textMateRules`, and sections for a theme such as `"[Monokai]"`. Colours and font styles both apply.

## 0.6.1

- Fixed: undo straight after typing did nothing until you paused. `Cmd`/`Ctrl+Z` now undoes what you just typed, and shortcuts keep working when focus is on the toolbar or outline.
- The paragraph style drop-down is drawn in your theme's colours instead of the system's.
- The selected mode in the mode switch is easier to read in every theme.
- The outline's arrow tab is replaced by a divider you drag to resize it, or drag to the edge to close it. Its width is remembered.

## 0.6.0

- Outline panel inside the editor: docked on the right, collapsed by default, and remembered once you open it. It highlights where you are, has a heading filter, and jumps on click. Toggle it with the toolbar button or `Alt+O`.
- GitHub-style alerts: `> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` and `[!CAUTION]` render as tinted boxes with GitHub's icon and a coloured title, in the editor, in exports and in emails.
- Colours follow your VS Code theme: code highlighting, alerts and high-contrast outlines now come from the theme wherever VS Code shares them.
- The toolbar wraps onto a second row in narrow editors instead of overlapping.
- Fixed: code inside a block quote showed `> ` at the start of its lines.

## 0.5.1

- Selected text now uses the normal system highlight, so a selection is always visible.
- A new find bar, shaped like VS Code's: it shows "3 of 12", highlights every match in the theme's find colours, and has match case, whole word, regular expression and replace. `Cmd`/`Ctrl+F` opens it with the selected text, `Enter` and `Shift+Enter` move between matches.

## 0.5.0

- Export is now reachable from an Export button in the toolbar, the Explorer right-click menu and the Command Palette for any Markdown file, and always reports what it did.
- Export as PDF writes the PDF in one step, using an installed Chrome, Edge, Chromium or Brave. Without one, the command is not offered. The print-from-browser route is gone.
- Exported HTML and PDF now contain Mermaid diagrams as drawn images and math typeset with KaTeX. Exported files contain no scripts.
- Email Document: copies the document as formatted text and opens a new email to paste it into.
- Removed the `seamlessMarkdown.export.mermaidFromCdn` setting.
- A shorter README, with developer notes moved to CONTRIBUTING.md.

## 0.4.0

- Broken link checking: links to missing files, headings and reference definitions are underlined and listed in the Problems panel, with a quick fix for mistyped heading links. Nothing is fetched from the network. Turn it off with `seamlessMarkdown.checkLinks`.
- Export as HTML: one self-contained file with embedded styles and images, math, footnotes and alerts.
- Export as PDF: through an installed Chrome or Edge when there is one, otherwise through the browser's print dialog.
- Wiki links and a Backlinks panel, behind `seamlessMarkdown.wikiLinks` (off by default): `[[Note]]`, `[[Note|text]]` and `[[Note#Heading]]`, with completion and a prompt to create a missing note.
- Heading links for repeated headings now number the way GitHub does when a heading already ends in a number.

## 0.3.0

- Footnotes: `[^1]` references render as numbers, and Cmd/Ctrl+click jumps to the definition.
- Image resizing: drag the corner of an image to set its width.
- Full preview can now edit inline math and the target of reference-style links in the popover.
- Rich-text paste: content copied from web pages, Google Docs or Word is pasted as Markdown. Turn it off with `seamlessMarkdown.pasteRichText`.
- Tables: sort by column, duplicate and clear rows, a right-click menu, copy as Markdown or TSV, and a width cap for long cells.
- Table of contents: insert with a command or `/toc`, and it is kept up to date on save.
- Spell check setting, `seamlessMarkdown.spellCheck`, off by default.
- Lone `<img>` tags now render like Markdown images, with the tag hidden until the cursor is on it.
- Copied Excel cells now paste as a table instead of a picture.

## 0.2.0

- Math: inline `$…$` and `$$` blocks, drawn with KaTeX.
- Mermaid diagrams, drawn in place of their code block.
- A Markdown Outline panel in the Explorer.
- Copy as HTML, for the selection or the whole document.
- A `seamlessMarkdown.customCss` setting.
- The editor now allows inline styles in its content security policy, which KaTeX and Mermaid need. Scripts remain restricted.

## 0.1.1

- Added an icon and screenshots to the listing.
- Table delete buttons are labelled, with shortcuts for deleting a row or column.

## 0.1.0

First version.

- Three modes for Markdown files: raw, half preview and full preview.
- Formatting commands, toolbar and shortcuts.
- Editable tables with row and column insert, delete, move and alignment.
- Inline images, with paste and drop saved next to the document.
- Slash menu, smart paste, task checkboxes, GitHub alerts, code block copy button, heading folding, find and replace, go to heading, word count.
