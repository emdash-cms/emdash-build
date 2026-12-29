// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import type { PageThing } from "../src/shared/page-notes.js";
import { thingAt } from "../src/page/describe.js";
import { findThing } from "../src/page/find.js";
import { toThing } from "../src/page/thing.js";
import { layOut } from "./page-layout.js";

const BUNS: [string, string][] = [
	["Rye loaf", "£5.00"],
	["Cardamom bun", "£3.50"],
	["Fruit tart", "£3.50"],
];

/** A page with a list from one loop, and two paragraphs written by hand. */
function draw({
	buns = BUNS,
	line = 9,
	marks = true,
	paragraphs = ["We bake through the night.", "Come by before noon."],
	heading = "Today’s menu",
} = {}) {
	const mark = (at: string, field?: string) =>
		marks ? `data-eb="src/pages/index.astro:${at}" ${field ? `data-eb-f="${field}"` : ""}` : "";
	layOut(`<main data-box="0 0 1000 900">
		<section data-box="0 0 1000 500">
			<h2 id="heading" ${mark(`${line}:1`)} data-box="40 20 300 40">${heading}</h2>
			<ul data-box="40 100 900 400">${buns
				.map(
					([name, price], i) => `<li ${mark(`${line + 1}:3`)} data-box="40 ${100 + i * 80} 900 80">
						<strong style="display:block" ${mark(`${line + 1}:9`, "title")} data-box="40 ${110 + i * 80} 200 20">${name}</strong>
						<span style="display:block" ${mark(`${line + 1}:40`, "price")} data-box="860 ${110 + i * 80} 60 20">${price}</span>
					</li>`,
				)
				.join("")}</ul>
		</section>
		<section data-box="0 500 1000 400">
			<h2 ${mark(`${line + 5}:1`)} data-box="40 520 300 40">Our story</h2>
			${paragraphs.map((text, i) => `<p ${mark(`${line + 6 + i}:1`)} data-box="40 ${600 + i * 60} 400 20">${text}</p>`).join("")}
		</section>
	</main>`);
}

const bunName: [number, number] = [100, 200];
const bunPrice: [number, number] = [890, 200];
const bunRow: [number, number] = [500, 200];
const paragraph: [number, number] = [100, 610];

const at = ([x, y]: [number, number]): PageThing => toThing(thingAt(x, y));
const found = (thing: PageThing) => findThing(thing)?.el ?? null;
const words = (thing: PageThing) => found(thing)?.textContent?.replace(/\s+/g, " ").trim() ?? null;

describe.each([
	["with marks", true],
	["without marks", false],
])("finding a thing again, %s", (_, marks) => {
	it.each([bunName, bunPrice, bunRow, paragraph])("is exact on the same page (%i, %i)", (x, y) => {
		draw({ marks });
		const named = thingAt(x, y);
		expect(found(toThing(named))).toBe(named.el);
	});

	it("follows an item that moved in the list, on other lines", () => {
		draw({ marks });
		const price = at(bunPrice);
		draw({ marks, line: 30, buns: [BUNS[1]!, BUNS[2]!, BUNS[0]!] });
		expect(found(price)?.parentElement?.textContent).toContain("Cardamom bun");
	});

	it("finds a price that changed, on other lines", () => {
		draw({ marks });
		const price = at(bunPrice);
		draw({ marks, line: 30, buns: BUNS.map(([name, p]) => [name, p === "£3.50" ? "£4" : p]) });
		expect(words(price)).toBe("£4");
		expect(found(price)?.parentElement?.textContent).toContain("Cardamom bun");
	});

	it("finds an item under its new name", () => {
		draw({ marks });
		const things = [bunName, bunPrice, bunRow].map(at);
		draw({ marks, buns: [BUNS[0]!, ["Cinnamon knot", "£3.50"], BUNS[2]!] });
		expect(things.map(words)).toEqual(["Cinnamon knot", "£3.50", "Cinnamon knot £3.50"]);
		expect(found(things[1]!)?.parentElement?.textContent).toContain("Cinnamon knot");
	});

	it("does not take the next item for one that was removed", () => {
		draw({ marks });
		const things = [bunName, bunPrice, bunRow].map(at);
		draw({ marks, buns: [BUNS[0]!, BUNS[2]!] });
		expect(things.map(found)).toEqual([null, null, null]);
	});

	it("does not take another item's words for the price that was removed from this one", () => {
		draw({ marks });
		const price = at(bunPrice);
		found(price)!.remove();
		expect(found(price)).toBeNull();
	});

	it("finds words that were rewritten where they were, and a heading that names its section", () => {
		draw({ marks });
		const [text, heading] = [at(paragraph), at([100, 40])];
		draw({
			marks,
			paragraphs: ["Every loaf takes two days.", "Come by before noon."],
			heading: "On the counter",
		});
		expect([text, heading].map(words)).toEqual(["Every loaf takes two days.", "On the counter"]);
	});

	it("finds the same words after something above them was removed", () => {
		draw({ marks });
		const second = at([100, 670]);
		draw({ marks, paragraphs: ["Come by before noon."] });
		expect(words(second)).toBe("Come by before noon.");
	});
});

