import type { UIMessage } from "ai";
import type { InitialGenerationStatus } from "../../src/shared/initial-generation.js";

/**
 * A first build of a bakery site, step by step, as the client sees it: the
 * interview, the agent's plan, then each tool call while its input streams in,
 * while it runs, and once it returns. The tool inputs follow the real tool
 * schemas (apply_schema_plan, create_entries_batch, write_files, edit_files,
 * upload_media, validate_site). Tests read single frames; the playback harness
 * steps through all of them.
 */

type Part = UIMessage["parts"][number];
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface BuildFrame {
	status: InitialGenerationStatus;
	statusLine?: string;
	parts: Part[];
	/** A step changed the site, so the preview reloads after this frame. */
	reload?: boolean;
	/** What the preview's homepage shows at this point. */
	homepage: "scaffold" | "site";
	/** How long the frame lasts at normal speed, in milliseconds. */
	duration: number;
}

export const FIRST_BUILD_BRIEF =
	"A website for Lark & Loaf, our sourdough bakery in Leith. People should see what we bake each day and when to come in.";

export const FIRST_BUILD_PHOTOS = [
	{
		url: "https://images.unsplash.com/photo-1509440159596-0249088772ff",
		alt: "A floured sourdough loaf with an open crust",
		filename: "country-loaf.jpg",
	},
	{
		url: "https://images.unsplash.com/photo-1586444248902-2f64eddc13df",
		alt: "Rye loaves cooling on a wire rack",
		filename: "rye-rack.jpg",
	},
	{
		url: "https://images.unsplash.com/photo-1549931319-a545dcf3bc73",
		alt: "Baker shaping dough on a floured bench",
		filename: "shaping.jpg",
	},
	{
		url: "https://images.unsplash.com/photo-1555507036-ab1f4038808a",
		alt: "Croissants on a baking tray",
		filename: "croissants.jpg",
	},
	{
		url: "https://images.unsplash.com/photo-1568254183919-78a4f43a2877",
		alt: "Close-up of an airy sourdough crumb",
		filename: "crumb.jpg",
	},
	{
		url: "https://images.unsplash.com/photo-1517433670267-08bbd4be890f",
		alt: "The bakery counter in the morning",
		filename: "counter.jpg",
	},
];

const PLAN = [
	"1. A warm, local site for Lark & Loaf, a sourdough bakery in Leith, for neighbours planning their weekend bread.",
	"2. Editorial and crafty: oat-cream paper, deep rye green and a crust-orange accent, Fraunces headlines over Inter, close-up photos of crumb and flour.",
	"3. Breads, journal and pages collections, with a homepage, a bread menu, a journal and a visit page.",
].join("\n");

const SCHEMA_PLAN = {
	blockTypes: [
		{
			slug: "hero",
			label: "Hero",
			fields: [
				{ slug: "heading", label: "Heading", type: "string" },
				{ slug: "image", label: "Image", type: "image" },
			],
		},
		{
			slug: "bake_schedule",
			label: "Bake schedule",
			fields: [{ slug: "days", label: "Days", type: "json" }],
		},
		{
			slug: "quote",
			label: "Quote",
			fields: [
				{ slug: "text", label: "Text", type: "text" },
				{ slug: "credit", label: "Credit", type: "string" },
			],
		},
	],
	collections: [
		{
			slug: "breads",
			label: "Breads",
			labelSingular: "Bread",
			urlPattern: "/breads/{slug}",
			fields: [
				{ slug: "name", label: "Name", type: "string" },
				{ slug: "price", label: "Price", type: "number" },
				{ slug: "description", label: "Description", type: "text" },
				{ slug: "photo", label: "Photo", type: "image" },
				{ slug: "bake_days", label: "Bake days", type: "multiSelect" },
				{ slug: "flour", label: "Flour", type: "select" },
			],
		},
		{
			slug: "posts",
			label: "Journal",
			labelSingular: "Post",
			urlPattern: "/journal/{slug}",
			fields: [
				{ slug: "title", label: "Title", type: "string" },
				{ slug: "excerpt", label: "Excerpt", type: "text" },
				{ slug: "body", label: "Body", type: "portableText" },
				{ slug: "cover", label: "Cover", type: "image" },
			],
		},
		{
			slug: "pages",
			label: "Pages",
			labelSingular: "Page",
			urlPattern: "/{slug}",
			fields: [
				{ slug: "title", label: "Title", type: "string" },
				{ slug: "sections", label: "Sections", type: "blocks" },
			],
		},
	],
} satisfies Json;

