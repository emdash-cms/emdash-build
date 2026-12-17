import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
	deriveBuildProgress,
	isScaffoldPage,
	planLines,
	routeOf,
	swatchColor,
} from "../src/client/build-progress.js";
import { FIRST_BUILD_PHOTOS, firstBuildFrames, partialInput } from "./fixtures/first-build.js";

type Part = UIMessage["parts"][number];

const frames = firstBuildFrames();
const last = frames[frames.length - 1]!;

function tool(
	name: string,
	state: "input-streaming" | "input-available" | "output-available" | "output-error",
	input: unknown,
	output?: unknown,
): Part {
	return {
		type: "dynamic-tool",
		toolName: name,
		toolCallId: `${name}-${Math.random()}`,
		state,
		input,
		...(state === "output-available" ? { output } : {}),
		...(state === "output-error" ? { errorText: "Refused." } : {}),
	} as Part;
}

/** The first frame where the newest part is the named tool in the given state. */
function frameAt(name: string, state: string, after = 0) {
	const index = frames.findIndex((frame, at) => {
		if (at < after) return false;
		const part = frame.parts[frame.parts.length - 1] as Record<string, unknown> | undefined;
		return part?.toolName === name && part.state === state;
	});
	expect(index, `${name} ${state}`).toBeGreaterThanOrEqual(0);
	return { frame: frames[index]!, index };
}

