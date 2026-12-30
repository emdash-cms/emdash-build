import { describe, expect, it } from "vitest";
import {
	describesPage,
	DIRECTIONS,
	directionsPrompt,
	drawDirections,
	strongGrounds,
} from "../src/worker/directions.js";
import { checkPageLook, wantsPhotographs, type PageLook } from "../src/worker/page-look.js";
import { buildBuildPrompt } from "../src/worker/prompts.js";

const project = (n: number) =>
	`${n.toString(16).padStart(8, "0")}-4c7e-4e1b-8780-${(n * 7919).toString(16).padStart(12, "0")}`;
const ids = (n: number, brief = { text: "A bakery in Bristol", photos: true }) =>
	drawDirections(project(n), brief).map(({ id }) => id);

/** The page every site used to get: a headline beside a photo on a pale ground. */
const habit: PageLook = {
	width: 1440,
	height: 3000,
	direction: "",
	opening: {
		h1: { x: 144, y: 220, w: 520, h: 300, size: 80 },
		lead: { kind: "photo", x: 720, y: 80, w: 720, h: 640 },
		beside: true,
		photos: 1,
		photoSizes: 1,
		rows: 0,
		drawing: null,
	},
	sections: [],
	photos: [],
	onPhoto: [],
	cardRow: 0,
	figures: 0,
	signature: [],
	craft: { labels: [], tight: [], edge: 144, offEdge: [], holes: [] },
	colour: {
		strong: 0.1,
		photo: 0.2,
		deep: 0.15,
		grounds: [
			{ hex: "#f7f6f0", l: 0.97, c: 0.01, h: 95, share: 0.6 },
			{ hex: "#205b91", l: 0.46, c: 0.11, h: 250, share: 0.15 },
		],
		ground: "#f7f6f0",
		brand: null,
		photos: [],
		photoGreen: 0,
	},
};
const { opening, colour } = habit;
/** The least each direction needs, on top of the habit page. */
const followed: Record<string, Partial<PageLook>> = {
	poster: {
		opening: { ...opening, h1: { x: 40, y: 140, w: 1100, h: 320, size: 168 } },
		colour: {
			...colour,
			grounds: [...colour.grounds, { hex: "#f28f5f", l: 0.75, c: 0.14, h: 45, share: 0.15 }],
		},
	},
	"working-page": { opening: { ...opening, rows: 4 } },
	pattern: { opening: { ...opening, drawing: { x: 0, y: 72, w: 1440, h: 360, shapes: 60 } } },
	window: { opening: { ...opening, lead: { kind: "photo", x: 0, y: 80, w: 1440, h: 560 } } },
	overlap: {
		opening: {
			...opening,
			h1: { x: 144, y: 560, w: 480, h: 160, size: 64 },
			lead: { kind: "photo", x: 0, y: 80, w: 1440, h: 640 },
		},
	},
	catalogue: { opening: { ...opening, photos: 4, photoSizes: 3 } },
	"after-dark": {
		colour: {
			...colour,
			deep: 0.85,
			grounds: [{ hex: "#5e1224", l: 0.32, c: 0.105, h: 14, share: 0.7 }],
		},
	},
};

