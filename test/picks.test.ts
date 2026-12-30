import { describe, expect, it } from "vitest";
import type { PagePick } from "../src/shared/page-picks.js";
import { picksBrief } from "../src/worker/builder/picks.js";

const price: PagePick = {
	name: "Cardamom bun, price",
	kind: "text",
	of: [3, 4],
	text: "£4.20",
	field: "price",
	mark: "src/pages/index.astro:17:3",
	html: '<p class="price">',
	item: "Cardamom bun",
	section: "Today's menu",
	at: [0.4, 820],
	path: "/visit",
	comment: "make it £4.50",
};
const photo: PagePick = {
	name: "Rye loaf, photo",
	kind: "photo",
	text: "A dark rye loaf",
	html: '<img class="photo">',
	at: [0.2, 500],
	path: "/",
};

describe("what the model is told about things that were picked", () => {
	it("says what each is, where it shows and where it is written", () => {
		const brief = picksBrief({ width: 390, things: [price, photo] });
		expect(brief.slice(0, brief.indexOf("\n\n"))).toMatchInlineSnapshot(`
			"The owner picked this on the page for the message above.
			Seen 390 px wide
			- Cardamom bun, price, 3 of 4
			  Their comment: "make it £4.50"
			  On: /visit
			  Shows: "£4.20"
			  In: Today's menu, Cardamom bun
			  CMS field: price
			  Code: src/pages/index.astro line 17, <p class="price">
			- Rye loaf, photo
			  On: /
			  Shows: "A dark rye loaf"
			  Code: <img class="photo">"
		`);
	});
});