describe("build progress", () => {
	it("reads a whole first build", () => {
		const progress = deriveBuildProgress(last.parts, { building: true });
		expect(progress.plan).toEqual([
			"A warm, local site for Lark & Loaf, a sourdough bakery in Leith, for neighbours planning their weekend bread.",
			"Editorial and crafty: oat-cream paper, deep rye green and a crust-orange accent, Fraunces headlines over Inter, close-up photos of crumb and flour.",
			"Breads, journal and pages collections, with a homepage, a bread menu, a journal and a visit page.",
		]);
		expect(progress.siteTitle).toBe("Lark & Loaf");
		expect(
			progress.collections.map(({ label, entries, state, fields }) => [
				label,
				entries,
				state,
				fields.length,
			]),
		).toEqual([
			["Breads", 8, "done", 6],
			["Journal", 4, "done", 4],
			["Pages", 0, "done", 2],
		]);
		expect(progress.collections[0]!.fields.slice(0, 2)).toEqual([
			{ label: "Name", type: "string" },
			{ label: "Price", type: "number" },
		]);
		expect(progress.blockTypes.map((block) => block.label)).toEqual([
			"Hero",
			"Bake schedule",
			"Quote",
		]);
		expect(progress.entryCount).toBe(12);
		expect(progress.entries.map((entry) => entry.title)).toEqual(
			[
				"Saturday porridge loaf",
				"Wholewheat tin",
				"Cardamom buns",
				"Brown butter croissant",
				"Why we bake through the night",
				"Meet our 12-year-old starter",
				"A week of Scottish rye",
				"How to keep your loaf fresh",
			].slice(-6),
		);
		expect(progress.photos).toHaveLength(FIRST_BUILD_PHOTOS.length);
		expect(progress.photos.every((photo) => photo.state === "done")).toBe(true);
		expect(progress.palette[0]).toEqual({ name: "Brand", value: "#2f4a3a" });
		expect(progress.palette.map((swatch) => swatch.value)).toContain("#c8662d");
		expect(progress.fonts).toEqual(["Inter", "Fraunces"]);
		expect(progress.components.map((file) => file.name)).toEqual([
			"HeroBlock",
			"BakeScheduleBlock",
			"QuoteBlock",
			"BlockRenderer",
			"SiteLayout",
			"SiteHeader",
			"SiteFooter",
			"BreadCard",
		]);
		expect(progress.pages.map((page) => page.name)).toEqual([
			"/",
			"/[slug]",
			"/breads",
			"/breads/[slug]",
			"/journal",
			"/journal/[slug]",
		]);
		expect(progress.homepageWritten).toBe(true);
		expect(progress.checks).toBe("passed");
		expect(progress.milestones).toBe(6);
		expect(progress.activity).toBeUndefined();
	});

	it("never takes the interview's text for the plan", () => {
		const interview = frames.filter(
			(frame) => frame.status === "preparing" || frame.status === "awaiting_answers",
		);
		expect(interview.length).toBeGreaterThan(0);
		for (const frame of interview) {
			expect(deriveBuildProgress(frame.parts, { building: false }).plan).toEqual([]);
		}
		// The plan streams in once the build turn has started.
		const streaming = frames.find(
			(frame) =>
				frame.status === "building" &&
				(frame.parts[frame.parts.length - 1] as { type?: string; state?: string }).type ===
					"text" &&
				(frame.parts[frame.parts.length - 1] as { state?: string }).state === "streaming",
		)!;
		const plan = deriveBuildProgress(streaming.parts, { building: true }).plan;
		expect(plan.length).toBeGreaterThan(0);
		expect(plan[0]!.startsWith("A warm, local site")).toBe(true);
		expect(deriveBuildProgress(streaming.parts, { building: false }).plan).toEqual([]);
	});

	it("shows the content model while the model is still writing it", () => {
		const { frame } = frameAt("apply_schema_plan", "input-streaming");
		const early = deriveBuildProgress(frame.parts, { building: true });
		expect(early.activity).toEqual({ section: "model", label: "Planning the content model" });
		expect(early.collections.every((collection) => collection.state === "drafting")).toBe(true);
		// Every frame of the stream grows the model without repeating a collection.
		let previous = 0;
		for (const streamed of frames.filter((candidate) => {
			const part = candidate.parts[candidate.parts.length - 1] as Record<string, unknown>;
			return part.toolName === "apply_schema_plan" && part.state === "input-streaming";
		})) {
			const { collections } = deriveBuildProgress(streamed.parts, { building: true });
			const slugs = collections.map((collection) => collection.slug);
			expect(new Set(slugs).size).toBe(slugs.length);
			expect(collections.length).toBeGreaterThanOrEqual(previous);
			previous = collections.length;
		}
		const running = deriveBuildProgress(
			frameAt("apply_schema_plan", "input-available").frame.parts,
			{
				building: true,
			},
		);
		expect(running.activity?.label).toBe("Creating the content model");
		expect(running.collections.map((collection) => collection.state)).toEqual([
			"working",
			"working",
			"working",
		]);
	});

	it("counts entries only once they are added", () => {
		const { frame } = frameAt("create_entries_batch", "input-available");
		const running = deriveBuildProgress(frame.parts, { building: true });
		expect(running.activity).toEqual({ section: "content", label: "Adding 8 entries to Breads" });
		expect(running.entryCount).toBe(0);
		expect(running.collections[0]!.entries).toBe(0);
		expect(running.entries.every((entry) => entry.state === "working")).toBe(true);

		const stopped = deriveBuildProgress(
			[
				tool(
					"create_entries_batch",
					"output-available",
					{ collection: "breads", entries: [{ title: "A" }, { title: "B" }, { title: "C" }] },
					{ success: false, created: 2, total: 3 },
				),
			],
			{ building: true },
		);
		expect(stopped.entryCount).toBe(2);
		expect(stopped.entries.map((entry) => entry.state)).toEqual(["done", "done", "failed"]);
	});

	it("names each step by what it makes", () => {
		const labelOf = (part: Part) => deriveBuildProgress([part], { building: true }).activity;
		expect(
			labelOf(
				tool("write_file", "input-available", { path: "src/pages/index.astro", content: "" }),
			),
		).toEqual({
			section: "pages",
			label: "Building the homepage",
		});
		expect(
			labelOf(tool("edit_file", "input-available", { path: "src/pages/visit.astro" })),
		).toEqual({
			section: "pages",
			label: "Refining /visit",
		});
		expect(
			labelOf(tool("write_file", "input-available", { path: "src/components/Hero.astro" })),
		).toEqual({
			section: "design",
			label: "Designing Hero",
		});
		expect(
			labelOf(tool("edit_file", "input-available", { path: "src/styles/global.css" }))?.label,
		).toBe("Styling the site");
		// A path still streaming names no file.
		expect(labelOf(tool("write_file", "input-streaming", { path: "src/comp" }))?.label).toBe(
			"Writing a file",
		);
		expect(
			labelOf(tool("upload_media", "input-available", { images: FIRST_BUILD_PHOTOS }))?.label,
		).toBe("Adding 6 photos");
		expect(labelOf(tool("search_unsplash", "input-available", { query: "rye bread" }))?.label).toBe(
			"Finding photos of rye bread",
		);
		expect(labelOf(tool("validate_site", "input-available", {}))).toEqual({
			section: "review",
			label: "Checking the site",
		});
	});

	it("keeps the newest step under way when steps run together", () => {
		const progress = deriveBuildProgress(
			[
				tool("read_files", "input-available", { paths: ["src/pages/index.astro"] }),
				tool("search_unsplash", "input-available", { query: "flour" }),
				tool("read_file", "output-available", { path: "a" }, { success: true }),
			],
			{ building: true },
		);
		expect(progress.activity?.label).toBe("Finding photos of flour");
	});

	it("thinks between steps in the section of the last one", () => {
		const progress = deriveBuildProgress(
			[
				tool(
					"apply_schema_plan",
					"output-available",
					{ collections: [{ slug: "breads" }] },
					{ success: true },
				),
				{ type: "reasoning", text: "Next the layout", state: "streaming" } as Part,
			],
			{ building: true },
		);
		expect(progress.activity).toEqual({ section: "model", label: "Thinking about the next step" });
	});

	it("leaves out writes that were refused", () => {
		const progress = deriveBuildProgress(
			[
				tool("write_file", "output-error", {
					path: "src/pages/secret.astro",
					content: ":root { --site-brand: #ff0000; }",
				}),
			],
			{ building: true },
		);
		expect(progress.pages).toEqual([]);
		expect(progress.palette).toEqual([]);
	});

	it("adds fields from a later plan without dropping the earlier ones", () => {
		const first = tool(
			"apply_schema_plan",
			"output-available",
			{
				collections: [
					{ slug: "breads", label: "Breads", fields: [{ slug: "name", type: "string" }] },
				],
			},
			{ success: true },
		);
		const later = tool(
			"apply_schema_plan",
			"output-available",
			{
				collections: [
					{ slug: "breads", label: "Breads", fields: [{ slug: "price", type: "number" }] },
				],
			},
			{ success: true },
		);
		const progress = deriveBuildProgress([first, later], { building: true });
		expect(progress.collections).toHaveLength(1);
		expect(progress.collections[0]!.fields.map((field) => field.label)).toEqual(["Name", "Price"]);

		// A later plan's half-written slug is not taken for a collection that exists.
		const streaming = tool("apply_schema_plan", "input-streaming", {
			collections: [{ slug: "bre", label: "Bre" }],
		});
		const partial = deriveBuildProgress([first, streaming], { building: true });
		expect(partial.collections.map((collection) => collection.label)).toEqual(["Breads"]);
	});

	it("counts what a CMS script added, naming entries by slug and never by id", () => {
		const progress = deriveBuildProgress(
			[
				tool(
					"run_cms_script",
					"output-available",
					{ code: "" },
					{
						success: true,
						log: [
							{ tool: "content_create", ok: true, ref: "rye-sourdough" },
							{ tool: "content_create", ok: true, ref: "01JF2Z3X4Y5W6V7U8T9S0R1Q2P" },
							{ tool: "content_create", ok: true, ref: "4f1c2a9e-1b2c-4d5e-8f90-123456789abc" },
							{ tool: "content_create", ok: false, ref: "failed-one" },
							{ tool: "upload_media", ok: true, ref: "photo" },
						],
					},
				),
			],
			{ building: true },
		);
		expect(progress.entryCount).toBe(3);
		expect(progress.entries.map((entry) => entry.title)).toEqual(["Rye sourdough"]);
		expect(progress.otherPhotos).toBe(1);
	});

	it("reads static tool parts as well as dynamic ones", () => {
		const progress = deriveBuildProgress(
			[
				{
					type: "tool-apply_schema_plan",
					toolCallId: "a",
					state: "output-available",
					input: { collections: [{ slug: "events", label: "Events" }] },
					output: { success: true },
				} as Part,
			],
			{ building: true },
		);
		expect(progress.collections.map((collection) => collection.label)).toEqual(["Events"]);
	});

	it("streams a fixture input the way a partial JSON parser would", () => {
		expect(partialInput({ a: "hello", b: ["x", "y"] }, 0.4)).toEqual({ a: "he" });
		expect(partialInput({ a: "hello", b: ["x", "y"] }, 0.95)).toEqual({ a: "hello", b: ["x"] });
		expect(partialInput({ a: "hello", b: ["x", "y"] }, 1)).toEqual({ a: "hello", b: ["x", "y"] });
	});
});

