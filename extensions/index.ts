/**
 * pi-present: let the user read, the model doesn't pay.
 *
 * The `present` tool pulls a referenced file/URL, sniffs its mime type, and
 * appends a custom session entry that an entry renderer draws inline in the
 * transcript, flowing with the messages. Custom entries are excluded from the
 * model context, so the pulled content never enters the conversation.
 *
 * Presented markdown with ![alt](path) citations is expanded by composing
 * components: Markdown segments interleaved with real Image components, so
 * the terminal graphics protocol draws the image and the component reserves
 * its height natively. Citations that can't render (URLs, unsupported mime,
 * missing files, inside fenced code) stay as literal markdown text.
 *
 * When rendering isn't possible (terminal without graphics support, failed
 * pull, text too large), the tool falls back to a clickable OSC 8 URI and
 * shows the title as alt text, <img>-style.
 */

import { convertToPng, getLanguageFromPath, getMarkdownTheme, parseFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	getCapabilities,
	Image,
	Markdown,
	Spacer,
	Text,
	truncateToWidth,
	VStack,
	visibleWidth
} from "@earendil-works/pi-tui";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";

const ENTRY_TYPE = "present";
const MAX_TEXT_BYTES = 200_000;
const MAX_PULL_BYTES = 20_000_000;
/** Data rows shown for CSV/TSV; each row takes at least two terminal lines. */
const MAX_TABLE_ROWS = 100;
const IMAGE_WIDTH_RATIO = 0.75;
const CITATION_CACHE_LIMIT = 8;
const IMAGE_CACHE_LIMIT = 8;
const THEME_BG_TOKEN = "customMessageBg";
const THEME_FG_TOKEN = "toolOutput";
const THEME_HEADING_TOKEN = "mdHeading";
const HTTP_RE = /^https?:\/\//i;
/** How many levels of ![[note]] inside embedded notes get expanded. */
const MAX_EMBED_DEPTH = 3;
/**
 * pi.events channel on which an Obsidian extension (pi-obsidian-codemode) answers
 * render-context requests: resolved [[links]], embeds, and query block results.
 * Without one installed, notes render as plain markdown.
 */
const RENDER_CONTEXT_CHANNEL = "obsidian-codemode:render-context";
/** Code fence language given to expanded ![[X.base]] embeds, so they render as base tables. */
const BASE_EMBED_LANG = "present-base-embed";

/** Magic-byte signatures, checked in order; no dependencies, extension never trusted. */
const SNIFFERS: Array<{ mime: string; test: (buf: Buffer) => boolean }> = [
	{ mime: "image/png", test: (b) => b.length >= 8 && b[0] === 0x89 && b.subarray(1, 4).toString("latin1") === "PNG" },
	{ mime: "image/jpeg", test: (b) => b.length >= 2 && b[0] === 0xff && b[1] === 0xd8 },
	{ mime: "image/gif", test: (b) => b.length >= 3 && b.subarray(0, 3).toString("latin1") === "GIF" },
	{
		mime: "image/webp",
		test: (b) => b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP"
	},
	{ mime: "image/bmp", test: (b) => b.length >= 2 && b.subarray(0, 2).toString("latin1") === "BM" }
];

interface CitationImage {
	base64: string;
	mime: string;
}

/** An image block as codemode passes them around (models.generateImages(), tools.read(), MCP tools). */
interface ImageBlock {
	data: string;
	mimeType?: string;
}

interface PresentToolParams {
	/** Local file path or http(s) URL. */
	uri?: string;
	/** Text to render as given, with no file behind it. */
	content?: string;
	/** Image to render as given: a base64 data: URL or an image block. */
	image?: string | ImageBlock;
	/** Heading for content/image; its extension picks how content renders. */
	name?: string;
	/** Directory relative image citations in content resolve against. */
	baseDir?: string;
	title?: string;
}

interface PresentEntryData {
	kind: "image" | "text" | "fallback";
	/** File path or URL; for inline content the name given, possibly empty. */
	label: string;
	/** Passed as content or image, not pulled from a file or URL: the label links nowhere. */
	inline?: boolean;
	title?: string;
	base64?: string;
	mime?: string;
	text?: string;
	/** Directory of the presented file, for resolving relative image citations. */
	baseDir?: string;
	/** Obsidian render context, when the file is in a vault an Obsidian extension answered for. */
	wiki?: WikiContext;
	/** Query results of a presented Obsidian .base file. */
	base?: BaseResult;
}

/** One evaluated view of an Obsidian base. */
interface BaseView {
	name: string;
	/** Property ids (file.name, note.x, formula.y) and their display names. */
	columns: Array<{ id: string; name: string }>;
	/** All matching rows; `rows` stops at MAX_TABLE_ROWS. */
	total: number;
	/** Values are typed: links {raw, path, display}, dates {date}, durations {duration}, lists as arrays. */
	rows: Array<{ path: string; values: Record<string, unknown> }>;
}

interface BaseResult {
	/** Vault name, for obsidian:// URIs. */
	vault: string;
	views?: BaseView[];
	error?: string;
}

/** A ```dataview or ```base block's result, matched to the block by language and source. */
interface QueryBlockResult {
	lang: string;
	source: string;
	/** Dataview's own rendering of the result, as markdown. */
	markdown?: string;
	views?: BaseView[];
	error?: string;
}

interface WikiContext {
	/** Vault name, for obsidian:// URIs. */
	vault: string;
	/** Vault root directory, for loading embedded images. */
	root: string;
	/** Vault-relative path of the presented file; target of [[#Heading]] self-links. */
	self: string;
	/** Link path as written → vault-relative file path, or null when unresolved. */
	links: Record<string, string | null>;
	/** Embed text as written (inside ![[ ]]) → the embedded note's content, or a base's views. */
	embeds?: Record<string, { path: string; text?: string; views?: BaseView[]; error?: string }>;
	/** Results of the ```dataview / ```base blocks in the note and its embeds. */
	blocks?: QueryBlockResult[];
	/** Dataview is on and shows [key:: value] fields prettified. */
	inlineFields?: boolean;
	/** Inline field date values as written → as Dataview shows them (the vault's date formats). */
	fieldDates?: Record<string, string>;
}

interface PresentContext {
	pi: ExtensionAPI;
	params: PresentToolParams;
	/** Resolved absolute path or URL of the presented reference; for inline content its name. */
	ref: string;
	/** Content or image passed in the call: there is no file or URL to link or fall back to. */
	inline?: boolean;
}

type CitationSegment = { kind: "markdown"; text: string } | { kind: "image"; base64: string; mime: string; filename: string };

/** Structural subset of the render theme; avoids importing the concrete Theme type. */
interface RenderTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
}

/**
 * pi's markdown theme, plus obsidian:// links: pi's default resolver only
 * opens http(s), mailto and file URLs, so without this a wikilink's target
 * would be printed after its label instead of being clickable.
 */
function markdownTheme(): ReturnType<typeof getMarkdownTheme> {
	return {
		...getMarkdownTheme(),
		resolveLink: (href: string) => (/^(?:https?|mailto|file|obsidian):/i.test(href) ? href : undefined)
	};
}

function sniffMime(buf: Buffer): string | undefined {
	return SNIFFERS.find((s) => s.test(buf))?.mime;
}