const GLOBAL_CSS_EDITS = {
	edits: [
		{
			path: "src/styles/global.css",
			oldText:
				'\t--font-sans: ui-sans-serif, system-ui, sans-serif;\n\t--font-serif: ui-serif, Georgia, Cambria, "Times New Roman", serif;',
			newText:
				'\t--font-sans: "Inter Variable", ui-sans-serif, system-ui, sans-serif;\n\t--font-serif: "Fraunces Variable", ui-serif, Georgia, serif;',
		},
		{
			path: "src/styles/global.css",
			oldText: "\t--site-canvas: #fafaf9;\n\t--site-ink: #1c1917;",
			newText: [
				"\t--site-canvas: #f6f1e7;",
				"\t--site-ink: #1f2a22;",
				"\t--site-muted: #6b6f5f;",
				"\t--site-surface: #fffdf8;",
				"\t--site-line: #e4dccb;",
				"\t--site-brand: #2f4a3a;",
				"\t--site-on-brand: #fffdf8;",
				"\t--site-accent: #c8662d;",
			].join("\n"),
		},
	],
} satisfies Json;

const astro = (name: string) =>
	`---\nconst { title } = Astro.props;\n---\n<section class="${name.toLowerCase()}">\n\t<h2 class="font-serif text-3xl">{title}</h2>\n</section>\n`;

const BREADS = [
	"Leith country loaf",
	"Dark rye with caraway",
	"Seeded spelt",
	"Olive and rosemary fougasse",
	"Saturday porridge loaf",
	"Wholewheat tin",
	"Cardamom buns",
	"Brown butter croissant",
];

const POSTS = [
	"Why we bake through the night",
	"Meet our 12-year-old starter",
	"A week of Scottish rye",
	"How to keep your loaf fresh",
];

interface TextStep {
	kind: "text";
	text: string;
	status: InitialGenerationStatus;
}

interface ToolStep {
	kind: "tool";
	name: string;
	input: Json;
	output: Json;
	status: InitialGenerationStatus;
	/** Progress lines shown while the tool runs. */
	lines?: string[];
	/** The site changed when it returned. */
	mutates?: boolean;
	/** The homepage is real once it returned. */
	homepage?: boolean;
	/** How many streaming frames its input takes. */
	streamFrames?: number;
}

interface DataStep {
	kind: "data";
	part: Part;
	status: InitialGenerationStatus;
}

type Step = TextStep | ToolStep | DataStep;

