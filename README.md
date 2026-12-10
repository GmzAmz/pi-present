# pi-present

![preview](./assets/preview.png)

> Let your agent show you something — without bloating the context.

Let the user read, the model doesn't pay.

Long coding sessions burn context on content the *user* needs to see: a
screenshot, a log dump, a generated diagram. `pi-present` surfaces that
content in the terminal while the model only ever receives a short text
reference — the bytes never enter the conversation.

Two surfaces, one purpose:

1. **The `present` tool** — point the model at a file or URL; it pulls the
   content, sniffs its mime type, and appends a custom session entry that
   the transcript renders inline, flowing with the messages: images through
   the graphics protocol (converted to PNG on Kitty terminals), text/code as
   syntax-highlighted lines, markdown as rendered markdown. Custom entries
   are excluded from the model context, so the pulled content never enters
   the conversation. It can also take the content itself instead of a file
   or URL (see [Present without a file](#present-without-a-file)).
2. **Citations inside presented markdown** — `![alt](path)` in a presented
   file (e.g. a README) is expanded into a real `Image` component, so the
   terminal draws it and reserves its height natively. Relative paths
   resolve against the presented file's directory. Citations in normal
   messages stay as alt text.

YAML frontmatter at the top of a presented markdown file is shown as a
Key | Value table instead of raw `---` lines.

Each presented item starts with its filename as a heading, linked (OSC 8) to
the file or URL, so in terminals that support hyperlinks you can click it to
open the source.

CSV and TSV files render as tables, first row as the header (up to 100 rows).
If the terminal is too narrow for the columns, the raw text is shown instead.

Notes in an Obsidian vault render the way Obsidian shows them when an
Obsidian extension answers present's render-context request on `pi.events`
(channel `obsidian-codemode:render-context`, answered by pi-obsidian-codemode,
whose README documents the request). present doesn't talk to Obsidian
itself. With that extension installed and the vault open in Obsidian:

- Wikilinks (`[[Note]]`, `[[Note#Heading|alias]]`) become clickable
  `obsidian://` links, image embeds (`![[pic.png]]`) render inline, and note
  embeds (`![[Note#Heading]]`) show the embedded note or section in a box.
- ` ```dataview ` blocks show their results, and ` ```base ` blocks and
  base embeds (`![[Tasks.base]]`) show their views as tables, evaluated with
  the note as `this`.
- Presenting a `.base` file shows each of its views as a table, with notes
  linked.
- Dataview inline fields (`[key:: value]`, `(key:: value)`) show as in reading
  view, dates in the vault's Dataview date formats.
- `#tags` (in the text, the `tags` property and base tag columns) show as tag
  pills that open Obsidian's search for the tag.

Without it, or outside a vault, wikilinks and query blocks stay as written and
a `.base` file shows its YAML.

Obsidian callouts in a presented note render as boxes titled with an icon
and the callout title, colored by type; nested callouts and embedded notes
nest as boxes too.

When rendering isn't possible — a terminal without graphics support, a
failed pull, text larger than 200 KB — the tool falls back to a clickable
`file://` / `https://` URI (OSC 8 hyperlink) you can open yourself.

## Install

```bash
pi install npm:pi-present
# or from a local checkout
pi install ./pi-present
```

## Use

- Ask the model to "present the image at …" or "present https://…".
- Present a markdown file whose `![alt](path)` citations point at images the
  terminal can draw (Kitty, Ghostty, WezTerm, Warp, iTerm2…) to see them
  inline.

## Present without a file

Pass `content` (text) or `image` instead of `uri` to show something that
isn't in a file. This is mostly for codemode scripts: a script can show the
user what it assembled from other tools' results without writing a temp file
and without returning it to the model.

```js
// a table built from another tool's output
const { output } = await tools.bash({ command: "git log -20 --format='%h%x09%an%x09%s'" });
await tools.present({ content: "commit\tauthor\tsubject\n" + output, name: "Recent commits.tsv" });

// an image from an image model, shown to the user but not the model
const result = await models.generateImages(painter, { input: [{ type: "text", text: "a fox" }] });
await tools.present({ image: result.output.find((b) => b.type === "image"), name: "fox.png" });
```

- `content` renders as markdown, unless `name` has another extension:
  `name: "goals.csv"` shows a table, `name: "out.json"` highlighted JSON.
  Frontmatter, callouts and image citations work as in files; relative
  `![](path)` citations resolve against `baseDir` (default: the working
  directory).
- `image` is an image block `{ data, mimeType }` (what `models.generateImages()`,
  `tools.read()` on an image and MCP tools return) or a base64 `data:` URL. The
  type is sniffed from the bytes.
- `name` is the heading (not linked); without one there is no heading.
- Pass exactly one of `uri`, `content` and `image`; anything else, or an image
  that isn't PNG, JPEG, GIF, WebP or BMP, makes the call fail.
- When it can't be rendered (text over 200 KB, a terminal without graphics)
  there is no URI to fall back to, so only the tool result says so.

## Limits

- Content passed inline gets no Obsidian render context: `[[links]]` and
  query blocks in it stay as written, since the render context is computed
  for a file in a vault.
- The inline-citation transformer is synchronous, so it only renders local
  files (no URL fetching) and, on Kitty terminals, PNG only.
- Text over 200 KB falls back to the URI instead of flooding the transcript.