/** Clickable OSC 8 hyperlink, works in any terminal without graphics support. */
function osc8(uri: string, label: string): string {
	return `\x1b]8;;${uri}\x1b\\${label}\x1b]8;;\x1b\\`;
}

function uriFor(ref: string | undefined): string {
	if (!ref) return "";
	return HTTP_RE.test(ref) ? ref : pathToFileURL(isAbsolute(ref) ? ref : resolve(ref)).href;
}

/** Short display name: a file's basename, or a URL's last path segment (else its host). */
function displayName(ref: string): string {
	if (!HTTP_RE.test(ref)) return basename(ref) || ref;
	try {
		const url = new URL(ref);
		const segment = url.pathname.split("/").filter(Boolean).pop();
		return segment ? decodeURIComponent(segment) : url.host;
	} catch {
		return ref;
	}
}

/** Filename heading, OSC 8-linked to the file so supporting terminals can open it. */
function headingComponent(ref: string, theme: RenderTheme, inline = false): Component {
	const label = inline ? ref : osc8(uriFor(ref), displayName(ref));
	return new Text(theme.bold(theme.fg(THEME_HEADING_TOKEN, label)), 0, 0);
}

function errText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function expandUserPath(ref: string): string {
	return ref.startsWith("~/") ? resolve(homedir(), ref.slice(2)) : ref;
}

/** Resolve a citation path against a base dir so relative paths inside a presented file work. */
function resolveCitationPath(ref: string, baseDir?: string): string {
	const expanded = expandUserPath(ref);
	if (HTTP_RE.test(expanded) || isAbsolute(expanded)) return expanded;
	return baseDir ? resolve(baseDir, expanded) : expanded;
}

const citationCache = new Map<string, CitationImage | undefined>();

function cacheCitation(key: string, value: CitationImage | undefined): void {
	if (citationCache.size >= CITATION_CACHE_LIMIT) {
		const oldest = citationCache.keys().next().value;
		if (oldest !== undefined) citationCache.delete(oldest);
	}
	citationCache.set(key, value);
}

function statOrNull(path: string): ReturnType<typeof statSync> | undefined {
	try {
		return statSync(path);
	} catch {
		return undefined;
	}
}

function readCitationImage(resolved: string): CitationImage | undefined {
	const caps = getCapabilities();
	if (!caps?.images) return undefined;
	const buf = readFileSync(resolved);
	const mime = sniffMime(buf);
	// Kitty graphics only accepts PNG; iTerm2 accepts the rest natively.
	if (mime && (caps.images === "iterm2" || mime === "image/png")) {
		return { base64: buf.toString("base64"), mime };
	}
	return undefined;
}

/** Load a citation as an image the current terminal can draw, or undefined. */
function loadCitationImage(ref: string, baseDir?: string): CitationImage | undefined {
	// The renderer must stay synchronous, so URLs are not fetched here.
	if (HTTP_RE.test(ref)) return undefined;
	const resolved = resolveCitationPath(ref, baseDir);
	const stat = statOrNull(resolved);
	if (!stat) return undefined;
	const key = `${resolved}:${stat.mtimeMs}:${stat.size}`;
	if (citationCache.has(key)) return citationCache.get(key);
	const result = readCitationImage(resolved);
	cacheCitation(key, result);
	return result;
}