const STEPS: Step[] = [
	{
		kind: "text",
		status: "preparing",
		text: "Lark & Loaf, a neighbourhood sourdough bakery. A few quick questions so the site feels like yours.",
	},
	{
		kind: "tool",
		name: "ask_questions",
		status: "awaiting_answers",
		input: {
			questions: [
				{
					id: "feel",
					question: "How should Lark & Loaf feel?",
					options: [{ label: "Editorial and crafty" }, { label: "Bright neighbourhood cafe" }],
				},
			],
		},
		output: { success: true },
		streamFrames: 1,
	},
	{
		kind: "data",
		status: "preparing",
		part: {
			type: "data-questionnaire-answers",
			data: { toolCallId: "call-1", answers: [{ selected: ["Editorial and crafty"], custom: "" }] },
		} as Part,
	},
	{ kind: "text", status: "building", text: PLAN },
	{
		kind: "tool",
		name: "apply_schema_plan",
		status: "building",
		input: SCHEMA_PLAN,
		output: {
			success: true,
			changed: true,
			createdBlockTypes: 3,
			createdCollections: 3,
		},
		lines: [
			"Block type Hero (1/3)...",
			"Block type Bake schedule (2/3)...",
			"Breads (1/3): field 3 of 6...",
			"Journal (2/3): field 2 of 4...",
			"Pages (3/3): field 2 of 2...",
		],
		mutates: true,
		streamFrames: 8,
	},
	{
		kind: "tool",
		name: "settings_update",
		status: "building",
		input: { title: "Lark & Loaf", tagline: "Sourdough from Leith, baked overnight" },
		output: { success: true },
		mutates: true,
		streamFrames: 1,
	},
	{
		kind: "tool",
		name: "run_cms_script",
		status: "building",
		input: { code: "await menu_create({ name: 'primary' });" },
		output: {
			success: true,
			changed: true,
			calls: 2,
			log: [
				{ tool: "menu_create", ok: true, ref: "primary" },
				{ tool: "menu_set_items", ok: true, ref: "primary" },
			],
		},
		mutates: true,
		streamFrames: 1,
	},
	{
		kind: "tool",
		name: "write_files",
		status: "building",
		input: {
			files: ["HeroBlock", "BakeScheduleBlock", "QuoteBlock", "BlockRenderer"].map((name) => ({
				path: `src/components/blocks/${name}.astro`,
				content: astro(name),
			})),
		},
		output: { success: true, changed: true },
		mutates: true,
		streamFrames: 4,
	},
	{
		kind: "tool",
		name: "edit_files",
		status: "building",
		input: GLOBAL_CSS_EDITS,
		output: { success: true, changed: true },
		mutates: true,
		streamFrames: 3,
	},
	{
		kind: "tool",
		name: "write_files",
		status: "building",
		input: {
			files: [
				{
					path: "src/layouts/SiteLayout.astro",
					content:
						'---\nimport "@fontsource-variable/fraunces";\nimport "@fontsource-variable/inter";\n---\n<html><body><slot /></body></html>\n',
				},
				{ path: "src/components/SiteHeader.astro", content: astro("SiteHeader") },
				{ path: "src/components/SiteFooter.astro", content: astro("SiteFooter") },
				{ path: "src/pages/index.astro", content: astro("Home") },
			],
		},
		output: { success: true, changed: true },
		mutates: true,
		homepage: true,
		streamFrames: 4,
	},
	{
		kind: "tool",
		name: "search_unsplash",
		status: "building",
		input: { query: "sourdough bread crust", count: 8 },
		output: { success: true, results: FIRST_BUILD_PHOTOS },
		streamFrames: 1,
	},
	{
		kind: "tool",
		name: "upload_media",
		status: "building",
		input: { images: FIRST_BUILD_PHOTOS },
		output: {
			success: true,
			count: FIRST_BUILD_PHOTOS.length,
			uploaded: FIRST_BUILD_PHOTOS.length,
		},
		lines: ["Uploading 2 of 6 photos...", "Uploading 5 of 6 photos..."],
		mutates: true,
		streamFrames: 3,
	},
	{
		kind: "tool",
		name: "create_entries_batch",
		status: "building",
		input: {
			collection: "breads",
			bodyField: "description",
			voice: "Warm, plain-spoken, proud of slow bread.",
			entries: BREADS.map((title) => ({
				title,
				brief: `What makes ${title.toLowerCase()} worth the trip.`,
			})),
		},
		output: { success: true, created: BREADS.length, total: BREADS.length },
		lines: ["Drafting entry 3 of 8...", "Drafting entry 6 of 8...", "Publishing 8 entries..."],
		mutates: true,
		streamFrames: 5,
	},
	{
		kind: "tool",
		name: "create_entries_batch",
		status: "building",
		input: {
			collection: "posts",
			bodyField: "body",
			voice: "Warm, plain-spoken, proud of slow bread.",
			entries: POSTS.map((title) => ({
				title,
				brief: `A short journal post: ${title.toLowerCase()}.`,
			})),
		},
		output: { success: true, created: POSTS.length, total: POSTS.length },
		lines: ["Drafting entry 2 of 4...", "Publishing 4 entries..."],
		mutates: true,
		streamFrames: 3,
	},
	{
		kind: "tool",
		name: "write_files",
		status: "building",
		input: {
			files: [
				{ path: "src/components/BreadCard.astro", content: astro("BreadCard") },
				{ path: "src/pages/breads/index.astro", content: astro("Breads") },
				{ path: "src/pages/breads/[slug].astro", content: astro("Bread") },
				{ path: "src/pages/journal/index.astro", content: astro("Journal") },
				{ path: "src/pages/journal/[slug].astro", content: astro("Post") },
				{ path: "src/pages/[slug].astro", content: astro("Page") },
			],
		},
		output: { success: true, changed: true },
		mutates: true,
		streamFrames: 5,
	},
	{
		kind: "tool",
		name: "validate_site",
		status: "checking",
		input: {},
		output: {
			success: true,
			publicSiteAudit: {
				success: true,
				checkedPaths: ["/", "/breads", "/journal", "/visit"],
			},
		},
		lines: ["Checking types...", "Checking 4 routes...", "Taking a screenshot..."],
		streamFrames: 1,
	},
	{
		kind: "text",
		status: "checking",
		text: "Lark & Loaf is ready: a homepage with today's bake, a bread menu, a journal and a visit page.",
	},
];

