import type { UIMessage } from "ai";

/**
 * What the first build has made so far, read from the chat parts of the
 * initial generation. The live build view draws this while the agent works.
 *
 * Tool inputs arrive while the model is still writing them, so every reader
 * here accepts partial values: a missing key, a cut-off string, an array whose
 * last item is half written. Nothing here is authoritative: the chat transcript
 * and the site itself are. This is a picture of progress, rebuilt from scratch
 * on every update, so a reload mid-build draws the same view.
 */

type Part = UIMessage["parts"][number];

export type BuildSectionId = "plan" | "model" | "design" | "content" | "pages";
export type BuildActivitySection = BuildSectionId | "review";
export type BuildItemState = "drafting" | "working" | "done" | "failed";

export interface BuildField {
	label: string;
	type?: string;
}

export interface BuildCollection {
	slug: string;
	label: string;
	fields: BuildField[];
	/** Entries known to be added to it. Entries added by a CMS script name no collection. */
	entries: number;
	state: BuildItemState;
}

export interface BuildBlockType {
	slug: string;
	label: string;
	state: BuildItemState;
}

export interface BuildEntry {
	/** Its place among every entry in the build, a stable key as the list moves on. */
	id: number;
	title: string;
	collection?: string;
	state: BuildItemState;
}

export interface BuildPhoto {
	url: string;
	alt: string;
	state: BuildItemState;
}

export interface BuildSwatch {
	name: string;
	value: string;
}

export interface BuildFile {
	/** Component name, or the route for a page. */
	name: string;
	path: string;
	state: BuildItemState;
}

export interface BuildProgress {
	/** The agent's opening plan, at most three lines. */
	plan: string[];
	/** The site title, once the agent sets it. */
	siteTitle?: string;
	collections: BuildCollection[];
	blockTypes: BuildBlockType[];
	/** Entries added, across every collection and CMS script. */
	entryCount: number;
	/** The newest entries, oldest first. */
	entries: BuildEntry[];
	photos: BuildPhoto[];
	/** Photos uploaded by CMS scripts, which report no image to show. */
	otherPhotos: number;
	palette: BuildSwatch[];
	fonts: string[];
	components: BuildFile[];
	pages: BuildFile[];
	/** A write to the homepage's source file succeeded. */
	homepageWritten: boolean;
	checks: "none" | "running" | "passed" | "failed";
	/** What the agent is doing now, when a step is under way. */
	activity?: { section: BuildActivitySection; label: string };
	/** The section the latest step belongs to: where the build is up to. */
	section: BuildActivitySection;
	/** Milestones reached, 0 to 6, for the drawing of the page being assembled. */
	milestones: number;
	/** The newest finished steps, oldest first. */
	steps: BuildStep[];
}

export interface BuildStep {
	/** Its place among every finished step, a stable key as the list moves on. */
	id: number;
	label: string;
}

export const MAX_BUILD_ENTRIES = 6;
export const MAX_BUILD_STEPS = 5;
const MAX_PLAN_LINES = 3;
const MAX_LINE = 240;
const MAX_LABEL = 80;
const MAX_PALETTE = 8;
const MAX_FONTS = 3;

/* ------------------------------------------------------------------------ */
/* Reading partial tool parts                                               */

type Phase = "streaming" | "running" | "done" | "failed";

