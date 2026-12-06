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
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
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
const OBSIDIAN_CLI_TIMEOUT_MS = 5_000;
/** How many levels of ![[note]] inside embedded notes get expanded. */
const MAX_EMBED_DEPTH = 3;
const execFileAsync = promisify(execFile);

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

interface PresentToolParams {
	/** Local file path or http(s) URL. */
	uri: string;
	title?: string;
}

interface PresentEntryData {
	kind: "image" | "text" | "fallback";
	label: string;
	title?: string;
	base64?: string;
	mime?: string;
	text?: string;
	/** Directory of the presented file, for resolving relative image citations. */
	baseDir?: string;
	/** Obsidian wikilink resolutions, when the file is in a vault the Obsidian CLI knows. */
	wiki?: WikiContext;
	/** Query results of a presented Obsidian .base file, per view. */
	base?: BaseResult;
}

interface BaseResult {
	/** Vault name, for obsidian:// URIs. */
	vault: string;
	/** Rows keyed by column display name, plus `path`; null when the view's query failed. */
	views: Array<{ name?: string; rows: Array<Record<string, unknown>> | null }>;
	/** Resolutions for [[links]] in cell values. */
	wiki?: WikiContext;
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
	/** Note embed text as written (inside ![[ ]]) → embedded note path and content. */
	embeds?: Record<string, { path: string; text: string }>;
}

interface PresentContext {
	pi: ExtensionAPI;
	params: PresentToolParams;
	/** Resolved absolute path or URL of the presented reference. */
	ref: string;
}

type CitationSegment = { kind: "markdown"; text: string } | { kind: "image"; base64: string; mime: string; filename: string };

