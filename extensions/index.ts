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
import { Box, type Component, getCapabilities, Image, Markdown, Spacer, Text, VStack } from "@earendil-works/pi-tui";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";

const ENTRY_TYPE = "present";
const MAX_TEXT_BYTES = 200_000;
const MAX_PULL_BYTES = 20_000_000;
const IMAGE_WIDTH_RATIO = 0.75;
const CITATION_CACHE_LIMIT = 8;
const IMAGE_CACHE_LIMIT = 8;
const THEME_BG_TOKEN = "customMessageBg";
const THEME_FG_TOKEN = "toolOutput";
const THEME_HEADING_TOKEN = "mdHeading";
const HTTP_RE = /^https?:\/\//i;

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

const IMAGE_CITATION_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;

/** True when the offset sits inside a ``` fenced block (odd number of fences before it). */
function isInsideFencedCode(text: string, offset: number): boolean {
	const fences = text.slice(0, offset).match(/```/g);
	return (fences?.length ?? 0) % 2 === 1;
}

/** Split markdown into segments, expanding resolvable ![alt](path) citations into images. */
function splitCitations(text: string, baseDir: string | undefined): CitationSegment[] {
	const segments: CitationSegment[] = [];
	let last = 0;
	for (const match of text.matchAll(IMAGE_CITATION_RE)) {
		const start = match.index ?? 0;
		const image = isInsideFencedCode(text, start) ? undefined : loadCitationImage(match[1], baseDir);
		if (!image) continue;
		segments.push({ kind: "markdown", text: text.slice(last, start) });
		segments.push({ kind: "image", ...image, filename: match[1] });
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

/** Render one frontmatter value as single-line table-cell text. */
function frontmatterCell(value: unknown): string {
	let text: string;
	if (value === null || value === undefined) text = "";
	else if (value instanceof Date) text = value.toISOString();
	else if (Array.isArray(value) && value.every((v) => v === null || typeof v !== "object")) text = value.join(", ");
	else if (typeof value === "object") text = JSON.stringify(value);
	else text = String(value);
	// A cell is one line, and an unescaped pipe would split it.
	return text.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|");
}

/**
 * Replace a leading YAML frontmatter block with a Key | Value markdown table.
 * Text without frontmatter, or whose frontmatter isn't a valid YAML mapping,
 * is returned unchanged.
 */
function frontmatterToTable(text: string): string {
	if (!/^﻿?---\r?\n/.test(text)) return text;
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
	const rows = entries.map(([key, value]) => `| ${frontmatterCell(key)} | ${frontmatterCell(value)} |`);
	return ["| Key | Value |", "| --- | --- |", ...rows, "", body].join("\n");
}

/** Compose markdown segments and image components; unresolvable citations stay literal. */
function composeMarkdown(text: string, baseDir: string | undefined, theme: RenderTheme): Component {
	const mdTheme = getMarkdownTheme();
	const components = splitCitations(text, baseDir).map((segment) =>
		segment.kind === "image"
			? imageComponent({ base64: segment.base64, mime: segment.mime, filename: segment.filename }, theme)
			: new Markdown(segment.text, 0, 0, mdTheme)
	);
	return components.length === 1 ? components[0]! : new VStack(components);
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
		if (/\.mdx?$/i.test(data.label)) return composeMarkdown(frontmatterToTable(data.text), data.baseDir, theme);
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

function presentText(toolCtx: PresentContext, buf: Buffer) {
	const { pi, params, ref } = toolCtx;
	// Resolve relative image citations against the presented file's directory.
	const baseDir = HTTP_RE.test(ref) ? undefined : dirname(ref);
	pi.appendEntry<PresentEntryData>(ENTRY_TYPE, { kind: "text", label: ref, title: params.title, text: buf.toString("utf8"), baseDir });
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