/** The timetable of a gym: each class is a title, a time and a price, and some are on twice. */
function drawClasses(classes: [string, string, string][]) {
	layOut(`<main data-box="0 0 1000 900"><section data-box="0 0 1000 500">
		<h2 data-box="40 20 300 40">Timetable</h2>
		<div data-box="40 100 900 400">${classes
			.map(
				(
					words,
					i,
				) => `<div class="row" data-eb="src/pages/index.astro:9:1" data-box="40 ${100 + i * 80} 900 80">
					${["title", "time", "price"].map((field, n) => `<p data-eb="src/pages/index.astro:${10 + n}:1" data-eb-f="${field}" data-box="${40 + n * 300} ${110 + i * 80} 200 20">${words[n]}</p>`).join("")}
				</div>`,
			)
			.join("")}</div>
	</section></main>`);
}

it("stays on the first of two items with one title when its words change", () => {
	const classes: [string, string, string][] = [
		["Yoga", "09:00", "£12"],
		["Pilates", "11:00", "£14"],
		["Yoga", "18:00", "£12"],
	];
	drawClasses(classes);
	const price = at([700, 120]);
	drawClasses([["Yoga", "09:00", "£15"], classes[1]!, classes[2]!]);
	expect(words(price)).toBe("£15");
});

it("does not take a card in another list for one that was removed", () => {
	const list = (titles: string[], left: number, width: number) =>
		titles
			.map(
				(title, i) => `<div data-box="${left} ${100 + i * 200} ${width} 100">
					<h3 data-box="${left} ${100 + i * 200} ${width} 20">${title}</h3>
					<p data-box="${left} ${140 + i * 200} ${width} 20">What there is to say about it.</p>
				</div>`,
			)
			.join("");
	const drawLists = (visits: string[]) =>
		layOut(`<main data-box="0 0 1000 900"><section data-box="0 0 1000 900">
			<h2 data-box="0 0 300 40">Visit us</h2>
			<div>${list(visits, 0, 300)}</div><aside>${list(["Weekdays", "Saturday"], 500, 480)}</aside>
		</section></main>`);
	drawLists(["New here?", "Out of hours?"]);
	const card = at([100, 130]);
	expect(card).toMatchObject({ name: "New here?, whole item", of: [1, 2] });
	expect(at([700, 130])).toMatchObject({ name: "Weekdays, whole row", of: [1, 2] });
	drawLists(["Out of hours?"]);
	expect(words(card)).toBeNull();
});

it("stays on words that change while something else says what they said", () => {
	const drawPost = (lead: string) =>
		layOut(`<main data-box="0 0 1000 900"><section data-box="0 0 1000 900">
			<h1 data-box="40 20 300 40">Garden path</h1>
			<p class="lead" data-eb="src/pages/post.astro:12:3" data-box="40 100 600 20">${lead}</p>
			<p data-box="40 200 600 20">A green route through the park.</p>
		</section></main>`);
	drawPost("A green route through the park.");
	const lead = at([100, 110]);
	drawPost("Quite another line.");
	expect(words(lead)).toBe("Quite another line.");
});

it.each([
	["with marks", true],
	["without marks", false],
])("reads twice as much of a list twice as long, and no more, %s", (_, marks) => {
	const reads = (count: number) => {
		draw({ marks, buns: Array.from({ length: count }, (_, i) => [`Loaf ${i}`, `£${i}.50`]) });
		const thing = at(bunPrice);
		const spies = [
			vi.spyOn(window, "getComputedStyle"),
			vi.spyOn(Element.prototype, "getClientRects"),
			vi.spyOn(Element.prototype, "getBoundingClientRect"),
			vi.spyOn(Element.prototype, "matches"),
		];
		found(thing);
		const calls = spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
		for (const spy of spies) spy.mockRestore();
		return calls;
	};
	expect(reads(60) / reads(30)).toBeLessThan(2.2);
});

it("finds things pointed at with marks on a page that has lost them", () => {
	draw();
	const things = [bunName, bunPrice, bunRow, paragraph].map(at);
	draw({ marks: false });
	expect(things.map(words)).toEqual([
		"Cardamom bun",
		"£3.50",
		"Cardamom bun £3.50",
		"We bake through the night.",
	]);
});
