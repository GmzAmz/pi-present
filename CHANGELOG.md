# Changelog

## Unreleased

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
- Obsidian wikilinks in presented markdown: when the file is in a vault the
  Obsidian CLI knows, `[[links]]` are resolved with Obsidian's own resolver
  (one CLI call per present) and rendered as clickable `obsidian://` links,
  labelled by alias or as "Note > Heading". Unresolved links show as plain
  text, image embeds (`![[pic.png]]`) render as images, and note embeds
  (`![[Note]]`, `![[Note#Heading]]`, `![[Note#^block]]`) are embedded: the
  note, section or block is read in the same CLI call and shown as a box
  titled with a link to it, up to 3 levels of embeds inside embeds. Other
  embeds (bases, canvases) render as links. Frontmatter values are linked
  too. Code is left alone. Without the CLI, or outside a vault, wikilinks
  stay as written.
- Obsidian bases: presenting a `.base` file in a vault queries each of its
  views through the Obsidian CLI (`base:query`) and shows one table per
  view, titled with the view name and result count. The file-name column
  links to each note, and `[[links]]` in property values are resolved and
  linked. Too narrow for a view's columns, its rows show one per line with
  their non-empty values. Without the CLI, or outside a vault, the base's
  YAML is shown, highlighted.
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
