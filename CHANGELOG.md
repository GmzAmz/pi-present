# Changelog

## Unreleased

- Obsidian wikilinks and base file-name cells render as clickable links
  without the `obsidian://` URL printed after the label: presented
  markdown's theme now resolves `obsidian:` URIs too, as pi does for
  http/file links.
- present takes `content` (text) or `image` (an image block or base64 `data:`
  URL) instead of `uri`, so codemode scripts can show the user what they
  assembled without writing a file. Content renders as markdown, or by the
  extension of `name` (`.csv` as a table, `.json` highlighted); `name` is an
  unlinked heading, and `baseDir` resolves relative image citations. Passing
  more than one source, or none, fails the call.
- Presented markdown with a leading YAML frontmatter block renders the
  frontmatter as a Key | Value table above the body. Lists of scalars are
  joined with commas, nested values shown as inline JSON. Frontmatter that
  isn't a valid YAML mapping is left as-is.
- Presented content gets a bold filename heading (a URL's last path segment,
  or its host), OSC 8-linked to the file or URL so terminals with hyperlink
  support can open it with a click. Fallback alt text is linked the same way.
- CSV and TSV files render as tables (first row as header). The delimiter is
  sniffed (comma, semicolon or tab); quoted fields, embedded newlines, CRLF
  and a BOM are handled, and short rows are padded. Shows the first 100 rows.
  When the terminal is too narrow for every column to fit its longest word,
  the raw text is shown instead of a table that breaks words mid-cell.
- Frontmatter and CSV cells are escaped so values show literally instead of
  turning into emphasis, links or math.
- Obsidian support through a render-context request on `pi.events`
  (`obsidian-codemode:render-context`), answered by an Obsidian extension
  such as pi-obsidian-codemode in one call per present. present doesn't talk
  to Obsidian itself; without a responder, or outside an open vault, notes
  render as plain markdown. The items below need it.
- Obsidian wikilinks in presented markdown: `[[links]]` are resolved with
  Obsidian's own resolver and rendered as clickable `obsidian://` links,
  labelled by alias or as "Note > Heading". Unresolved links show as plain
  text, image embeds (`![[pic.png]]`) render as images, and note embeds
  (`![[Note]]`, `![[Note#Heading]]`, `![[Note#^block]]`) are embedded: the
  note, section or block is shown as a box titled with a link to it, up to
  3 levels of embeds inside embeds. Base embeds (`![[Tasks.base]]`,
  `![[Tasks.base#View]]`) show the base's tables in the same box; other
  embeds (canvases) render as links. Frontmatter values are linked too. Code
  is left alone.
- Obsidian bases: presenting a `.base` file shows one table per view, titled
  with the view name and result count, columns named as in Obsidian. The
  file-name column links to each note, link values link to theirs, and dates,
  durations and lists show as Obsidian prints them. Too narrow for a view's
  columns, its rows show one per line with their non-empty values. Without
  query results the base's YAML is shown, highlighted, under the query error
  if there was one.
- Obsidian query blocks: ` ```dataview ` blocks show Dataview's results and
  ` ```base ` blocks show their views as tables, both evaluated with the
  note as `this`, also inside callouts and embedded notes. A failed query
  shows its error.
- Dataview inline fields: `[key:: value]` shows as the key and the value side
  by side on two shades of the message background, `(key:: value)` as the
  value alone, like Dataview's reading view. Date values are formatted as
  Dataview shows them: the vault's `defaultDateFormat` or
  `defaultDateTimeFormat`, in local time.
- Obsidian tags: in a vault, `#tags` in the text, the `tags` frontmatter
  property and base tag columns render like Obsidian's default tag style,
  accent-colored on a faint accent tint, one pill per tag (nested tags
  included). In terminals with hyperlinks each opens Obsidian's search for
  `tag:#name`. Number-only `#123` isn't a tag, and code is left alone. Only when Dataview is on and set to
  prettify inline fields.
- Obsidian callouts (`> [!type] Title`) in presented markdown render as
  boxes: `╭─ <icon> <title> ───╮` over the body, closed below, the border
  colored by callout type (success, warning, error, accent, muted) with a
  single-width icon per type and its aliases. Foldable callouts show their
  body, marked ▸ (folded by default) or ▾. Bodies are parsed again, so
  nested callouts nest as boxes; titles render inline markdown and links.
  Note embeds use the same box, titled ↳ with a link to the embedded note.

## 0.3.0 - 2026-12-06

- `present` tool: pulls a file or URL (`uri` param), sniffs the mime type, and
  renders inline in the transcript as a custom session entry excluded from the
  model context. Images render via the terminal graphics protocol (converted
  to PNG on Kitty terminals); text/code as syntax-highlighted lines; markdown
  as rendered markdown.
- Presented markdown expands `![alt](path)` citations into real Image
  components; relative paths resolve against the presented file's directory.
  Unresolvable citations stay literal text.
- When rendering isn't possible (terminal without graphics support, failed
  pull, text too large), falls back to a clickable OSC 8 URI and shows the
  `title` as alt text, <img>-style.
- Rendered content carries the `customMessageBg` background.
