// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { thingAt } from "../src/page/describe.js";
import { toThing } from "../src/page/thing.js";
import { BAKERY, layOut } from "./page-layout.js";

/** Press the middle of an element. */
function press(selector: string) {
	const box = document.querySelector(selector)!.getBoundingClientRect();
	return toThing(thingAt(box.left + box.width / 2, box.top + box.height / 2));
}

describe("what the owner would call it", () => {
	it.each([
		["#home", "Site name", "link"],
		["#menu-link", "Menu link, Today’s menu", "link"],
		["#em", "Headline", "text"],
		["#intro", "Introduction", "text"],
		["#go", "Button, See the menu", "button"],
		["#hero-photo", "Photo, Crusty loaf", "photo"],
		["#menu-title", "Heading, Today’s menu", "text"],
		["#bun", "Cardamom bun, name", "text"],
		["#bun-price", "Cardamom bun, price", "text"],
		["#email-label", "Label, Your email", "label"],
		["#email", "Form field, Your email", "form field"],
		["#map", "Link, by bike", "link"],
		["#copyright", "Footer, © 2026 Crumb & Crust", "text"],
	])("%s is %s", (selector, name, kind) => {
		layOut(BAKERY);
		expect(press(selector)).toMatchObject({ name, kind });
	});

	it("gives the card, then the section, then the page for the space between things", () => {
		layOut(BAKERY);
		expect(toThing(thingAt(500, 560))).toMatchObject({
			name: "Cardamom bun, whole row",
			kind: "item",
			of: [2, 3],
			item: "Cardamom bun",
			section: "Today’s menu",
		});
		expect(toThing(thingAt(700, 400))).toMatchObject({
			name: "Today’s menu, whole section",
			kind: "section",
		});
		expect(toThing(thingAt(500, 2000))).toMatchObject({ name: "Whole page", kind: "page" });
	});

	it("says enough to find the thing again", () => {
		layOut(BAKERY);
		expect(press("#bun-price")).toEqual({
			name: "Cardamom bun, price",
			kind: "text",
			of: [2, 3],
			text: "£3.50",
			field: "price",
			mark: "src/pages/index.astro:9:40",
			html: '<span style="display:block" id="bun-price" class="price" data-box="860 530 60 20">',
			item: "Cardamom bun",
			section: "Today’s menu",
			at: [0.92, 530],
		});
	});

	it("names repeated things on a page without marks", () => {
		layOut(BAKERY.replace(/ data-eb(-f)?="[^"]*"/g, ""));
		const price = press("#bun-price");
		expect(price).toMatchObject({ name: "Cardamom bun, price", of: [2, 3] });
		expect(price.mark).toBeUndefined();
	});

	it.each([
		["FRESH EVERY MORNING", "Small text, FRESH EVERY MORNING"],
		["לחם טרי בכל בוקר", "Text, לחם טרי בכל בוקר"],
		["خبز طازج كل صباح", "Text, خبز طازج كل صباح"],
		["ขนมปังสดทุกเช้า", "Text, ขนมปังสดทุกเช้า"],
		["每天早晨新鲜出炉", "Text, 每天早晨新鲜出炉"],
	])("calls words small text only when they are in capitals: %s", (words, name) => {
		layOut(`<main data-box="0 0 1000 600"><section data-box="0 0 1000 600">
			<h2 data-box="40 20 300 40">Bread</h2>
			<p id="words" data-box="40 100 300 20">${words}</p>
		</section></main>`);
		expect(press("#words").name).toBe(name);
	});

	it("prefers the button that covers a picture to the picture", () => {
		layOut(`<main data-box="0 0 1000 600"><section data-box="0 0 1000 600">
			<img alt="A loaf" data-box="0 0 1000 600">
			<button id="over" data-box="100 100 200 40">Book a table</button>
		</section></main>`);
		expect(press("#over").name).toBe("Button, Book a table");
	});
});