/* ------------------------------------------------------------------------ */

function size(value: Json): number {
	if (typeof value === "string") return value.length;
	if (Array.isArray(value)) return value.reduce<number>((total, item) => total + size(item), 1);
	if (value && typeof value === "object") {
		return Object.entries(value).reduce<number>(
			(total, [key, item]) => total + key.length + size(item),
			1,
		);
	}
	return 1;
}

/**
 * The first `budget` characters of a JSON value, the way a streaming parser
 * shows a tool input the model is still writing: whole earlier items, then a
 * half-written last string, and nothing past it.
 */
function cut(value: Json, budget: { left: number }): Json | undefined {
	if (budget.left <= 0) return undefined;
	if (typeof value === "string") {
		const take = Math.min(value.length, budget.left);
		budget.left -= take;
		return value.slice(0, take);
	}
	if (Array.isArray(value)) {
		budget.left -= 1;
		const items: Json[] = [];
		for (const item of value) {
			const part = cut(item, budget);
			if (part === undefined) break;
			items.push(part);
		}
		return items;
	}
	if (value && typeof value === "object") {
		budget.left -= 1;
		const object: Record<string, Json> = {};
		for (const [key, item] of Object.entries(value)) {
			budget.left -= key.length;
			const part = cut(item, budget);
			if (part === undefined) break;
			object[key] = part;
		}
		return object;
	}
	budget.left -= 1;
	return value;
}

export function partialInput(value: Json, fraction: number): Json {
	return cut(value, { left: Math.max(1, Math.floor(size(value) * fraction)) }) ?? {};
}

function toolPart(
	id: string,
	name: string,
	state: "input-streaming" | "input-available" | "output-available",
	input: Json,
	output?: Json,
): Part {
	return {
		type: "dynamic-tool",
		toolName: name,
		toolCallId: id,
		state,
		input,
		...(state === "output-available" ? { output } : {}),
	} as Part;
}

/** Every frame of the build, from the interview to the finished site. */
export function firstBuildFrames(): BuildFrame[] {
	const frames: BuildFrame[] = [];
	const done: Part[] = [];
	let homepage: BuildFrame["homepage"] = "scaffold";
	STEPS.forEach((step, index) => {
		const id = `call-${index}`;
		if (step.kind === "data") {
			done.push(step.part);
			frames.push({ status: step.status, parts: [...done], homepage, duration: 600 });
			return;
		}
		if (step.kind === "text") {
			const words = step.text.split(" ");
			const chunks = Math.min(6, Math.max(2, Math.ceil(words.length / 8)));
			for (let chunk = 1; chunk < chunks; chunk++) {
				const text = words.slice(0, Math.ceil((words.length * chunk) / chunks)).join(" ");
				frames.push({
					status: step.status,
					parts: [...done, { type: "text", text, state: "streaming" } as Part],
					homepage,
					duration: 260,
				});
			}
			done.push({ type: "text", text: step.text, state: "done" } as Part);
			frames.push({ status: step.status, parts: [...done], homepage, duration: 500 });
			return;
		}
		const streamFrames = step.streamFrames ?? 3;
		for (let frame = 1; frame <= streamFrames; frame++) {
			frames.push({
				status: step.status,
				parts: [
					...done,
					toolPart(
						id,
						step.name,
						"input-streaming",
						partialInput(step.input, frame / (streamFrames + 1)),
					),
				],
				homepage,
				duration: 320,
			});
		}
		const running = toolPart(id, step.name, "input-available", step.input);
		for (const line of step.lines ?? [""]) {
			frames.push({
				status: step.status,
				...(line ? { statusLine: line.replace(/\.\.\.$/, "…") } : {}),
				parts: [...done, running],
				homepage,
				duration: line ? 900 : 700,
			});
		}
		done.push(toolPart(id, step.name, "output-available", step.input, step.output));
		if (step.homepage) homepage = "site";
		frames.push({
			status: step.status,
			parts: [...done],
			homepage,
			...(step.mutates ? { reload: true } : {}),
			duration: 500,
		});
	});
	frames.push({ status: "ready", parts: [...done], homepage, duration: 2400 });
	return frames;
}
