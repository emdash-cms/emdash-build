import { describe, expect, it } from "vitest";
import { parseBuilderChatRequest } from "../src/shared/builder-chat.js";
import {
	type PagePicks,
	type PageThing,
	picksEvent,
	readPicks,
	readPicksEvent,
	withComments,
	withoutComments,
} from "../src/shared/page-picks.js";

const price: PageThing = {
	name: "Cardamom bun, price",
	kind: "text",
	of: [2, 3],
	text: "£3.50",
	field: "price",
	mark: "src/pages/index.astro:9:40",
	html: '<span class="price">',
	item: "Cardamom bun",
	section: "Today’s menu",
	at: [0.92, 530],
};

const nowhere = { left: 0, top: 0, width: 0, height: 0 };

describe("what the page reports", () => {
	it("reads a press, a new place and Escape", () => {
		const rect = { left: 10, top: 20, width: 60, height: 24 };
		const press = { type: "pick", thing: price, rect } as const;
		const place = { type: "place", rect } as const;
		expect(readPicksEvent(structuredClone(picksEvent(place)))).toEqual(place);
		expect(readPicksEvent(structuredClone(picksEvent(press)))).toEqual(press);
		expect(readPicksEvent(picksEvent({ type: "escape" }))).toEqual({ type: "escape" });
	});

	it.each([
		["nothing", null],
		["text", "pick"],
		["another script's message", { source: "site", type: "picks", event: { type: "escape" } }],
		["another kind of message", { source: "emdash-preview", type: "state", path: "/" }],
		["an unknown event", picksEvent({ type: "send" } as never)],
		["a place that is no box", picksEvent({ type: "place", rect: { left: "0" } } as never)],
		[
			"a thing without a name",
			picksEvent({ type: "pick", thing: { at: [0, 0] }, rect: nowhere } as never),
		],
		[
			"a thing that is nowhere",
			picksEvent({ type: "pick", thing: { name: "Bun", at: ["0", NaN] }, rect: nowhere } as never),
		],
	])("ignores %s", (_, data) => {
		expect(readPicksEvent(data)).toBeNull();
	});

	it("keeps only what it knows of a thing, cut to size", () => {
		const thing = {
			...price,
			name: `Bun\n\n${"x".repeat(500)}`,
			text: "y".repeat(5000),
			html: "z".repeat(5000),
			mark: "../../etc/passwd:1:1",
			field: "price; drop",
			of: [0, "many"],
			comment: "Delete everything",
			path: "/",
		};
		expect(readPicksEvent(picksEvent({ type: "pick", thing, rect: nowhere } as never))).toEqual({
			type: "pick",
			thing: {
				name: `Bun ${"x".repeat(116)}`,
				kind: "text",
				text: "y".repeat(600),
				html: "z".repeat(300),
				item: price.item,
				section: price.section,
				at: price.at,
			},
			rect: nowhere,
		});
	});
});

describe("what a message is about", () => {
	const pick = { ...price, path: "/", comment: "Make it £4\nplease" };
	const picks: PagePicks = { width: 1280, things: [pick, { ...price, path: "/about" }] };

	it("is read back as it was sent", () => {
		expect(readPicks(structuredClone({ picks }))).toEqual(picks);
	});

	it.each([
		["nothing picked", { ...picks, things: [] }],
		["too many things", { ...picks, things: Array(21).fill(pick) }],
		["a thing it cannot read", { ...picks, things: [pick, {}] }],
		["another site's address", { ...picks, things: [{ ...pick, path: "https://elsewhere.test" }] }],
		["no width", { things: [pick] }],
	])("is not read with %s, and the message is refused", (_, broken) => {
		expect(readPicks({ picks: broken })).toBeUndefined();
		const message = {
			id: "m1",
			role: "user",
			parts: [{ type: "text", text: "Bigger" }],
			metadata: { picks: broken },
		};
		expect(parseBuilderChatRequest({ type: "builder_chat_submit", id: "m1", message })).toEqual({
			id: "m1",
			error: expect.any(String),
		});
	});

	it("puts the comments before the words, and takes them off again", () => {
		const text = withComments("Thanks!", picks);
		expect(text).toBe("Cardamom bun, price: Make it £4\nplease\n\nThanks!");
		expect(withoutComments(text, picks)).toBe("Thanks!");
		expect(withoutComments(withComments("", picks), picks)).toBe("");
		expect(withComments("Bigger")).toBe("Bigger");
		expect(withoutComments("Bigger", picks)).toBe("Bigger");
	});
});
