# Changelog

## Unreleased

- Presented markdown with a leading YAML frontmatter block renders the
  frontmatter as a Key | Value table above the body. Lists of scalars are
  joined with commas, nested values shown as inline JSON. Frontmatter that
  isn't a valid YAML mapping is left as-is.
- Presented content gets a bold filename heading (a URL's last path segment,
  or its host), OSC 8-linked to the file or URL so terminals with hyperlink
  support can open it with a click. Fallback alt text is linked the same way.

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