/** Structural subset of the render theme; avoids importing the concrete Theme type. */
interface RenderTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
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
function headingComponent(ref: string, theme: RenderTheme): Component {
	return new Text(theme.bold(theme.fg(THEME_HEADING_TOKEN, osc8(uriFor(ref), displayName(ref)))), 0, 0);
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
	const rows = entries.map(([key, value]) => [key, frontmatterText(value)]);
	const table = markdownTable(["Key", "Value"], rows, (cell) => linkifyWikilinks(cell, wiki, tableCell));
	return `${table}\n\n${body}`;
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
 * everything when there are no resolutions (no vault, or no Obsidian CLI).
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

/**
 * Replace each resolved ![[note]] embed (outside code) with the note's content
 * as a nested blockquote titled by a [[link]] to it, the way Obsidian shows an
 * embedded note in a framed box. Embeds inside embeds expand too, up to the
 * depth that was collected. Works inside callouts and quotes: continuation
 * lines repeat the embed line's quote markers.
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
		const body = expandEmbeds(embed.text, wiki, depth + 1)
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

/** `> [!type]± Title` opening a blockquote. */
const CALLOUT_RE = /^ {0,3}>[ \t]?\[!([^\]\s]+)\]([+-]?)[ \t]*(.*)$/;
const FENCE_RE = /^ {0,3}(```|~~~)/;

/**
 * Split markdown into top-level callouts and the markdown between them. A
 * callout runs while lines stay in its blockquote; its body has one quote
 * level removed, so callouts nested inside it surface on the next pass.
 * Fenced code is never searched.
 */
function splitCallouts(text: string): Array<CalloutBlock | MarkdownBlock> {
	const blocks: Array<CalloutBlock | MarkdownBlock> = [];
	const lines = text.split(/\r?\n/);
	let markdown: string[] = [];
	let fence: string | undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const fenceMark = FENCE_RE.exec(line)?.[1];
		if (fenceMark && (!fence || fence === fenceMark)) fence = fence ? undefined : fenceMark;
		const match = fence ? undefined : CALLOUT_RE.exec(line);
		if (!match) {
			markdown.push(line);
			continue;
		}
		const body: string[] = [];
		while (i + 1 < lines.length && /^ {0,3}>/.test(lines[i + 1]!)) body.push(lines[++i]!.replace(/^ {0,3}>[ \t]?/, ""));
		if (markdown.length > 0) blocks.push({ kind: "markdown", text: markdown.join("\n") });
		markdown = [];
		blocks.push({ kind: "callout", type: match[1]!.toLowerCase(), fold: match[2] as CalloutBlock["fold"], title: match[3]!.trim(), body: body.join("\n") });
	}
	if (markdown.length > 0) blocks.push({ kind: "markdown", text: markdown.join("\n") });
	return blocks;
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

/** Compose markdown segments and image components; unresolvable citations stay literal. */
function composeMarkdown(text: string, baseDir: string | undefined, wiki: WikiContext | undefined, theme: RenderTheme): Component {
	const mdTheme = getMarkdownTheme();
	const components: Component[] = [];
	// A blank line separates a callout box from whatever comes before or after it.
	let afterCallout = false;
	for (const block of splitCallouts(text)) {
		if (block.kind === "callout") {
			// Callout bodies compose recursively, so nested callouts become nested boxes.
			const body = block.body.trim() ? composeMarkdown(block.body, baseDir, wiki, theme) : undefined;
			if (components.length > 0) components.push(new Spacer(1));
			components.push(calloutComponent(block, body, wiki, theme, mdTheme));
			afterCallout = true;
			continue;
		}
		for (const segment of splitCitations(block.text, baseDir, wiki)) {
			if (segment.kind === "markdown" && !segment.text.trim()) continue;
			if (afterCallout) components.push(new Spacer(1));
			afterCallout = false;
			// Leading blank lines would double the spacing after a callout.
			components.push(
				segment.kind === "image"
					? imageComponent({ base64: segment.base64, mime: segment.mime, filename: segment.filename }, theme)
					: new Markdown(linkifyWikilinks(segment.text.replace(/^(?:[ \t]*\r?\n)+/, ""), wiki), 0, 0, mdTheme)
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
	mdTheme: ReturnType<typeof getMarkdownTheme>
): Component {
	const shown = rows.slice(0, MAX_TABLE_ROWS);
	const hidden = rows.length - shown.length;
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
 * An Obsidian base: one table per view, the file-name column linked to each
 * note. When a view's table is too wide, its rows show one per line with the
 * non-empty values, which reads better than squeezed columns.
 */
function baseComponent(base: BaseResult, mdTheme: ReturnType<typeof getMarkdownTheme>): Component {
	const parts: Component[] = [];
	for (const [index, view] of base.views.entries()) {
		if (index > 0) parts.push(new Spacer(1));
		const count = view.rows ? `${view.rows.length} result${view.rows.length === 1 ? "" : "s"}` : "query failed";
		parts.push(new Markdown(`**${tableCell(view.name ?? "View")}** · ${count}`, 0, 0, mdTheme));
		if (!view.rows?.length) continue;
		const header = [...new Set(view.rows.flatMap((row) => Object.keys(row)))].filter((key) => key !== "path");
		const records = view.rows.map((row) => ({
			path: typeof row.path === "string" ? row.path : undefined,
			cells: header.map((key) => frontmatterText(row[key]))
		}));
		// The cell holding the note's name links to it in Obsidian.
		const cell = (record: (typeof records)[number], i: number): string => {
			const text = record.cells[i]!;
			const isName = record.path && text && text === basename(record.path).replace(/\.md$/i, "");
			return isName ? `[${tableCell(text)}](<${obsidianUri(base, record.path!)}>)` : linkifyWikilinks(text, base.wiki, tableCell);
		};
		const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
		const toMarkdown = (shown: string[][]) =>
			[
				line(header.map(tableCell)),
				`|${" --- |".repeat(header.length)}`,
				...records.slice(0, shown.length).map((r) => line(header.map((_, i) => cell(r, i))))
			].join("\n");
		const list = records
			.slice(0, MAX_TABLE_ROWS)
			.map((r) => {
				const [first, ...rest] = header.map((key, i) => ({ key, value: r.cells[i]!, md: cell(r, i) }));
				const details = rest.filter((c) => c.value).map((c) => `${tableCell(c.key)}: ${c.md}`);
				return `- **${first!.md || "—"}**${details.length ? ` · ${details.join(" · ")}` : ""}`;
			})
			.join("\n");
		const hidden = records.length - Math.min(records.length, MAX_TABLE_ROWS);
		const listMd = list + (hidden > 0 ? `\n\n_… ${hidden} more rows not shown_` : "");
		parts.push(new Spacer(1));
		parts.push(fittedTable(header, records.map((r) => r.cells), toMarkdown, new Markdown(listMd, 0, 0, mdTheme), mdTheme));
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
		return imageComponent({ base64: data.base64, mime: data.mime, filename: data.label }, theme);
	},

	text: (data, theme) => {
		if (data.text === undefined) return undefined;
		const mdTheme = getMarkdownTheme();
		// Markdown files render as markdown; everything else as plain/highlighted
		// lines, so logs and .txt never get markdown treatment.
		if (/\.mdx?$/i.test(data.label)) return composeMarkdown(expandEmbeds(frontmatterToTable(data.text, data.wiki), data.wiki), data.baseDir, data.wiki, theme);
		if (/\.(csv|tsv)$/i.test(data.label)) return delimitedComponent(data.text, data.label, mdTheme);
		// A base without query results (no CLI, not in a vault) shows its YAML definition.
		if (/\.base$/i.test(data.label)) return data.base ? baseComponent(data.base, mdTheme) : codeComponent(data.text, "yaml", mdTheme);
		return codeComponent(data.text, getLanguageFromPath(data.label), mdTheme);
	}
};

const PresentParams = Type.Object({
	uri: Type.String({ description: "Local file path or http(s) URL to pull and render (image, code, or text)" }),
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
	const { pi, params, ref } = toolCtx;
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "fallback", label: ref, title: params.title });
	return toolResult(
		`Not rendered inline (${reason}). Open it here: ${osc8(uriFor(ref), ref)}  The content was not added to the conversation context.`,
		{ label: ref, kind: "uri-fallback", reason }
	);
}

async function presentImage(toolCtx: PresentContext, buf: Buffer, mime: string) {
	const { pi, params, ref } = toolCtx;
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
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "image", label: ref, title: params.title, base64, mime: renderMime });
	return toolResult(
		`Rendered image ${ref} (${buf.length} bytes, ${mime}) inline in the transcript. Content was not added to the conversation context.`,
		{ label: ref, kind: "image", mime }
	);
}

/** Run the Obsidian CLI; undefined when it's missing, fails, or reports an error. */
async function obsidianCli(args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("obsidian", args, { timeout: OBSIDIAN_CLI_TIMEOUT_MS, windowsHide: true });
		// The CLI reports errors on stdout with a zero exit code.
		return /^Error:/m.test(stdout) ? undefined : stdout;
	} catch {
		return undefined;
	}
}

let vaultsPromise: Promise<Array<{ name: string; root: string }>> | undefined;

/** Vaults the Obsidian CLI knows, read once per process. */
function obsidianVaults(): Promise<Array<{ name: string; root: string }>> {
	vaultsPromise ??= obsidianCli(["vaults", "verbose"]).then((out) =>
		(out ?? "")
			.split(/\r?\n/)
			.map((line) => line.split("\t"))
			.filter((cols) => cols.length === 2 && cols[0] && cols[1])
			.map(([name, root]) => ({ name: name!, root: resolve(root!) }))
	);
	return vaultsPromise;
}

/** Vault-relative path (forward slashes) when `file` is inside `root`. */
function vaultRelative(root: string, file: string): string | undefined {
	const rel = relative(root, file);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : undefined;
}

/**
 * Resolve the file's [[wikilinks]] with Obsidian's own resolver, through the
 * Obsidian CLI, so they match what Obsidian opens. Undefined when the file has
 * no wikilinks, isn't in a known vault, or the CLI is unavailable.
 */
/** The known vault containing `file` (the most specific when nested), with the file's vault-relative path. */
async function findVault(file: string): Promise<{ name: string; root: string; self: string } | undefined> {
	return (await obsidianVaults())
		.map((v) => ({ ...v, self: vaultRelative(v.root, file)! }))
		.filter((v) => v.self)
		.sort((a, b) => b.root.length - a.root.length)[0];
}

/**
 * Query every view of a .base file through the Obsidian CLI. View names come
 * from the file itself (`base:views` only reads the active file). Undefined
 * when the file isn't in a known vault or no query succeeds.
 */
async function queryBase(text: string, file: string): Promise<BaseResult | undefined> {
	const vault = await findVault(file);
	if (!vault) return undefined;
	let views: Array<{ name?: string }> = [{}];
	try {
		// parseFrontmatter is the YAML parser on hand; a bare .base is wrapped to look like frontmatter.
		const declared = parseFrontmatter<{ views?: unknown }>(`---\n${text}\n---\n`).frontmatter.views;
		if (Array.isArray(declared) && declared.length > 0) {
			views = declared.map((v) => ({ name: typeof v?.name === "string" ? v.name : undefined }));
		}
	} catch {
		// Unparseable YAML: query the default view and let Obsidian report problems.
	}
	const results = await Promise.all(
		views.map(async (view) => {
			const viewArg = view.name ? [`view=${view.name}`] : [];
			const out = await obsidianCli([`vault=${vault.name}`, "base:query", `path=${vault.self}`, ...viewArg, "format=json"]);
			try {
				const rows = JSON.parse(out ?? "");
				return { name: view.name, rows: Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : null };
			} catch {
				return { name: view.name, rows: null };
			}
		})
	);
	if (!results.some((view) => view.rows)) return undefined;
	// Link properties come back as "[[Note]]" strings; resolve them so cells can link.
	const cellText = results
		.flatMap((view) => (view.rows ?? []).slice(0, MAX_TABLE_ROWS))
		.flatMap((row) => Object.values(row).map(frontmatterText))
		.filter((value) => value.includes("[["))
		.join("\n");
	const wiki = await resolveWikilinks(cellText, file, true);
	return { vault: vault.name, views: results, wiki };
}

/**
 * Resolve wikilinks for `file`: its own content as Obsidian reads it, or with
 * `scanOnly`, just the given text (links only, no embeds; e.g. base cells).
 */
async function resolveWikilinks(text: string, file: string, scanOnly = false): Promise<WikiContext | undefined> {
	if (![...text.matchAll(CODE_OR_WIKILINK_RE)].some((match) => match[1] !== undefined)) return undefined;
	const vault = await findVault(file);
	if (!vault) return undefined;
	const args = [JSON.stringify(vault.self), scanOnly ? 0 : MAX_EMBED_DEPTH, ...(scanOnly ? [JSON.stringify(text)] : [])];
	const code = `(${collectWikilinks.toString()})(${args.join(", ")})`;
	const out = await obsidianCli([`vault=${vault.name}`, "eval", `code=${code}`]);
	try {
		const { links, embeds } = JSON.parse(out!.replace(/^\s*=>\s*/, "")) as Pick<WikiContext, "links" | "embeds">;
		return { vault: vault.name, root: vault.root, self: vault.self!, links, embeds };
	} catch {
		return undefined;
	}
}

/**
 * Runs inside Obsidian (sent as source through `obsidian eval`), so it must be
 * self-contained. Starting from the presented note, resolves every wikilink
 * with Obsidian's resolver and reads each note embed's content (whole note
 * without frontmatter, a heading's section, or a ^block), following embeds
 * inside embeds up to `maxDepth` levels. Keys are the link text as written.
 */
async function collectWikilinks(self: string, maxDepth: number, text?: string): Promise<string> {
	// The Obsidian app global only exists where this runs.
	const app = (globalThis as any).app;
	const re = /```[\s\S]*?(?:```|$)|`[^`\n]+`|(!?)\[\[([^[\]\n]+?)\]\]/g;
	const links: Record<string, string | null> = {};
	const embeds: Record<string, { path: string; text: string }> = {};
	const parse = (inner: string) => {
		const target = /^(.*?)(?:\\?\|.*)?$/.exec(inner)?.[1] ?? "";
		const hash = target.indexOf("#");
		return { path: (hash < 0 ? target : target.slice(0, hash)).trim(), sub: hash < 0 ? "" : target.slice(hash + 1).trim() };
	};
	const section = (text: string, cache: any, sub: string): string | null => {
		if (sub.startsWith("^")) {
			const block = cache?.blocks?.[sub.slice(1).toLowerCase()];
			if (!block) return null;
			return text.slice(block.position.start.offset, block.position.end.offset).replace(/\s*\^[\w-]+\s*$/, "");
		}
		if (!sub) return text.slice(cache?.frontmatterPosition?.end.offset ?? 0);
		const want = sub.split("#").pop()!.trim().toLowerCase();
		const headings: any[] = cache?.headings ?? [];
		const i = headings.findIndex((h) => h.heading.trim().toLowerCase() === want);
		if (i < 0) return null;
		const next = headings.slice(i + 1).find((h) => h.level <= headings[i].level);
		return text.slice(headings[i].position.start.offset, next ? next.position.start.offset : text.length);
	};
	const visit = async (file: any, text: string, depth: number) => {
		for (const match of text.matchAll(re)) {
			const inner = match[2];
			if (inner === undefined) continue;
			const { path, sub } = parse(inner);
			const dest = path ? app.metadataCache.getFirstLinkpathDest(path, file.path) : file;
			if (path) links[path] = dest ? dest.path : null;
			if (!match[1] || !dest || dest.extension !== "md" || depth >= maxDepth || inner in embeds) continue;
			const body = section(await app.vault.cachedRead(dest), app.metadataCache.getFileCache(dest), sub);
			if (body === null) continue;
			embeds[inner] = { path: dest.path, text: body.trim() };
			await visit(dest, body, depth + 1);
		}
	};
	const root = app.vault.getAbstractFileByPath(self);
	if (root) await visit(root, text ?? (await app.vault.cachedRead(root)), 0);
	return JSON.stringify({ links, embeds });
}

async function presentText(toolCtx: PresentContext, buf: Buffer) {
	const { pi, params, ref } = toolCtx;
	const text = buf.toString("utf8");
	const local = !HTTP_RE.test(ref);
	// Resolve relative image citations against the presented file's directory.
	const baseDir = local ? dirname(ref) : undefined;
	const wiki = local && /\.mdx?$/i.test(ref) ? await resolveWikilinks(text, ref) : undefined;
	const base = local && /\.base$/i.test(ref) ? await queryBase(text, ref) : undefined;
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "text", label: ref, title: params.title, text, baseDir, wiki, base });
	return toolResult(
		`Rendered text from ${ref} (${buf.length} bytes) inline in the transcript. Content was not added to the conversation context.`,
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
		// The fallback alt text is already the link; everything else gets a heading.
		if (data.kind !== "fallback") {
			box.addChild(headingComponent(data.label, theme));
			box.addChild(new Spacer(1));
		}
		box.addChild(content);
		return box;
	});

	pi.registerTool({
		name: "present",
		label: "Present",
		description:
			"Show the user a file or URL — use this whenever the user asks to see, show, view, or read any file (image, code, text, markdown, README, logs, configs) or URL. Pulls the content, sniffs its type, and renders it inline in the transcript flowing with the messages: images via the terminal graphics protocol, text/code as syntax-highlighted lines, markdown as rendered markdown. The content never enters the conversation context — the model only sees a short text summary. When rendering isn't possible (terminal without graphics support, pull failed, text too large), falls back to a clickable URI.",
		parameters: PresentParams,

		async execute(_toolCallId, params: PresentToolParams, _signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui") return toolResult("present is only available in TUI mode.");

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