interface ToolCall {
	name: string;
	phase: Phase;
	input: Record<string, unknown>;
	output: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function records(value: unknown): Record<string, unknown>[] {
	return list(value).filter(isRecord);
}

function clip(text: string, max = MAX_LABEL): string {
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function toolCall(part: Part): ToolCall | undefined {
	const raw = part as Record<string, unknown>;
	const type = typeof raw.type === "string" ? raw.type : "";
	const name =
		type === "dynamic-tool"
			? str(raw.toolName)
			: type.startsWith("tool-")
				? type.slice("tool-".length)
				: undefined;
	if (!name) return undefined;
	const state = raw.state;
	const input = isRecord(raw.input) ? raw.input : {};
	const output = isRecord(raw.output) ? raw.output : {};
	const phase: Phase =
		state === "input-streaming"
			? "streaming"
			: state === "output-error"
				? "failed"
				: state === "output-available"
					? output.success === false
						? "failed"
						: "done"
					: "running";
	return { name, phase, input, output };
}

function itemState(phase: Phase): BuildItemState {
	return phase === "streaming" ? "drafting" : phase === "running" ? "working" : phase;
}

/** A later state wins, except that nothing undoes something already done. */
function mergeState(before: BuildItemState, after: BuildItemState): BuildItemState {
	if (before === "done") return "done";
	return after;
}

/** "product_category" or "productCategory" → "Product category". */
export function humanize(slug: string): string {
	const words = slug
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim()
		.toLowerCase();
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug;
}

function baseName(path: string): string {
	const file = path.split("/").pop() ?? path;
	return file.replace(/\.[a-z0-9]+$/i, "");
}

/* ------------------------------------------------------------------------ */
/* The plan                                                                 */

const BUILD_TOOL_EXCLUDED = new Set(["ask_questions"]);

/** Up to three plan lines from the agent's opening text, without list or markdown marks. */
export function planLines(text: string): string[] {
	const lines: string[] = [];
	for (const raw of text.split("\n")) {
		const line = raw
			.trim()
			.replace(/^#{1,6}\s+/, "")
			.replace(/^(?:\d+[.)]|[-*•])\s+/, "")
			.replace(/\*\*|__|`/g, "")
			.trim();
		if (!line) continue;
		// A heading such as "Plan:" or "Here's my plan:" introduces the lines.
		if (lines.length === 0 && line.endsWith(":") && line.length <= 40) continue;
		lines.push(clip(line, MAX_LINE));
		if (lines.length === MAX_PLAN_LINES) break;
	}
	return lines;
}

/**
 * The plan is the text the build turn opens with: the last text before its
 * first tool call. Interview text comes before the questionnaire, or is
 * followed by the plan's own text part, so it is never the last one. Before
 * the first tool call, only text still streaming while the build runs counts.
 */
function findPlan(parts: readonly Part[], building: boolean): string[] {
	let text: { text: string; streaming: boolean } | undefined;
	for (const part of parts) {
		const raw = part as Record<string, unknown>;
		if (raw.type === "text" && typeof raw.text === "string") {
			if (raw.text.trim()) text = { text: raw.text, streaming: raw.state === "streaming" };
			continue;
		}
		if (raw.type === "data-questionnaire-answers") {
			text = undefined;
			continue;
		}
		const call = toolCall(part);
		if (!call) continue;
		if (BUILD_TOOL_EXCLUDED.has(call.name)) {
			text = undefined;
			continue;
		}
		return text ? planLines(text.text) : [];
	}
	return building && text?.streaming ? planLines(text.text) : [];
}

/* ------------------------------------------------------------------------ */
/* Design tokens                                                            */

/** The scaffold's palette (prototype/builder-cloudflare/src/styles/global.css). */
const SCAFFOLD_SITE_TOKENS: Record<string, string> = {
	canvas: "#fafaf9",
	ink: "#1c1917",
	muted: "#78716c",
	surface: "#ffffff",
	line: "#e7e5e4",
	brand: "#292524",
	"on-brand": "#ffffff",
};
const TOKEN_ORDER = ["brand", "canvas", "ink", "muted", "surface", "line", "on-brand"];

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const COLOR_FUNCTION = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)$/i;
const NAMED = /^[a-z]{3,20}$/i;

/**
 * A colour the view can paint as a swatch: hex, a colour function without
 * nested calls, or a name the browser accepts. Never `url()` or `var()`.
 */
export function swatchColor(value: string): string | undefined {
	const color = value.replace(/\s*!important\s*$/i, "").trim();
	if (HEX.test(color) || COLOR_FUNCTION.test(color)) return color;
	const keyword = color.toLowerCase();
	if (
		NAMED.test(color) &&
		!["inherit", "initial", "unset", "revert", "currentcolor"].includes(keyword)
	) {
		// Without CSS.supports (as in tests) a plain word is taken as a colour name.
		if (typeof globalThis.CSS?.supports !== "function") return color;
		return globalThis.CSS.supports("color", color) ? color : undefined;
	}
	return undefined;
}

/** Only finished declarations count: one still streaming has no `;` yet. */
const DECLARATION = /--(site|color|font)-([a-z0-9-]+)\s*:\s*([^;{}]+);/gi;
const GOOGLE_FONTS = /fonts\.googleapis\.com\/css2?\?[^"'\s)>]*/gi;
const FONTSOURCE = /@fontsource(?:-variable)?\/([a-z0-9-]+)/gi;
const GENERIC_FONTS = new Set([
	"ui-sans-serif",
	"ui-serif",
	"ui-monospace",
	"ui-rounded",
	"system-ui",
	"sans-serif",
	"serif",
	"monospace",
	"cursive",
	"fantasy",
	"math",
	"emoji",
	"inherit",
	"initial",
	"-apple-system",
	"blinkmacsystemfont",
	"segoe ui",
]);

interface Tokens {
	site: Map<string, string>;
	colors: Map<string, string>;
	fonts: string[];
	/** The agent wrote at least one colour token. */
	painted: boolean;
}

function fontName(stack: string): string | undefined {
	for (const raw of stack.split(",")) {
		const name = raw
			.trim()
			.replace(/^["']|["']$/g, "")
			.trim();
		if (!name || name.startsWith("var(")) return undefined;
		if (GENERIC_FONTS.has(name.toLowerCase())) continue;
		return name.replace(/\s+Variable$/i, "");
	}
	return undefined;
}

function addFont(tokens: Tokens, name: string | undefined) {
	if (!name) return;
	const clean = clip(name.replace(/\s+Variable$/i, "").trim(), 40);
	if (!clean || tokens.fonts.some((font) => font.toLowerCase() === clean.toLowerCase())) return;
	tokens.fonts.push(clean);
}

function readTokens(tokens: Tokens, source: string) {
	for (const match of source.matchAll(DECLARATION)) {
		const kind = match[1]?.toLowerCase();
		const name = match[2]?.toLowerCase();
		const value = match[3]?.trim();
		if (!kind || !name || !value) continue;
		if (kind === "font") {
			addFont(tokens, fontName(value));
		} else if (kind === "site") {
			tokens.site.set(name, value);
			tokens.painted = true;
		} else if (swatchColor(value)) {
			tokens.colors.set(name, value);
			tokens.painted = true;
		}
	}
	for (const match of source.matchAll(GOOGLE_FONTS)) {
		// Markup escapes the separator as &amp;.
		const query = (match[0].split("?")[1] ?? "").replaceAll("&amp;", "&");
		for (const pair of query.split("&")) {
			const [key, value] = pair.split("=");
			if (key !== "family" || !value) continue;
			let family = value.split(":")[0] ?? "";
			try {
				family = decodeURIComponent(family.replace(/\+/g, " "));
			} catch {
				continue;
			}
			addFont(tokens, family);
		}
	}
	for (const match of source.matchAll(FONTSOURCE)) {
		const slug = match[1];
		if (slug) addFont(tokens, slug.split("-").map(capitalize).join(" "));
	}
}

function capitalize(word: string): string {
	return word ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

function paletteOf(tokens: Tokens): BuildSwatch[] {
	if (!tokens.painted) return [];
	const site = new Map(Object.entries(SCAFFOLD_SITE_TOKENS));
	for (const [name, value] of tokens.site) site.set(name, value);
	const resolve = (value: string) => {
		const reference = /^var\(\s*--site-([a-z0-9-]+)\s*\)$/i.exec(value.trim());
		return reference?.[1] ? site.get(reference[1].toLowerCase()) : value;
	};
	const ordered = [
		...TOKEN_ORDER.filter((name) => site.has(name)),
		...[...site.keys()].filter((name) => !TOKEN_ORDER.includes(name)),
	];
	const swatches: BuildSwatch[] = [];
	const seen = new Set<string>();
	const add = (name: string, raw: string | undefined) => {
		const value = raw ? swatchColor(resolve(raw) ?? "") : undefined;
		if (!value) return;
		const key = value.toLowerCase().replace(/\s+/g, "");
		if (seen.has(key)) return;
		seen.add(key);
		swatches.push({ name: humanize(name), value });
	};
	for (const name of ordered) add(name, site.get(name));
	for (const [name, value] of tokens.colors) add(name, value);
	return swatches.slice(0, MAX_PALETTE);
}

/* ------------------------------------------------------------------------ */
/* Files                                                                    */

type FileKind = "page" | "component" | "style" | "other";

function normalizePath(path: string): string {
	return path.trim().replace(/^\.?\/+/, "");
}

function fileKind(path: string): FileKind {
	if (/^src\/pages\/.+\.(?:astro|md|mdx|html)$/i.test(path)) return "page";
	if (/^src\/(?:components|layouts)\/.+\.astro$/i.test(path)) return "component";
	if (/\.css$/i.test(path) || /^src\/styles\//i.test(path)) return "style";
	return "other";
}

/** src/pages/blog/[slug].astro → /blog/[slug]; index files are their folder. */
export function routeOf(path: string): string {
	const route = path
		.replace(/^src\/pages/i, "")
		.replace(/\.(?:astro|md|mdx|html)$/i, "")
		.replace(/\/index$/i, "");
	return route || "/";
}

interface FileWrite {
	path: string;
	text: string;
	/** The whole path has arrived: a later key or item has started. */
	settled: boolean;
}

/** Each file a write or edit touches, with the text it writes. */
function fileWrites(call: ToolCall): FileWrite[] {
	const streaming = call.phase === "streaming";
	const single = (input: Record<string, unknown>, textKey: string, last: boolean): FileWrite[] => {
		const path = str(input.path);
		if (!path) return [];
		const keys = Object.keys(input);
		const settled = !streaming || !last || keys.indexOf("path") < keys.length - 1;
		const text = typeof input[textKey] === "string" ? (input[textKey] as string) : "";
		return [{ path: normalizePath(path), text, settled }];
	};
	const batch = (items: Record<string, unknown>[], textKey: string) =>
		items.flatMap((item, index) => single(item, textKey, index === items.length - 1));
	switch (call.name) {
		case "write_file":
			return single(call.input, "content", true);
		case "edit_file":
			return single(call.input, "newText", true);
		case "write_files":
			return batch(records(call.input.files), "content");
		case "edit_files":
			return batch(records(call.input.edits), "newText");
		default:
			return [];
	}
}

/* ------------------------------------------------------------------------ */
/* Activity                                                                 */

const CONTENT_TOOLS =
	/^(?:create_entries_batch|run_cms_script|upload_media|search_unsplash|content_|taxonomy_|menu_|settings_|byline_)/;
const MODEL_TOOLS = /^(?:apply_schema_plan|plan_site_schema|schema_|update_blocks_field)/;
const REVIEW_TOOLS = /^(?:validate_site|view_preview|review_site_preview)$/;

function sectionOfFile(path: string): BuildSectionId {
	return fileKind(path) === "page" ? "pages" : "design";
}

function sectionOf(call: ToolCall, writes: FileWrite[]): BuildActivitySection | undefined {
	if (REVIEW_TOOLS.test(call.name)) return "review";
	if (MODEL_TOOLS.test(call.name)) return "model";
	if (CONTENT_TOOLS.test(call.name)) return "content";
	const first = writes[0];
	if (first)
		return writes.every((write) => sectionOfFile(write.path) === "pages")
			? "pages"
			: sectionOfFile(first.path);
	return undefined;
}

function count(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

function activityLabel(
	call: ToolCall,
	writes: FileWrite[],
	collectionLabel: (slug: string) => string,
): string {
	const { input } = call;
	const streaming = call.phase === "streaming";
	switch (call.name) {
		case "apply_schema_plan":
			return streaming ? "Planning the content model" : "Creating the content model";
		case "schema_create_collection": {
			const label = str(input.label) ?? str(input.slug);
			return label && !streaming
				? `Adding the ${clip(label, 40)} collection`
				: "Adding a collection";
		}
		case "schema_create_field":
			return "Adding a field";
		case "create_entries_batch": {
			const slug = str(input.collection);
			const entries = records(input.entries).length;
			const target = slug ? ` to ${collectionLabel(slug)}` : "";
			return streaming || entries === 0
				? `Writing entries${target}`
				: `Adding ${count(entries, "entry", "entries")}${target}`;
		}
		case "content_create":
			return "Adding an entry";
		case "content_update":
		case "content_publish":
			return "Updating content";
		case "run_cms_script":
			return "Adding content";
		case "upload_media": {
			const images = records(input.images).length;
			return images > 0 && !streaming
				? `Adding ${count(images, "photo", "photos")}`
				: "Adding photos";
		}
		case "search_unsplash": {
			const query = str(input.query);
			return query && !streaming ? `Finding photos of ${clip(query, 40)}` : "Finding photos";
		}
		case "settings_update":
			return "Setting up the site";
		case "menu_create":
		case "menu_set_items":
		case "menu_update":
			return "Setting up navigation";
		case "taxonomy_create":
		case "taxonomy_create_term":
			return "Organizing content";
		case "validate_site":
			return "Checking the site";
		case "view_preview":
		case "review_site_preview":
			return "Looking over the preview";
		case "read_file":
		case "read_files":
			return "Reading files";
		case "exec":
			return "Running a command";
		case "refresh_types":
			return "Refreshing content types";
		case "restart_dev_server":
			return "Restarting the preview";
	}
	const settled = writes.filter((write) => write.settled);
	if (writes.length > 0) {
		const editing = call.name.startsWith("edit_");
		// Several edits to one file are one file.
		const files = new Set(writes.map((write) => write.path)).size;
		const settledFiles = new Set(settled.map((write) => write.path));
		if (settledFiles.size === 1 && files === 1) {
			const write = settled[0]!;
			const kind = fileKind(write.path);
			if (kind === "page") {
				const route = routeOf(write.path);
				return route === "/"
					? editing
						? "Refining the homepage"
						: "Building the homepage"
					: `${editing ? "Refining" : "Building"} ${route}`;
			}
			if (kind === "style") return "Styling the site";
			return `${editing ? "Refining" : "Designing"} ${clip(baseName(write.path), 40)}`;
		}
		if (!streaming || files > 1) {
			const kinds = new Set(settled.map((write) => fileKind(write.path)));
			const only = settled.length === writes.length && kinds.size === 1 ? [...kinds][0] : undefined;
			if (only === "component") {
				return `${editing ? "Refining" : "Designing"} ${count(files, "component", "components")}`;
			}
			if (only === "page") {
				return `${editing ? "Refining" : "Building"} ${count(files, "page", "pages")}`;
			}
			if (only === "style") return "Styling the site";
			const subject =
				settled.length === writes.length ? batchSubject([...settledFiles]) : undefined;
			if (subject) return `${editing ? "Refining" : "Building"} ${subject}`;
			return `${editing ? "Editing" : "Writing"} ${count(files, "file", "files")}`;
		}
		return editing ? "Editing a file" : "Writing a file";
	}
	return humanize(call.name.replace(/^schema_/, ""));
}

/* ------------------------------------------------------------------------ */

/** "the homepage and 3 components", "2 pages and a component": what a mixed batch makes. */
function batchSubject(paths: string[]): string | undefined {
	const pages = paths.filter((path) => fileKind(path) === "page");
	const components = paths.filter((path) => fileKind(path) === "component");
	if (pages.length === 0 || components.length === 0) return undefined;
	if (pages.length + components.length < paths.length - 1) return undefined;
	const pageText =
		pages.length === 1
			? routeOf(pages[0]!) === "/"
				? "the homepage"
				: routeOf(pages[0]!)
			: count(pages.length, "page", "pages");
	return `${pageText} and ${count(components.length, "component", "components")}`;
}

/** Reads, lookups and shell commands are how the agent works, not what it makes. */
const QUIET_TOOLS = /^(?:read_|exec$|refresh_types$|restart_dev_server$)|_(?:get|list)(?:_|$)/;

/** What a finished step made, or nothing worth listing. */
function doneLabel(
	call: ToolCall,
	writes: FileWrite[],
	collectionLabel: (slug: string) => string,
): string | undefined {
	const { input, output, phase } = call;
	if (QUIET_TOOLS.test(call.name)) return undefined;
	if (phase === "failed") {
		// The agent fixes what validation finds; other failures stay in the chat.
		return call.name === "validate_site" ? "Found a few things to fix" : undefined;
	}
	switch (call.name) {
		case "apply_schema_plan":
			return "Created the content model";
		case "schema_create_collection": {
			const label = str(input.label) ?? str(input.slug);
			return label ? `Added the ${clip(label, 40)} collection` : "Added a collection";
		}
		case "schema_create_field":
			return "Added a field";
		case "settings_update":
			return "Set up the site";
		case "menu_create":
		case "menu_set_items":
		case "menu_update":
			return "Set up navigation";
		case "taxonomy_create":
		case "taxonomy_create_term":
			return "Organized content";
		case "create_entries_batch": {
			const created =
				typeof output.created === "number" ? output.created : records(input.entries).length;
			const slug = str(input.collection);
			return `Added ${count(created, "entry", "entries")}${slug ? ` to ${collectionLabel(slug)}` : ""}`;
		}
		case "content_create":
			return "Added an entry";
		case "content_update":
		case "content_publish":
			return "Updated content";
		case "run_cms_script": {
			const log = records(output.log).filter((entry) => entry.ok === true);
			const entries = log.filter((entry) => entry.tool === "content_create").length;
			const photos = log.filter((entry) => entry.tool === "upload_media").length;
			if (entries > 0) return `Added ${count(entries, "entry", "entries")}`;
			if (photos > 0) return `Added ${count(photos, "photo", "photos")}`;
			if (log.some((entry) => String(entry.tool).startsWith("menu_"))) return "Set up navigation";
			return "Updated content";
		}
		case "upload_media": {
			const uploaded =
				typeof output.uploaded === "number" ? output.uploaded : records(input.images).length;
			return `Added ${count(uploaded, "photo", "photos")}`;
		}
		case "search_unsplash": {
			const query = str(input.query);
			return query ? `Found photos of ${clip(query, 40)}` : "Found photos";
		}
		case "validate_site":
			return "Checked the site";
		case "view_preview":
		case "review_site_preview":
			return "Looked over the preview";
	}
	if (writes.length === 0) return humanize(call.name);
	const editing = call.name.startsWith("edit_");
	const paths = [...new Set(writes.map((write) => write.path))];
	const kinds = new Set(paths.map(fileKind));
	const only = kinds.size === 1 ? [...kinds][0] : undefined;
	if (paths.length === 1) {
		const path = paths[0]!;
		if (only === "page") {
			const route = routeOf(path);
			const page = route === "/" ? "the homepage" : route;
			return `${editing ? "Refined" : "Built"} ${page}`;
		}
		if (only === "style") return "Styled the site";
		return `${editing ? "Refined" : "Designed"} ${clip(baseName(path), 40)}`;
	}
	if (only === "component")
		return `${editing ? "Refined" : "Designed"} ${count(paths.length, "component", "components")}`;
	if (only === "page")
		return `${editing ? "Refined" : "Built"} ${count(paths.length, "page", "pages")}`;
	if (only === "style") return "Styled the site";
	const subject = batchSubject(paths);
	if (subject) return `${editing ? "Refined" : "Built"} ${subject}`;
	return `${editing ? "Edited" : "Wrote"} ${count(paths.length, "file", "files")}`;
}

/** A readable slug such as "rye-sourdough", not an id (a ULID, a UUID or a number). */
function isSlug(ref: string): boolean {
	return (
		/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(ref) &&
		/[a-z]/.test(ref) &&
		!/^[0-9a-z]{26}$/.test(ref) &&
		!/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(ref)
	);
}

function collectionOf(collections: BuildCollection[], slug: string): BuildCollection | undefined {
	return collections.find((collection) => collection.slug === slug);
}

/**
 * The collection a streaming plan item belongs to. Its slug may be half
 * written ("prod" for "products"), so a prefix of a known slug is that one.
 */
function matchCollection(
	collections: BuildCollection[],
	slug: string,
	settled: boolean,
): BuildCollection | undefined {
	return (
		collectionOf(collections, slug) ??
		(settled ? undefined : collections.find((collection) => collection.slug.startsWith(slug)))
	);
}

function readFields(value: unknown): BuildField[] {
	return records(value).flatMap((field) => {
		const label = str(field.label) ?? (str(field.slug) ? humanize(str(field.slug)!) : undefined);
		if (!label) return [];
		const type = str(field.type);
		return [{ label: clip(label), ...(type ? { type } : {}) }];
	});
}

function entryTitle(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	const data = isRecord(value.data) ? value.data : value;
	const title = str(data.title) ?? str(data.name) ?? str(data.label);
	return title ? clip(title) : undefined;
}

export interface BuildProgressOptions {
	/** The build turn has started, so streaming text is its plan. */
	building?: boolean;
}

export function deriveBuildProgress(
	parts: readonly Part[],
	{ building = false }: BuildProgressOptions = {},
): BuildProgress {
	const collections: BuildCollection[] = [];
	const blockTypes: BuildBlockType[] = [];
	const entries: BuildEntry[] = [];
	let entryCount = 0;
	const photos: BuildPhoto[] = [];
	let otherPhotos = 0;
	const tokens: Tokens = { site: new Map(), colors: new Map(), fonts: [], painted: false };
	const components = new Map<string, BuildFile>();
	const pages = new Map<string, BuildFile>();
	let homepageWritten = false;
	let checks: BuildProgress["checks"] = "none";
	let siteTitle: string | undefined;
	let activity: BuildProgress["activity"];
	let section: BuildActivitySection = "plan";
	const steps: BuildStep[] = [];
	let lastPart: Part | undefined;

	const collectionLabel = (slug: string) =>
		collectionOf(collections, slug)?.label ?? humanize(slug);
	const addEntry = (entry: Omit<BuildEntry, "id">) =>
		entries.push({ id: entries.length, ...entry });

	for (const part of parts) {
		lastPart = part;
		const call = toolCall(part);
		if (!call || BUILD_TOOL_EXCLUDED.has(call.name)) continue;
		const { input, output, phase } = call;
		const state = itemState(phase);
		const writes = fileWrites(call);

		switch (call.name) {
			case "apply_schema_plan": {
				const planned = records(input.collections);
				planned.forEach((item, index) => {
					const settled = phase !== "streaming" || index < planned.length - 1;
					const slug = str(item.slug) ?? str(item.label)?.toLowerCase();
					if (!slug) return;
					const label = clip(str(item.label) ?? humanize(slug));
					const fields = readFields(item.fields);
					const known = matchCollection(collections, slug, settled);
					if (!known) {
						collections.push({ slug, label, fields, entries: 0, state });
						return;
					}
					// A half-written slug may yet turn out to be another collection.
					if (!settled) return;
					known.label = label;
					if (known.state === "done") {
						// A later plan leaves existing fields in place and adds new ones.
						for (const field of fields) {
							if (!known.fields.some((existing) => existing.label === field.label)) {
								known.fields.push(field);
							}
						}
					} else {
						known.fields = fields;
					}
					known.state = mergeState(known.state, state);
				});
				for (const item of records(input.blockTypes)) {
					const slug = str(item.slug) ?? str(item.label)?.toLowerCase();
					if (!slug) continue;
					const label = clip(str(item.label) ?? humanize(slug));
					const known = blockTypes.find((block) => block.slug === slug);
					if (known) {
						known.label = label;
						known.state = mergeState(known.state, state);
					} else {
						blockTypes.push({ slug, label, state });
					}
				}
				break;
			}
			case "schema_create_collection": {
				const slug = str(input.slug);
				if (!slug) break;
				const label = clip(str(input.label) ?? humanize(slug));
				const known = collectionOf(collections, slug);
				if (known) known.state = mergeState(known.state, state);
				else collections.push({ slug, label, fields: [], entries: 0, state });
				break;
			}
			case "schema_create_field": {
				const collection = collectionOf(collections, str(input.collection) ?? "");
				const [field] = readFields([input]);
				if (collection && field && phase === "done") {
					if (!collection.fields.some((known) => known.label === field.label)) {
						collection.fields.push(field);
					}
				}
				break;
			}
			case "create_entries_batch": {
				const slug = str(input.collection);
				const items = records(input.entries);
				// A batch that stopped partway reports how many it created.
				const created =
					typeof output.created === "number"
						? Math.max(0, Math.min(items.length, output.created))
						: phase === "done"
							? items.length
							: 0;
				const settledBatch = phase === "done" || phase === "failed";
				items.forEach((item, index) => {
					const title = str(item.title);
					if (!title) return;
					addEntry({
						title: clip(title),
						...(slug ? { collection: slug } : {}),
						state: settledBatch ? (index < created ? "done" : "failed") : state,
					});
				});
				entryCount += created;
				const collection = slug ? collectionOf(collections, slug) : undefined;
				if (collection) collection.entries += created;
				break;
			}
			case "content_create": {
				const slug = str(input.collection);
				const title = entryTitle(input);
				if (title) addEntry({ title, ...(slug ? { collection: slug } : {}), state });
				if (phase === "done") {
					entryCount += 1;
					const collection = slug ? collectionOf(collections, slug) : undefined;
					if (collection) collection.entries += 1;
				}
				break;
			}
			case "run_cms_script": {
				for (const entry of records(output.log)) {
					if (entry.ok !== true) continue;
					if (entry.tool === "content_create") {
						entryCount += 1;
						const ref = str(entry.ref);
						// The log names an entry by its slug when it has one, else by an id.
						if (ref && isSlug(ref)) {
							addEntry({ title: clip(humanize(ref)), state: "done" });
						}
					} else if (entry.tool === "upload_media") {
						otherPhotos += 1;
					}
				}
				break;
			}
			case "upload_media": {
				const images = records(input.images);
				const settledUpload = phase === "done" || phase === "failed";
				const uploaded =
					typeof output.uploaded === "number"
						? output.uploaded
						: phase === "done"
							? images.length
							: 0;
				images.forEach((image, index) => {
					const url = str(image.url);
					if (!url || !/^https?:\/\//i.test(url)) return;
					photos.push({
						url,
						alt: clip(str(image.alt) ?? str(image.filename) ?? ""),
						state: settledUpload ? (index < uploaded ? "done" : "failed") : state,
					});
				});
				break;
			}
			case "settings_update": {
				const settings = isRecord(input.settings) ? input.settings : input;
				const title = str(settings.title);
				if (title && phase === "done") siteTitle = clip(title, 60);
				break;
			}
			case "validate_site":
				checks = phase === "done" ? "passed" : phase === "failed" ? "failed" : "running";
				break;
		}

		for (const write of writes) {
			// A refused write never reached the site.
			if (phase !== "failed") readTokens(tokens, write.text);
			if (!write.settled) continue;
			const kind = fileKind(write.path);
			if (kind === "page" || kind === "component") {
				const files = kind === "page" ? pages : components;
				const name = kind === "page" ? routeOf(write.path) : baseName(write.path);
				const known = files.get(write.path);
				if (!known && phase === "failed") continue;
				files.set(write.path, {
					name: clip(name, 60),
					path: write.path,
					state: known ? mergeState(known.state, state) : state,
				});
				if (kind === "page" && name === "/" && phase === "done") homepageWritten = true;
			}
		}

		if (phase === "done" || phase === "failed") {
			const label = doneLabel(call, writes, collectionLabel);
			if (label) steps.push({ id: steps.length, label });
		}

		const callSection = sectionOf(call, writes);
		if (callSection) section = callSection;
		// Independent reads can run together, so the newest step still under way wins.
		if (phase === "streaming" || phase === "running") {
			activity = {
				section: callSection ?? section,
				label: activityLabel(call, writes, collectionLabel),
			};
		}
	}

	// Writing or thinking between steps: the build is still in the last step's section.
	if (!activity && lastPart) {
		const raw = lastPart as Record<string, unknown>;
		if ((raw.type === "text" || raw.type === "reasoning") && raw.state === "streaming") {
			activity = {
				section,
				label: section === "plan" ? "Planning the site" : "Thinking about the next step",
			};
		}
	}

	const plan = findPlan(parts, building);
	const photosAdded = photos.some((photo) => photo.state === "done") || otherPhotos > 0;
	const milestones = [
		collections.some((collection) => collection.state === "done") ||
			blockTypes.some((block) => block.state === "done"),
		[...components.values()].some((file) => file.state === "done") || tokens.painted,
		homepageWritten,
		entryCount > 0,
		photosAdded,
		[...pages.values()].some((page) => page.name !== "/" && page.state === "done"),
	].filter(Boolean).length;

	const sortedPages = [...pages.values()].sort((a, b) =>
		a.name === "/" ? -1 : b.name === "/" ? 1 : a.name.localeCompare(b.name),
	);

	return {
		plan,
		...(siteTitle ? { siteTitle } : {}),
		collections,
		blockTypes,
		entryCount,
		entries: entries.slice(-MAX_BUILD_ENTRIES),
		photos,
		otherPhotos,
		palette: paletteOf(tokens),
		fonts: tokens.fonts.slice(0, MAX_FONTS),
		components: [...components.values()],
		pages: sortedPages,
		homepageWritten,
		checks,
		...(activity ? { activity } : {}),
		section,
		milestones,
		steps: steps.slice(-MAX_BUILD_STEPS),
	};
}

/** The scaffold homepage's document title starts with this, before the agent replaces it. */
export const SCAFFOLD_HOMEPAGE_TITLE = "New EmDash site";

/** Whether a page the preview reported is the scaffold's placeholder homepage. */
export function isScaffoldPage(title: string): boolean {
	return title.trim().startsWith(SCAFFOLD_HOMEPAGE_TITLE);
}