describe("plan lines", () => {
	it("drops list marks, markdown and an introducing heading", () => {
		expect(planLines("Here's the plan:\n\n1. **One** thing\n- Two\n* `Three`\n4. Four")).toEqual([
			"One thing",
			"Two",
			"Three",
		]);
		expect(planLines("## Plan\n1) A\n2) B")).toEqual(["Plan", "A", "B"]);
	});
});

describe("design tokens", () => {
	it("paints only plain colours", () => {
		expect(swatchColor("#2f4a3a")).toBe("#2f4a3a");
		expect(swatchColor("oklch(0.62 0.14 48)")).toBe("oklch(0.62 0.14 48)");
		expect(swatchColor("rgb(10 20 30 / 50%)")).toBe("rgb(10 20 30 / 50%)");
		expect(swatchColor("#fff !important")).toBe("#fff");
		expect(swatchColor("url(https://tracker.example/x.png)")).toBeUndefined();
		expect(swatchColor("var(--site-brand)")).toBeUndefined();
		expect(swatchColor("color-mix(in oklab, red, blue)")).toBeUndefined();
		expect(swatchColor("inherit")).toBeUndefined();
		expect(swatchColor("#12")).toBeUndefined();
	});

	it("finds fonts in declarations, Google Fonts links and fontsource imports", () => {
		const progress = deriveBuildProgress(
			[
				tool(
					"write_files",
					"output-available",
					{
						files: [
							{
								path: "src/styles/global.css",
								content:
									'@theme { --font-sans: system-ui, sans-serif; --font-display: "DM Serif Display", serif; }',
							},
							{
								path: "src/layouts/SiteLayout.astro",
								content:
									'<link href="https://fonts.googleapis.com/css2?family=Work+Sans:wght@400;600&amp;family=DM+Serif+Display&display=swap" rel="stylesheet" />',
							},
							{ path: "src/styles/fonts.css", content: '@import "@fontsource/space-mono";' },
						],
					},
					{ success: true },
				),
			],
			{ building: true },
		);
		expect(progress.fonts).toEqual(["DM Serif Display", "Work Sans", "Space Mono"]);
		// Fonts alone draw no palette: only colour tokens do.
		expect(progress.palette).toEqual([]);
	});

	it("resolves theme colours that point at site tokens and skips half-written ones", () => {
		const progress = deriveBuildProgress(
			[
				tool("edit_file", "input-streaming", {
					path: "src/styles/global.css",
					newText: "--site-brand: #123456;\n--color-accent: var(--site-brand);\n--site-ink: #00",
				}),
			],
			{ building: true },
		);
		const values = progress.palette.map((swatch) => swatch.value);
		expect(values[0]).toBe("#123456");
		// The unfinished ink declaration keeps the scaffold's ink.
		expect(values).toContain("#1c1917");
		expect(values).not.toContain("#00");
	});
});

describe("routes and the scaffold page", () => {
	it("maps page files to routes", () => {
		expect(routeOf("src/pages/index.astro")).toBe("/");
		expect(routeOf("src/pages/about.astro")).toBe("/about");
		expect(routeOf("src/pages/blog/index.md")).toBe("/blog");
		expect(routeOf("src/pages/blog/[slug].astro")).toBe("/blog/[slug]");
	});

	it("recognises the scaffold's placeholder homepage by its title", () => {
		expect(isScaffoldPage("New EmDash site")).toBe(true);
		expect(isScaffoldPage("New EmDash site — Lark & Loaf")).toBe(true);
		expect(isScaffoldPage("Lark & Loaf")).toBe(false);
		expect(isScaffoldPage("")).toBe(false);
	});
});