describe("directions", () => {
	it("gives a project the same direction every time, and a fallback of the other kind", () => {
		for (let n = 0; n < 200; n++) {
			const drawn = drawDirections(project(n), { text: "A bakery in Bristol", photos: true });
			expect(drawn).toHaveLength(2);
			expect(new Set(drawn.map(({ carriedBy }) => carriedBy))).toEqual(new Set(["type", "photo"]));
			expect(drawn.map(({ id }) => id)).toEqual(ids(n));
		}
	});

	it("spreads the directions evenly over projects", () => {
		const first = new Map<string, number>();
		for (let n = 0; n < 700; n++) first.set(ids(n)[0]!, (first.get(ids(n)[0]!) ?? 0) + 1);
		for (const { id } of DIRECTIONS) {
			expect(first.get(id), id).toBeGreaterThan(50);
			expect(first.get(id), id).toBeLessThan(180);
		}
	});

	it("draws only what the brief and its pictures allow", () => {
		for (let n = 0; n < 100; n++) {
			const light = ids(n, { text: "Warm and unfussy, on a light background.", photos: true });
			expect(light).not.toContain("poster");
			expect(light).not.toContain("after-dark");
			expect(light).toHaveLength(2);
			const app = ids(n, { text: "An invoicing app", photos: false });
			expect(app).not.toContain("catalogue");
			expect(app).not.toContain("overlap");
			expect(app).toHaveLength(2);
		}
		// "Light" about anything else rules nothing out.
		const lunches = Array.from({ length: 60 }, (_, n) =>
			ids(n, { text: "Light lunches", photos: true }),
		);
		expect(lunches.flat()).toContain("poster");
	});

	it("tells a brief that lays out the page from one that sets its mood", () => {
		for (const brief of [
			"Put the headline on the left and our van on the right.",
			"A hero with a full-width video, then three columns.",
			"Make it look like our old printed menu.",
		]) {
			expect(describesPage(brief), brief).toBe(true);
		}
		for (const brief of [
			"The feel is warm, handmade and unfussy. Choose fitting typography and photography.",
			"Use a calm, precise direction led by the project photographs.",
			"The festival is relaxed, coastal and late-night.",
		]) {
			expect(describesPage(brief), brief).toBe(false);
		}
	});

	it("knows which briefs photographs suit", () => {
		expect(wantsPhotographs("A bakery in Bristol")).toBe(true);
		expect(wantsPhotographs("An invoicing app for translators")).toBe(false);
		expect(wantsPhotographs("A poetry site. No photos please.")).toBe(false);
	});

	it.each(DIRECTIONS.map((direction) => [direction.id, direction] as const))(
		"tells a page that follows %s from the usual one",
		(id, direction) => {
			const missing = direction.missing(habit);
			expect(missing.length).toBeGreaterThan(0);
			expect(direction.missing({ ...habit, ...followed[id] })).toEqual([]);
			const report = checkPageLook(
				{ ...habit, direction: id },
				{ brief: "A bakery", photosAvailable: true, directions: [direction] },
			).join("\n");
			expect(report).toContain(`[direction] The page is not yet "${id}". ${missing[0]}`);
			expect(report.includes("The headline stands beside a picture")).toBe(!direction.beside);
		},
	);

	it("lets a direction gather small photographs, and run its opening past the page inset", () => {
		const photo = (key: string) => ({ key, section: 0, soft: false, x: 0, y: 0, w: 300, h: 240 });
		const report = (direction: string) =>
			checkPageLook(
				{
					...habit,
					...followed["working-page"],
					direction,
					photos: [photo("/a.jpg"), photo("/b.jpg")],
					craft: { ...habit.craft, offEdge: [{ section: 0, start: 40 }] },
				},
				{ brief: "A bakery", photosAvailable: true, directions: DIRECTIONS },
			).join("\n");
		expect(report("working-page")).not.toMatch(/\[pictures\]|starts at 40px/);
		expect(report("own")).toMatch(/\[pictures\][\s\S]*starts at 40px/);
	});

	it("wants a pattern across the page, not a drawing beside the headline", () => {
		const pattern = DIRECTIONS.find(({ id }) => id === "pattern")!;
		const loaf = { x: 710, y: 226, w: 562, h: 468, shapes: 7 };
		expect(pattern.missing({ ...habit, opening: { ...opening, drawing: loaf } }).join()).toContain(
			"show a drawing 562px by 468px with 7 shape(s)",
		);
	});

	it("holds a page to its own direction unless the brief lays the page out", () => {
		const directions = [DIRECTIONS[0]!, DIRECTIONS[3]!];
		const report = (direction: string, brief = "A bakery", beside = false) =>
			checkPageLook(
				{ ...habit, direction, opening: { ...opening, beside } },
				{ brief, photosAvailable: true, directions },
			).filter((problem) => problem.startsWith("[direction]"));
		expect(report("").join()).toContain(
			'Nothing on the page names its direction. Build it as "poster", or as "window" when the brief rules that out',
		);
		expect(report("own").join()).toContain('"own" is not this site\'s direction');
		expect(report("catalogue").join()).toContain('"catalogue" is not this site\'s direction');
		expect(report("own", "Headline on the left, our van on the right.", true)).toEqual([]);
	});

	it("starts two sites with one direction in different places", () => {
		const starts = new Map<string, Set<string>>();
		for (let n = 0; n < 300; n++) {
			const drawn = drawDirections(project(n), { text: "A jazz club", photos: true });
			for (const { id, start } of drawn) {
				expect(Boolean(start), id).toBe(id === "after-dark" || id === "pattern");
				if (!start) continue;
				starts.set(id, (starts.get(id) ?? new Set()).add(start));
				expect(directionsPrompt(drawn)).toContain(start);
			}
		}
		expect(starts.get("after-dark")?.size).toBe(6);
		expect(starts.get("pattern")?.size).toBe(6);
	});

	it("refuses the washed-out ground every dark page has", () => {
		const dark = DIRECTIONS.find(({ id }) => id === "after-dark")!;
		const teal = { hex: "#183a38", l: 0.32, c: 0.04, h: 190, share: 0.6 };
		expect(
			dark.missing({ ...habit, colour: { ...colour, deep: 0.8, grounds: [teal] } }).join(),
		).toContain("Its ground (#183a38) is the washed-out dark");
	});

	it("counts grounds a visitor would tell apart", () => {
		const ground = (hex: string, l: number, c: number, h: number) => ({ hex, l, c, h, share: 0.1 });
		const told = strongGrounds([
			ground("#f6f0dd", 0.95, 0.03, 90),
			ground("#112d31", 0.28, 0.035, 205),
			ground("#c9dd87", 0.86, 0.11, 118),
			ground("#f28f5f", 0.75, 0.14, 45),
			ground("#f09060", 0.75, 0.138, 47),
		]);
		expect(told.map(({ hex }) => hex)).toEqual(["#112d31", "#c9dd87", "#f28f5f"]);
	});

	it("puts only the project's own directions in a first build's prompt", () => {
		const directions = [DIRECTIONS[2]!, DIRECTIONS[4]!];
		const prompt = buildBuildPrompt({ directions, brief: "A bakery" });
		expect(prompt).toContain(directionsPrompt(directions, "A bakery"));
		for (const direction of DIRECTIONS) {
			expect(prompt.includes(`### \`${direction.id}\``), direction.id).toBe(
				directions.includes(direction),
			);
		}
		expect(prompt).not.toContain('data-direction="own"');
		expect(buildBuildPrompt({ directions, brief: "A full-width hero." })).toContain(
			'data-direction="own"',
		);
		expect(buildBuildPrompt({})).not.toContain("## This site's direction");
		expect(buildBuildPrompt({ editMode: true, directions })).not.toContain("### `pattern`");
	});
});