/** ![alt](path), or an Obsidian ![[embed]] (group 2: its link path). */
const IMAGE_CITATION_RE = /!\[[^\]]*\]\(([^)\s]+)\)|!\[\[([^[\]\n|#]+)(?:[|#][^\]\n]*)?\]\]/g;

/** True when the offset sits inside a ``` fenced block (odd number of fences before it). */
function isInsideFencedCode(text: string, offset: number): boolean {
	const fences = text.slice(0, offset).match(/```/g);
	return (fences?.length ?? 0) % 2 === 1;
}

/** Absolute path of a resolved ![[embed]], or undefined. */
function embedPath(linkpath: string, wiki: WikiContext | undefined): string | undefined {
	const resolved = wiki?.links[linkpath.trim()];
	return resolved ? resolve(wiki!.root, resolved) : undefined;
}

/** Split markdown into segments, expanding resolvable image citations and embeds into images. */
function splitCitations(text: string, baseDir: string | undefined, wiki: WikiContext | undefined): CitationSegment[] {
	const segments: CitationSegment[] = [];
	let last = 0;
	for (const match of text.matchAll(IMAGE_CITATION_RE)) {
		const start = match.index ?? 0;
		const path = match[1] ?? embedPath(match[2]!, wiki);
		const image = !path || isInsideFencedCode(text, start) ? undefined : loadCitationImage(path, baseDir);
		if (!image) continue;
		segments.push({ kind: "markdown", text: text.slice(last, start) });
		segments.push({ kind: "image", ...image, filename: match[1] ?? match[2]!.trim() });
		last = start + match[0].length;
	}
	segments.push({ kind: "markdown", text: text.slice(last) });
	return segments.filter((segment) => segment.kind !== "markdown" || segment.text);
}

const imageCache = new Map<string, Image>();

function imageMaxWidthCells(): number {
	const columns = process.stdout.columns ?? 80;
	return Math.max(1, Math.floor(columns * IMAGE_WIDTH_RATIO));
}

/** Reuse the Image instance across rebuilds; a fresh one retransmits the bytes. */
function imageComponent(spec: { base64: string; mime: string; filename: string }, theme: RenderTheme): Image {
	const maxWidth = imageMaxWidthCells();
	const key = `${spec.mime}|${spec.filename}|${spec.base64.length}|${maxWidth}`;
	const existing = imageCache.get(key);
	if (existing) return existing;
	const image = new Image(
		spec.base64,
		spec.mime,
		{ fallbackColor: (s) => theme.fg(THEME_FG_TOKEN, s) },
		{ maxWidthCells: maxWidth, filename: spec.filename }
	);
	if (imageCache.size >= IMAGE_CACHE_LIMIT) {
		const oldest = imageCache.keys().next().value;
		if (oldest !== undefined) imageCache.delete(oldest);
	}
	imageCache.set(key, image);
	return image;
}

/**
 * Make text safe as one markdown table cell: a cell is one line, an unescaped
 * pipe would split it, and data shouldn't turn into emphasis, links or math.
 * `[` stays bare: pi reads `\[ … \]` as display math. Escaping `]` alone is
 * enough to stop `[text](url)` from becoming a link.
 */
function tableCell(text: string): string {
	return text.replace(/\s*\r?\n\s*/g, " ").replace(/[\\`*_\]<>|~$#]/g, "\\$&");
}

function markdownTable(header: string[], rows: string[][], cell: (text: string) => string = tableCell): string {
	const line = (cells: string[]) => `| ${cells.map(cell).join(" | ")} |`;
	return [line(header), `|${" --- |".repeat(header.length)}`, ...rows.map(line)].join("\n");
}

/** Flatten one frontmatter value to display text. */
function frontmatterText(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (value instanceof Date) return value.toISOString();
	if (Array.isArray(value) && value.every((v) => v === null || typeof v !== "object")) return value.join(", ");
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

/**
 * Replace a leading YAML frontmatter block with a Key | Value markdown table.
 * Text without frontmatter, or whose frontmatter isn't a valid YAML mapping,
 * is returned unchanged.
 */
function frontmatterToTable(text: string, wiki: WikiContext | undefined): string {
	if (!/^\uFEFF?---\r?\n/.test(text)) return text;
	let parsed: ReturnType<typeof parseFrontmatter>;
	try {
		parsed = parseFrontmatter(text);
	} catch {
		return text;
	}
	const { frontmatter, body } = parsed;
	if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return text;
	const entries = Object.entries(frontmatter);
	if (entries.length === 0) return body;
	const linked = (text: string) => linkifyWikilinks(text, wiki, tableCell);
	// In a vault, the tags property shows as #tags, which render as tag pills like in the note.
	const rows = entries.map(([key, value]) => [linked(key), wiki && /^tags?$/i.test(key) ? frontmatterTags(value) : linked(frontmatterText(value))]);
	const table = markdownTable(["Key", "Value"], rows, (cell) => cell);
	return `${table}\n\n${body}`;
}

/** A tags property (list, or a comma/space separated string) as space-separated #tags. */
function frontmatterTags(value: unknown): string {
	const items = Array.isArray(value) ? value : String(value ?? "").split(/[,\s]+/);
	return items
		.map((item) => String(item ?? "").trim().replace(/^#/, ""))
		.filter(Boolean)
		// Anything that couldn't be a tag shows as plain text.
		.map((tag) => (/^[\p{L}\p{N}_/-]+$/u.test(tag) ? `#${tag}` : tableCell(tag)))
		.join(" ");
}

/** Code (fenced or inline, left untouched) or an Obsidian [[link]] / ![[embed]] (group 2: inner text). */
const CODE_OR_WIKILINK_RE = /```[\s\S]*?(?:```|$)|`[^`\n]+`|!?\[\[([^[\]\n]+?)\]\]/g;

/** Split a wikilink's inner text into link path, #subpath and |alias (tables escape the pipe as \|). */
function parseWikilink(inner: string): { path: string; subpath?: string; alias?: string } {
	const [, target = "", alias] = /^(.*?)(?:\\?\|(.*))?$/.exec(inner) ?? [];
	const hash = target.indexOf("#");
	return {
		path: (hash === -1 ? target : target.slice(0, hash)).trim(),
		subpath: hash === -1 ? undefined : target.slice(hash + 1),
		alias: alias?.trim() || undefined
	};
}

function obsidianUri(vault: { vault: string }, file: string): string {
	return `obsidian://open?vault=${encodeURIComponent(vault.vault)}&file=${encodeURIComponent(file)}`;
}

/**
 * Turn [[link]] and non-image ![[embed]] into markdown links to obsidian://
 * URIs, labelled the way Obsidian shows them (alias, else "Note > Heading").
 * Unresolved links become plain labels. Code is left alone, and so is
 * everything when there are no resolutions (no vault, or no Obsidian extension).
 * `escapeText` escapes the text between links (for table cells).
 */
function linkifyWikilinks(text: string, wiki: WikiContext | undefined, escapeText: (text: string) => string = (t) => t): string {
	if (!wiki) return escapeText(text);
	let out = "";
	let last = 0;
	for (const match of text.matchAll(CODE_OR_WIKILINK_RE)) {
		if (match[1] === undefined) continue;
		const start = match.index ?? 0;
		const { path, subpath, alias } = parseWikilink(match[1]);
		const label = alias ?? [path, ...(subpath?.split("#") ?? [])].filter(Boolean).join(" > ");
		const file = path ? wiki.links[path] : wiki.self;
		out += escapeText(text.slice(last, start));
		out += file ? `[${tableCell(label)}](<${obsidianUri(wiki, file)}>)` : tableCell(label);
		last = start + match[0].length;
	}
	return out + escapeText(text.slice(last));
}

/** Code, or a Dataview inline field [key:: value] / (key:: value) (group 1|3: key, 2|4: value). */
const CODE_OR_FIELD_RE =
	/```[\s\S]*?(?:```|$)|`[^`\n]+`|\[([^[\]():\n]+?)::[ \t]*((?:[^[\]\n]|\[\[[^\]\n]*\]\])*?)\]|\(([^()[\]:\n]+?)::[ \t]*([^()\n]*?)\)/g;

/**
 * Dataview inline fields the way its reading view shows them: `[key:: value]`
 * as the key and the value side by side on two background shades, `(key::
 * value)` as just the value, dates in the vault's Dataview date formats. Only
 * when Dataview is on and prettifies fields; code is left alone.
 */
function prettifyInlineFields(text: string, wiki: WikiContext | undefined, theme: RenderTheme): string {
	if (!wiki?.inlineFields) return text;
	return text.replace(CODE_OR_FIELD_RE, (match: string, bracketKey?: string, bracketValue?: string, parenKey?: string, parenValue?: string) => {
		const key = bracketKey ?? parenKey;
		if (key === undefined) return match;
		const raw = (bracketValue ?? parenValue ?? "").trim();
		const date = wiki.fieldDates?.[raw];
		// Keys and formatted dates stay on one line; other values may wrap.
		const value = fieldPill(date === undefined ? raw : unbreakable(tableCell(date)), FIELD_VALUE_SHADE, theme);
		return bracketKey === undefined ? value : fieldPill(unbreakable(tableCell(key.trim())), FIELD_KEY_SHADE, theme) + value;
	});
}

/**
 * How far an inline field's key and value backgrounds move from the present
 * box's background (toward white on dark themes, black on light ones). Like
 * Obsidian: both a shade off the page, the value further than the key.
 */
const FIELD_KEY_SHADE = 0.06;
const FIELD_VALUE_SHADE = 0.14;

/**
 * Pill padding is a no-break space: a wrap at an ordinary space would leave the
 * pill's background at the end of one line and its text on the next.
 */
const NBSP = String.fromCharCode(0xa0);

function unbreakable(text: string): string {
	return text.replace(/ /g, NBSP);
}

/** Markdown with Obsidian syntax made renderable: inline fields, then [[links]], then #tags. */
function markdownWithObsidian(text: string, wiki: WikiContext | undefined, theme: RenderTheme): string {
	return renderTags(linkifyWikilinks(prettifyInlineFields(text, wiki, theme), wiki), wiki, theme);
}

/**
 * Text padded on a shade of the present box's background. The box background
 * is set again after it, since the shade replaces it for the rest of the line.
 * Themes whose background isn't 24-bit color get pi's selection background.
 */
function fieldPill(text: string, shade: number, theme: RenderTheme): string {
	const box = boxBackground(theme);
	let bg: string;
	if (box.rgb) {
		const dark = 0.299 * box.rgb[0]! + 0.587 * box.rgb[1]! + 0.114 * box.rgb[2]! < 128;
		bg = `\x1b[48;2;${mixRgb(box.rgb, dark ? [255, 255, 255] : [0, 0, 0], shade).join(";")}m`;
	} else bg = theme.bg("selectedBg", "").replace(/\x1b\[49m$/, "");
	return `${bg}${NBSP}${text}${NBSP}${box.open}`;
}

/** The present box's background as an SGR opener, plus its RGB when the theme uses 24-bit color. */
function boxBackground(theme: RenderTheme): { open: string; rgb?: number[] } {
	const open = theme.bg(THEME_BG_TOKEN, "").replace(/\x1b\[49m$/, "");
	return { open, rgb: /\x1b\[48;2;(\d+);(\d+);(\d+)m/.exec(open)?.slice(1).map(Number) };
}

function mixRgb(from: number[], to: number[], amount: number): number[] {
	return from.map((c, i) => Math.round(c + (to[i]! - c) * amount));
}

/** How much of the accent color tints a tag's background, like Obsidian's faint accent pill. */
const TAG_TINT = 0.2;

/** Code (left alone), or an Obsidian #tag after a line start, space or "(" (group 1: lead, 2: name). */
const CODE_OR_TAG_RE = /```[\s\S]*?(?:```|$)|`[^`\n]+`|(^|[\s(])#([\p{L}\p{N}_/-]+)/gmu;

/** Obsidian #tags in markdown as tag pills; only for notes in a vault. */
function renderTags(text: string, wiki: WikiContext | undefined, theme: RenderTheme): string {
	if (!wiki) return text;
	return text.replace(CODE_OR_TAG_RE, (match: string, lead?: string, name?: string) =>
		// A tag needs a non-digit ("#123" isn't one).
		name === undefined || /^\p{N}+$/u.test(name) ? match : `${lead}${tagPill(`#${name}`, wiki.vault, theme)}`
	);
}

/**
 * A #tag as Obsidian draws it by default: accent-colored text on a faint
 * accent tint, padded. In terminals with hyperlinks it opens Obsidian's search
 * for the tag. The link is raw OSC 8 ended by BEL, so no backslash reaches the
 * markdown parser, and the URI's markdown-significant characters are encoded.
 */
function tagPill(tag: string, vault: string, theme: RenderTheme): string {
	const box = boxBackground(theme);
	const accent = theme.fg("accent", "").replace(/\x1b\[(?:22;)?39m$/, "");
	const accentRgb = /\x1b\[38;2;(\d+);(\d+);(\d+)m/.exec(accent)?.slice(1).map(Number);
	const bg = box.rgb && accentRgb ? `\x1b[48;2;${mixRgb(box.rgb, accentRgb, TAG_TINT).join(";")}m` : "";
	const pill = `${bg}${accent}${NBSP}${tableCell(tag)}${NBSP}\x1b[39m${box.open}`;
	if (!getCapabilities()?.hyperlinks) return pill;
	const query = encodeURIComponent(`tag:${tag}`).replace(/[!'()*~_]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	return `\x1b]8;;obsidian://search?vault=${encodeURIComponent(vault)}&query=${query}\x07${pill}\x1b]8;;\x07`;
}

/**
 * Replace each resolved ![[note]] embed (outside code) with the note's content
 * as a nested blockquote titled by a [[link]] to it, the way Obsidian shows an
 * embedded note in a framed box. Embeds inside embeds expand too, up to the
 * depth that was collected. Embedded bases get the same box around their
 * tables. Works inside callouts and quotes: continuation lines repeat the
 * embed line's quote markers.
 */
function expandEmbeds(text: string, wiki: WikiContext | undefined, depth = 0): string {
	if (!wiki?.embeds || depth > MAX_EMBED_DEPTH) return text;
	return text.replace(CODE_OR_WIKILINK_RE, (match: string, inner: string | undefined, offset: number) => {
		const embed = inner !== undefined && match.startsWith("!") ? wiki.embeds![inner] : undefined;
		if (!embed) return match;
		const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
		const before = text.slice(lineStart, offset);
		const quote = "> ".repeat(before.match(/^[ \t]*(?:>[ \t]?)*/)![0].split(">").length - 1);
		const prefix = `${quote}> `;
		// A base embed's body is a marker fence that composeMarkdown swaps for its tables.
		const content = embed.text ?? ["```" + BASE_EMBED_LANG, inner, "```"].join("\n");
		const body = (embed.text === undefined ? content : expandEmbeds(content, wiki, depth + 1))
			.split("\n")
			.map((line) => (line ? prefix + line : prefix.trimEnd()));
		// Mid-line embeds start a new line. A bare quote line after the body closes
		// the nested quote, so following lines aren't pulled into it as lazy
		// continuation; text after the embed then goes on its own line.
		const lead = before.trim() === quote.trim() ? "" : `\n${quote}`;
		const rest = text[offset + match.length];
		const close = `\n${quote.trimEnd()}`;
		const trail = rest === undefined || rest === "\n" || rest === "\r" ? close : `${close}\n${quote}`;
		// Titled as an "embed" callout, so it renders as a box like other callouts.
		return `${lead}> [!${EMBED_CALLOUT}] [[${inner}]]\n${body.join("\n")}${trail}`;
	});
}

/** Callout type given to expanded ![[note]] embeds, so they render as boxes. */
const EMBED_CALLOUT = "embed";

/**
 * Icon and border color per Obsidian callout type (aliases included). Icons
 * are single-width symbols rather than emoji, whose width varies between
 * terminals and would misalign the box's right border.
 */
const CALLOUT_STYLES: Record<string, { icon: string; color: string }> = (() => {
	const styles: Record<string, { icon: string; color: string }> = {};
	const add = (icon: string, color: string, ...types: string[]) => {
		for (const type of types) styles[type] = { icon, color };
	};
	add("✎", "accent", "note");
	add("≡", "accent", "abstract", "summary", "tldr");
	add("ℹ", "accent", "info");
	add("☐", "accent", "todo");
	add("✦", "accent", "tip", "hint", "important");
	add("✓", "success", "success", "check", "done");
	add("?", "warning", "question", "help", "faq");
	add("⚠", "warning", "warning", "caution", "attention");
	add("✗", "error", "failure", "fail", "missing");
	add("ϟ", "error", "danger", "error");
	add("✱", "error", "bug");
	add("☰", "accent", "example");
	add("❝", "muted", "quote", "cite");
	add("↳", "borderMuted", EMBED_CALLOUT);
	return styles;
})();

type CalloutBlock = { kind: "callout"; type: string; fold: "" | "+" | "-"; title: string; body: string };
type MarkdownBlock = { kind: "markdown"; text: string };
/** A ```dataview / ```base block (or an expanded base embed), to be swapped for its result. */
type QueryBlock = { kind: "query"; lang: string; source: string; raw: string };

/** `> [!type]± Title` opening a blockquote. */
const CALLOUT_RE = /^ {0,3}>[ \t]?\[!([^\]\s]+)\]([+-]?)[ \t]*(.*)$/;
const FENCE_RE = /^ {0,3}(```|~~~)/;
/** Opening fence of a block whose result Obsidian shows instead of the code (group 1: fence, 2: language). */
const QUERY_FENCE_RE = new RegExp(`^ {0,3}(\`{3,}|~{3,})[ \\t]*(dataview|base|${BASE_EMBED_LANG})[ \\t]*$`, "i");

/**
 * Split markdown into top-level callouts and the markdown between them. A
 * callout runs while lines stay in its blockquote; its body has one quote
 * level removed, so callouts nested inside it surface on the next pass.
 * Fenced code is never searched; ```dataview and ```base fences become query
 * blocks.
 */
function splitCallouts(text: string): Array<CalloutBlock | MarkdownBlock | QueryBlock> {
	const blocks: Array<CalloutBlock | MarkdownBlock | QueryBlock> = [];
	const lines = text.split(/\r?\n/);
	let markdown: string[] = [];
	let fence: string | undefined;
	const flush = () => {
		if (markdown.length > 0) blocks.push({ kind: "markdown", text: markdown.join("\n") });
		markdown = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const query = fence ? undefined : QUERY_FENCE_RE.exec(line);
		if (query) {
			const [, mark, lang] = query;
			const close = new RegExp(`^ {0,3}${mark![0] === "`" ? "`" : "~"}{${mark!.length},}[ \\t]*$`);
			const body: string[] = [];
			while (i + 1 < lines.length && !close.test(lines[i + 1]!)) body.push(lines[++i]!);
			const closing = i + 1 < lines.length ? lines[++i]! : "";
			flush();
			blocks.push({ kind: "query", lang: lang!.toLowerCase(), source: querySource(body), raw: [line, ...body, closing].join("\n") });
			continue;
		}
		const fenceMark = FENCE_RE.exec(line)?.[1];
		if (fenceMark && (!fence || fence === fenceMark)) fence = fence ? undefined : fenceMark;
		const match = fence ? undefined : CALLOUT_RE.exec(line);
		if (!match) {
			markdown.push(line);
			continue;
		}
		const body: string[] = [];
		while (i + 1 < lines.length && /^ {0,3}>/.test(lines[i + 1]!)) body.push(lines[++i]!.replace(/^ {0,3}>[ \t]?/, ""));
		flush();
		blocks.push({ kind: "callout", type: match[1]!.toLowerCase(), fold: match[2] as CalloutBlock["fold"], title: match[3]!.trim(), body: body.join("\n") });
	}
	flush();
	return blocks;
}

/** A query block's key, normalized like the render context's: line ends trimmed, then the whole. */
function querySource(lines: string[]): string {
	return lines
		.map((line) => line.replace(/\s+$/, ""))
		.join("\n")
		.trim();
}

/** Width to render a title at so pi's markdown never wraps it; the result is trimmed. */
const ONE_LINE_WIDTH = 10_000;

/** A title as one line of inline markdown (bold, code, [[links]]), rendered by pi's markdown. */
function inlineMarkdown(text: string, wiki: WikiContext | undefined, mdTheme: ReturnType<typeof getMarkdownTheme>): string {
	const [line = ""] = new Markdown(linkifyWikilinks(text, wiki), 0, 0, mdTheme).render(ONE_LINE_WIDTH);
	return line.replace(/\s+$/, "");
}

/**
 * An Obsidian callout as a box: `╭─ <icon> <title> ───╮`, the body between
 * `│ … │` rails, `╰───╯` below, the border colored by callout type. Foldable
 * callouts show their body anyway, marked ▸ (folded by default) or ▾.
 */
function calloutComponent(
	block: CalloutBlock,
	body: Component | undefined,
	wiki: WikiContext | undefined,
	theme: RenderTheme,
	mdTheme: ReturnType<typeof getMarkdownTheme>
): Component {
	const style = CALLOUT_STYLES[block.type] ?? { icon: "✎", color: "accent" };
	const paint = (text: string) => theme.fg(style.color, text);
	const fold = block.fold === "-" ? "▸ " : block.fold === "+" ? "▾ " : "";
	const title = block.title || block.type.charAt(0).toUpperCase() + block.type.slice(1);
	const label = `${paint(style.icon)} ${fold}${theme.bold(inlineMarkdown(title, wiki, mdTheme))}`;
	return {
		render: (width) => {
			// Too narrow for borders: just the body.
			if (width < 8) return body?.render(width) ?? [];
			const inner = width - 4;
			const head = visibleWidth(label) > width - 6 ? truncateToWidth(label, width - 6, "…") : label;
			const lines = [`${paint("╭─ ")}${head} ${paint(`${"─".repeat(Math.max(1, width - 5 - visibleWidth(head)))}╮`)}`];
			for (const line of body?.render(inner) ?? []) {
				const fitted = visibleWidth(line) > inner ? truncateToWidth(line, inner) : line;
				lines.push(`${paint("│")} ${fitted}${" ".repeat(Math.max(0, inner - visibleWidth(fitted)))} ${paint("│")}`);
			}
			lines.push(paint(`╰${"─".repeat(width - 2)}╯`));
			return lines;
		},
		invalidate: () => body?.invalidate()
	};
}

/**
 * A ```dataview / ```base block's result the way Obsidian shows it in place of
 * the code: Dataview's markdown, or base tables. A failed query shows its error.
 * Undefined when there is no result (no Obsidian extension answered), so the
 * block stays code.
 */
function queryComponent(
	block: QueryBlock,
	baseDir: string | undefined,
	wiki: WikiContext | undefined,
	theme: RenderTheme,
	mdTheme: ReturnType<typeof getMarkdownTheme>
): Component | undefined {
	const result: Omit<QueryBlockResult, "lang" | "source"> | undefined =
		block.lang === BASE_EMBED_LANG
			? wiki?.embeds?.[block.source]
			: wiki?.blocks?.find((b) => b.lang === block.lang && b.source === block.source);
	if (!result || !wiki) return undefined;
	if (result.error) return new Text(theme.fg("error", `⚠ ${block.lang === BASE_EMBED_LANG ? "base" : block.lang} query failed: ${result.error}`), 0, 0);
	if (result.views) return baseComponent(result.views, wiki.vault, theme, mdTheme);
	if (!result.markdown?.trim()) return new Text(theme.fg("muted", "No results"), 0, 0);
	return composeMarkdown(result.markdown, baseDir, wiki, theme);
}

/** Compose markdown segments and image components; unresolvable citations stay literal. */
function composeMarkdown(text: string, baseDir: string | undefined, wiki: WikiContext | undefined, theme: RenderTheme): Component {
	const mdTheme = markdownTheme();
	const components: Component[] = [];
	// A blank line separates a callout box or query result from whatever comes before or after it.
	let afterCallout = false;
	for (const block of splitCallouts(text)) {
		const standalone =
			block.kind === "callout"
				? // Callout bodies compose recursively, so nested callouts become nested boxes.
					calloutComponent(block, block.body.trim() ? composeMarkdown(block.body, baseDir, wiki, theme) : undefined, wiki, theme, mdTheme)
				: block.kind === "query"
					? queryComponent(block, baseDir, wiki, theme, mdTheme)
					: undefined;
		if (standalone) {
			if (components.length > 0) components.push(new Spacer(1));
			components.push(standalone);
			afterCallout = true;
			continue;
		}
		const markdownText = block.kind === "callout" ? "" : block.kind === "query" ? block.raw : block.text;
		for (const segment of splitCitations(markdownText, baseDir, wiki)) {
			if (segment.kind === "markdown" && !segment.text.trim()) continue;
			if (afterCallout) components.push(new Spacer(1));
			afterCallout = false;
			// Leading blank lines would double the spacing after a callout.
			components.push(
				segment.kind === "image"
					? imageComponent({ base64: segment.base64, mime: segment.mime, filename: segment.filename }, theme)
					: new Markdown(markdownWithObsidian(segment.text.replace(/^(?:[ \t]*\r?\n)+/, ""), wiki, theme), 0, 0, mdTheme)
			);
		}
	}
	if (components.length === 0) return new Text("", 0, 0);
	return components.length === 1 ? components[0]! : new VStack(components);
}

/** Parse delimited text (RFC 4180: quoted fields, "" escapes, newlines inside quotes, CRLF). */
function parseDelimited(text: string, delimiter: string): string[][] {
	const records: string[][] = [];
	let record: string[] = [];
	let field = "";
	let quoted = false;
	const src = text.replace(/^\uFEFF/, "");
	const endRecord = () => {
		record.push(field);
		// Blank lines carry no data.
		if (record.length > 1 || record[0] !== "") records.push(record);
		record = [];
		field = "";
	};
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (quoted) {
			if (ch !== '"') field += ch;
			else if (src[i + 1] === '"') (field += '"'), i++;
			else quoted = false;
		} else if (ch === '"' && field === "") quoted = true;
		else if (ch === delimiter) record.push(field), (field = "");
		else if (ch === "\n") endRecord();
		else if (ch !== "\r" || src[i + 1] !== "\n") field += ch;
	}
	if (field !== "" || record.length > 0) endRecord();
	return records;
}

/** .tsv is tab-separated; otherwise pick whichever of , ; tab the first line uses most. */
function sniffDelimiter(text: string, label: string): string {
	if (/\.tsv$/i.test(label)) return "\t";
	const firstLine = text.slice(0, text.indexOf("\n") >>> 0);
	const counts = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length - 1] as const);
	const [best, count] = counts.reduce((a, b) => (b[1] > a[1] ? b : a));
	return count > 0 ? best : ",";
}

/** Matches pi-tui's table renderer: words longer than this get broken anyway. */
const MAX_UNBROKEN_WORD = 30;

/**
 * CSV/TSV renders as a markdown table: first row is the header, short rows are
 * padded. The layout is picked per render width: when the columns can't all
 * fit their longest word, the table would break words mid-cell, so the raw
 * text is shown instead.
 */
function delimitedComponent(text: string, label: string, mdTheme: ReturnType<typeof getMarkdownTheme>): Component {
	const records = parseDelimited(text, sniffDelimiter(text, label));
	if (records.length === 0) return new Markdown("_(empty)_", 0, 0, mdTheme);
	const columns = Math.max(...records.map((r) => r.length));
	const [header, ...rows] = records.map((r) => [...r, ...Array<string>(columns - r.length).fill("")]);
	const raw = new Text(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trimEnd(), 0, 0);
	return fittedTable(header!, rows, (shown) => markdownTable(header!, shown), raw, mdTheme);
}

/**
 * A table of the first MAX_TABLE_ROWS rows when the render width lets every
 * column fit its longest word; otherwise `fallback`, since pi-tui would break
 * words mid-cell. `toMarkdown` builds the table from the shown rows; the plain
 * `header`/`rows` text is only measured.
 */
function fittedTable(
	header: string[],
	rows: string[][],
	toMarkdown: (shown: string[][]) => string,
	fallback: Component,
	mdTheme: ReturnType<typeof getMarkdownTheme>,
	/** Row count when `rows` is already cut short. */
	total = rows.length
): Component {
	const shown = rows.slice(0, MAX_TABLE_ROWS);
	const hidden = total - shown.length;
	const table = new Markdown(toMarkdown(shown) + (hidden > 0 ? `\n\n_… ${hidden} more rows not shown_` : ""), 0, 0, mdTheme);
	// Narrowest unbroken layout: each column as wide as its longest word, plus "│ " … " │" borders.
	const longestWord = (cell: string) =>
		Math.max(0, ...cell.split(/\s+/).map((word) => Math.min(visibleWidth(word), MAX_UNBROKEN_WORD)));
	const minWidth =
		3 * header.length + 1 + header.reduce((sum, _, i) => sum + Math.max(1, ...[header, ...shown].map((r) => longestWord(r[i] ?? ""))), 0);
	return {
		render: (width) => (width >= minWidth ? table : fallback).render(width),
		invalidate: () => {
			table.invalidate();
			fallback.invalidate();
		}
	};
}

/**
 * A base value as plain text (for measuring) and as table-cell markdown: links
 * point into Obsidian, dates and durations show as Obsidian prints them, lists
 * join with commas.
 */
function baseValue(value: unknown, vault: string): { text: string; md: string } {
	if (value === null || value === undefined) return { text: "", md: "" };
	if (Array.isArray(value)) {
		const parts = value.map((item) => baseValue(item, vault)).filter((part) => part.text);
		return { text: parts.map((part) => part.text).join(", "), md: parts.map((part) => part.md).join(", ") };
	}
	if (typeof value === "object") {
		const v = value as Record<string, unknown>;
		if ("raw" in v && "display" in v) {
			const text = String(v.display);
			return { text, md: typeof v.path === "string" ? `[${tableCell(text)}](<${obsidianUri({ vault }, v.path)}>)` : tableCell(text) };
		}
		const text = "date" in v ? String(v.date) : "duration" in v ? String(v.duration) : "error" in v ? `⚠ ${String(v.error)}` : JSON.stringify(value);
		return { text, md: tableCell(text) };
	}
	const text = String(value);
	return { text, md: tableCell(text) };
}

/** A tags value (list or single) as tag pills; `text` matches their width, padding included. */
function baseTags(value: unknown, vault: string, theme: RenderTheme): { text: string; md: string } {
	const tags = (Array.isArray(value) ? value : value == null ? [] : [value])
		.map((tag) => String(tag).trim())
		.filter(Boolean)
		.map((tag) => `#${tag.replace(/^#/, "")}`);
	return { text: tags.map((tag) => ` ${tag} `).join(" "), md: tags.map((tag) => tagPill(tag, vault, theme)).join(" ") };
}

/**
 * An Obsidian base: one table per view, the file-name column linked to each
 * note. When a view's table is too wide, its rows show one per line with the
 * non-empty values, which reads better than squeezed columns.
 */
function baseComponent(views: BaseView[], vault: string, theme: RenderTheme, mdTheme: ReturnType<typeof getMarkdownTheme>): Component {
	const parts: Component[] = [];
	for (const [index, view] of views.entries()) {
		if (index > 0) parts.push(new Spacer(1));
		parts.push(new Markdown(`**${tableCell(view.name)}** · ${view.total} result${view.total === 1 ? "" : "s"}`, 0, 0, mdTheme));
		if (view.rows.length === 0 || view.columns.length === 0) continue;
		const header = view.columns.map((column) => column.name);
		const records = view.rows.map((row) =>
			view.columns.map((column) => {
				const value = row.values[column.id];
				// Tags show as tag pills, as in notes.
				if (/^(?:note|file)\.tags?$/.test(column.id)) return baseTags(value, vault, theme);
				const cell = baseValue(value, vault);
				// The note's name links to the note.
				return column.id === "file.name" && cell.text ? { ...cell, md: `[${tableCell(cell.text)}](<${obsidianUri({ vault }, row.path)}>)` } : cell;
			})
		);
		const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
		const toMarkdown = (shown: string[][]) =>
			[
				line(header.map(tableCell)),
				`|${" --- |".repeat(header.length)}`,
				...records.slice(0, shown.length).map((cells) => line(cells.map((cell) => cell.md)))
			].join("\n");
		const shown = records.slice(0, MAX_TABLE_ROWS);
		const list = shown
			.map(([first, ...rest]) => {
				const details = rest.flatMap((cell, i) => (cell.text ? [`${tableCell(header[i + 1]!)}: ${cell.md}`] : []));
				return `- **${first!.md || "—"}**${details.length ? ` · ${details.join(" · ")}` : ""}`;
			})
			.join("\n");
		const hidden = view.total - shown.length;
		const listMd = list + (hidden > 0 ? `\n\n_… ${hidden} more rows not shown_` : "");
		const plain = records.map((cells) => cells.map((cell) => cell.text));
		parts.push(new Spacer(1));
		parts.push(fittedTable(header, plain, toMarkdown, new Markdown(listMd, 0, 0, mdTheme), mdTheme, view.total));
	}
	return new VStack(parts);
}

/** Code files render as highlighted lines; no fence border, the user wants the content. */
function codeComponent(text: string, language: string | undefined, mdTheme: ReturnType<typeof getMarkdownTheme>): Component {
	const lines = mdTheme.highlightCode && language ? mdTheme.highlightCode(text, language) : text.split("\n");
	return new Text(lines.join("\n"), 0, 0);
}

/** Per-kind content builders. <img>-style: title shows only on fallback (alt text). */
const CONTENT_BUILDERS: Record<
	PresentEntryData["kind"],
	(data: PresentEntryData, theme: RenderTheme) => Component | undefined
> = {
	fallback: (data) => new Text(osc8(uriFor(data.label), data.title || data.label), 0, 0),

	image: (data, theme) => {
		if (!data.base64 || !data.mime) return undefined;
		return imageComponent({ base64: data.base64, mime: data.mime, filename: data.label || "image" }, theme);
	},

	text: (data, theme) => {
		if (data.text === undefined) return undefined;
		const mdTheme = markdownTheme();
		// Markdown files render as markdown; everything else as plain/highlighted
		// lines, so logs and .txt never get markdown treatment. Inline content
		// without an extension in its name is markdown.
		if (/\.mdx?$/i.test(data.label) || (data.inline && !/\.[^./\\]+$/.test(data.label))) return composeMarkdown(expandEmbeds(frontmatterToTable(data.text, data.wiki), data.wiki), data.baseDir, data.wiki, theme);
		if (/\.(csv|tsv)$/i.test(data.label)) return delimitedComponent(data.text, data.label, mdTheme);
		// A base without query results (no Obsidian extension, not in a vault) shows its YAML
		// definition; one whose query failed shows the error above it.
		if (/\.base$/i.test(data.label)) {
			if (data.base?.views) return baseComponent(data.base.views, data.base.vault, theme, mdTheme);
			const yaml = codeComponent(data.text, "yaml", mdTheme);
			if (!data.base?.error) return yaml;
			return new VStack([new Text(theme.fg("error", `⚠ base query failed: ${data.base.error}`), 0, 0), new Spacer(1), yaml]);
		}
		return codeComponent(data.text, getLanguageFromPath(data.label), mdTheme);
	}
};

const PresentParams = Type.Object({
	uri: Type.Optional(Type.String({ description: "Local file path or http(s) URL to pull and render (image, code, or text)" })),
	content: Type.Optional(
		Type.String({ description: "Text to render instead of a uri, with no file needed: markdown unless name has another extension" })
	),
	image: Type.Optional(
		Type.Union(
			[
				Type.String({ description: "base64 data: URL" }),
				Type.Object({ data: Type.String({ description: "base64" }), mimeType: Type.Optional(Type.String()) })
			],
			{ description: "Image to render instead of a uri: an image block {data, mimeType} as models.generateImages() or tools.read() return, or a data: URL" }
		)
	),
	name: Type.Optional(
		Type.String({ description: "Heading for content or image. Its extension picks how content renders: .csv/.tsv as a table, .json/.ts/... highlighted, .md or none as markdown" })
	),
	baseDir: Type.Optional(Type.String({ description: "Directory relative ![](image) paths in content resolve against (default: working directory)" })),
	title: Type.Optional(Type.String({ description: "Alt text shown when the content can't be rendered inline" }))
});

/** Pull a file path or URL into a buffer, or return the error text. */
async function pull(uri: string, cwd: string): Promise<{ buf: Buffer; ref: string } | { error: string }> {
	const ref = HTTP_RE.test(uri) ? uri : resolve(cwd, expandUserPath(uri));
	if (HTTP_RE.test(ref)) {
		try {
			const res = await fetch(ref);
			if (!res.ok) return { error: `Fetch ${ref} failed: HTTP ${res.status}` };
			return { buf: Buffer.from(await res.arrayBuffer()), ref };
		} catch (error) {
			return { error: `Could not fetch ${ref}: ${errText(error)}` };
		}
	}
	const stat = statOrNull(ref);
	if (!stat) return { error: `Could not read ${ref}: file not found` };
	if (stat.size > MAX_PULL_BYTES) return { error: `${ref} is too large (${stat.size} bytes)` };
	try {
		return { buf: await readFile(ref), ref };
	} catch (error) {
		return { error: `Could not read ${ref}: ${errText(error)}` };
	}
}

function toolResult(text: string, details: object = {}): { content: Array<{ type: "text"; text: string }>; details: object } {
	return { content: [{ type: "text", text }], details };
}

/** <img>-style fallback: alt-text entry in the transcript plus a clickable URI. */
function presentFallback(toolCtx: PresentContext, reason: string) {
	const { pi, params, ref, inline } = toolCtx;
	// Inline content has no file or URL to link to.
	if (inline) {
		return toolResult(`Not rendered (${reason}). The content was not added to the conversation context.`, {
			label: ref,
			kind: "not-rendered",
			reason
		});
	}
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "fallback", label: ref, title: params.title });
	return toolResult(
		`Not rendered inline (${reason}). Open it here: ${osc8(uriFor(ref), ref)}  The content was not added to the conversation context.`,
		{ label: ref, kind: "uri-fallback", reason }
	);
}

async function presentImage(toolCtx: PresentContext, buf: Buffer, mime: string) {
	const { pi, params, ref, inline } = toolCtx;
	const caps = getCapabilities();
	if (!caps?.images) return presentFallback(toolCtx, "terminal has no graphics protocol");
	let base64 = buf.toString("base64");
	let renderMime = mime;
	// Kitty graphics only accepts PNG; convert when needed.
	if (caps.images === "kitty" && mime !== "image/png") {
		const converted = await convertToPng(base64, mime);
		if (!converted) return presentFallback(toolCtx, `cannot convert ${mime} to PNG for kitty`);
		renderMime = converted.mimeType;
		base64 = converted.data;
	}
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "image", label: ref, inline, title: params.title, base64, mime: renderMime });
	return toolResult(
		`Rendered image ${ref || "(unnamed)"} (${buf.length} bytes, ${mime}) inline in the transcript. Content was not added to the conversation context.`,
		{ label: ref, kind: "image", mime }
	);
}

/** What an Obsidian extension answers on RENDER_CONTEXT_CHANNEL (pi-obsidian-codemode's render_context). */
interface RenderContext {
	vault: string;
	/** The presented file, vault-relative. */
	path: string;
	links: Record<string, string | null>;
	embeds: NonNullable<WikiContext["embeds"]>;
	blocks: QueryBlockResult[];
	inlineFields?: boolean;
	fieldDates?: Record<string, string>;
	base?: { views?: BaseView[]; error?: string };
}

/** Text that only renders differently with Obsidian's help: [[links]], embeds, or query blocks. */
const NEEDS_OBSIDIAN_RE = /\[\[|^[ \t>]*(?:`{3,}|~{3,})[ \t]*(?:dataview|base)[ \t]*$/im;

/**
 * Ask an Obsidian extension listening on pi.events for the file's render
 * context. The listener responds synchronously with a promise, so when none is
 * installed this resolves to undefined right away. A rejection (file outside a
 * vault, vault not open, Obsidian not running) also gives undefined: the file
 * then renders without Obsidian data.
 */
function requestRenderContext(pi: ExtensionAPI, file: string): Promise<RenderContext | undefined> {
	let pending: Promise<RenderContext> | undefined;
	pi.events.emit(RENDER_CONTEXT_CHANNEL, {
		file,
		embedDepth: MAX_EMBED_DEPTH,
		maxRows: MAX_TABLE_ROWS,
		respond: (result: Promise<RenderContext>) => {
			pending = result;
		}
	});
	return pending ? pending.catch(() => undefined) : Promise.resolve(undefined);
}

/** Entry data for a presented note or base from its render context. */
async function obsidianData(pi: ExtensionAPI, file: string, text: string): Promise<Pick<PresentEntryData, "wiki" | "base">> {
	const isBase = /\.base$/i.test(file);
	if (!isBase && !(/\.mdx?$/i.test(file) && NEEDS_OBSIDIAN_RE.test(text))) return {};
	const ctx = await requestRenderContext(pi, file);
	if (!ctx) return {};
	if (isBase) return { base: { vault: ctx.vault, ...ctx.base } };
	// The vault root is the file's directory, one level up per folder in its vault path.
	const root = resolve(dirname(file), ...ctx.path.split("/").slice(1).map(() => ".."));
	return { wiki: { vault: ctx.vault, root, self: ctx.path, links: ctx.links, embeds: ctx.embeds, blocks: ctx.blocks, inlineFields: ctx.inlineFields, fieldDates: ctx.fieldDates } };
}

async function presentText(toolCtx: PresentContext, buf: Buffer) {
	const { pi, params, ref } = toolCtx;
	const text = buf.toString("utf8");
	const local = !HTTP_RE.test(ref);
	// Resolve relative image citations against the presented file's directory.
	const baseDir = local ? dirname(ref) : undefined;
	const obsidian = local ? await obsidianData(pi, ref, text) : {};
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "text", label: ref, title: params.title, text, baseDir, ...obsidian });
	return toolResult(
		`Rendered text from ${ref} (${buf.length} bytes) inline in the transcript. Content was not added to the conversation context.`,
		{ label: ref, kind: "text" }
	);
}

/** Decode an image param (data: URL or image block) to bytes, or return the error text. */
function decodeImage(image: string | ImageBlock): Buffer | { error: string } {
	let data: string;
	if (typeof image === "string") {
		const match = /^data:[^;,]*;base64,(.*)$/s.exec(image);
		if (!match) return { error: "image must be a base64 data: URL or an image block {data, mimeType}" };
		data = match[1]!;
	} else {
		if (typeof image?.data !== "string") return { error: "image block has no base64 data" };
		data = image.data;
	}
	return Buffer.from(data, "base64");
}

/**
 * Present content or an image passed in the call: no file or URL is read, so a
 * codemode script can show the user what it assembled without writing a file
 * or returning it to the model. The mime type is sniffed from the bytes.
 */
async function presentInline(pi: ExtensionAPI, params: PresentToolParams, cwd: string) {
	const ref = params.name?.trim() ?? "";
	const toolCtx: PresentContext = { pi, params, ref, inline: true };
	if (params.image !== undefined) {
		const buf = decodeImage(params.image);
		if ("error" in buf) throw new Error(buf.error);
		if (buf.length > MAX_PULL_BYTES) return presentFallback(toolCtx, `image too large (${buf.length} bytes)`);
		const mime = sniffMime(buf);
		if (!mime) throw new Error("image is not a PNG, JPEG, GIF, WebP or BMP image");
		return presentImage(toolCtx, buf, mime);
	}
	const text = params.content!;
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > MAX_TEXT_BYTES) return presentFallback(toolCtx, `text too large (${bytes} bytes)`);
	const baseDir = resolve(cwd, expandUserPath(params.baseDir ?? "."));
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "text", label: ref, inline: true, title: params.title, text, baseDir });
	return toolResult(
		`Rendered ${ref || "content"} (${bytes} bytes) inline in the transcript. Content was not added to the conversation context.`,
		{ label: ref, kind: "text" }
	);
}

export default function present(pi: ExtensionAPI) {
	pi.registerEntryRenderer<PresentEntryData>(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const content = CONTENT_BUILDERS[data.kind]?.(data, theme);
		if (!content) return undefined;
		// NOTE: iterm2 inline images carry a cursor-up prefix; a padded Box
		// would shift them by the pad width. Unverified on iterm2.
		const box = new Box(1, 1, (text) => theme.bg(THEME_BG_TOKEN, text));
		// The fallback alt text is already the link; everything else gets a heading,
		// except inline content passed without a name.
		if (data.kind !== "fallback" && (data.label || !data.inline)) {
			box.addChild(headingComponent(data.label, theme, data.inline));
			box.addChild(new Spacer(1));
		}
		box.addChild(content);
		return box;
	});

	pi.registerTool({
		name: "present",
		label: "Present",
		description:
			"Show the user a file or URL — use this whenever the user asks to see, show, view, or read any file (image, code, text, markdown, README, logs, configs) or URL. Pulls the content, sniffs its type, and renders it inline in the transcript flowing with the messages: images via the terminal graphics protocol, text/code as syntax-highlighted lines, markdown as rendered markdown. The content never enters the conversation context — the model only sees a short text summary. When rendering isn't possible (terminal without graphics support, pull failed, text too large), falls back to a clickable URI. " +
			"Instead of uri, pass content (text) or image (an image block) to show something with no file behind it — in codemode, e.g. tools.present({ content: report, name: 'Summary' }) for markdown built from other tools' results, or tools.present({ image: block }) for an image from models.generateImages(), so the user sees it without the script writing a file or returning it to the model.",
		parameters: PresentParams,

		async execute(_toolCallId, params: PresentToolParams, _signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui") return toolResult("present is only available in TUI mode.");

			const sources = [params.uri, params.content, params.image].filter((s) => s !== undefined).length;
			if (sources !== 1) throw new Error("Pass exactly one of uri, content or image.");
			if (params.uri === undefined) return presentInline(pi, params, ctx.cwd);

			const pulled = await pull(params.uri, ctx.cwd);
			if ("error" in pulled) return presentFallback({ pi, params, ref: params.uri }, pulled.error);

			const toolCtx: PresentContext = { pi, params, ref: pulled.ref };
			const buf = pulled.buf;
			const mime = sniffMime(buf);
			if (mime) return presentImage(toolCtx, buf, mime);
			if (buf.length > MAX_TEXT_BYTES) return presentFallback(toolCtx, `text too large (${buf.length} bytes)`);
			return presentText(toolCtx, buf);
		}
	});
}
