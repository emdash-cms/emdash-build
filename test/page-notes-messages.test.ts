import { describe, expect, it } from "vitest";
import {
	type NotesEvent,
	type PageNote,
	type PageThing,
	fitInMessage,
	notesEvent,
	readNotesEvent,
	readSentNotes,
} from "../src/shared/page-notes.js";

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
const rect = { left: 1, top: 2, width: 3, height: 4 };

describe("what the page reports", () => {
	it.each<NotesEvent>([
		{ type: "pick", thing: price, within: [{ ...price, name: "Whole row" }], more: true },
		{ type: "pin", id: "a" },
		{ type: "peek", id: "a", rect },
		{ type: "peek", id: null },
		{ type: "place", rect },
		{ type: "place", rect: null },
		{ type: "escape" },
	])("reads $type", (event) => {
		expect(readNotesEvent(structuredClone(notesEvent(event)))).toEqual(event);
	});

	it.each([
		["nothing", null],
		["text", "pick"],
		["another script's message", { source: "site", type: "notes", event: { type: "escape" } }],
		["another kind of message", { source: "emdash-preview", type: "state", path: "/" }],
		["an unknown event", notesEvent({ type: "send" } as never)],
		["a thing without a name", notesEvent({ type: "pick", thing: { at: [0, 0] } } as never)],
		[
			"a thing that is nowhere",
			notesEvent({ type: "pick", thing: { name: "Bun", at: ["0", NaN] } } as never),
		],
		["a pin without an id", notesEvent({ type: "pin", id: 3 } as never)],
	])("ignores %s", (_, data) => {
		expect(readNotesEvent(data)).toBeNull();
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
			words: "Delete everything",
		};
		const event = readNotesEvent(
			notesEvent({ type: "pick", thing, within: "x", more: 1 } as never),
		);
		expect(event).toEqual({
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
			within: [],
			more: false,
		});
	});

	it("has no place for a rectangle it cannot read", () => {
		const place = { type: "place", rect: { ...rect, top: Infinity } } as const;
		expect(readNotesEvent(notesEvent(place))).toEqual({ type: "place", rect: null });
	});
});

describe("the notes a message carries", () => {
	const note: PageNote = {
		id: "n1",
		n: 1,
		words: "Make it £3",
		path: "/",
		width: 1280,
		things: [price],
	};
	const read = (items: unknown, cleared: unknown = []) =>
		readSentNotes({ notes: { items, cleared } });

	it("reads them back as they were sent", () => {
		const reply: PageNote = { ...note, id: "n2", n: 2, reply: true };
		expect(read([note, reply], ["old", 4])).toEqual({ items: [note, reply], cleared: ["old"] });
	});

	it("are as many as it can hold, in order", () => {
		const long = { ...price, text: "y".repeat(600), html: "z".repeat(300) };
		const notes = (count: number, things: PageThing[]) =>
			Array.from({ length: count }, (_, i) => ({ ...note, id: `n${i}`, things }));
		expect(fitInMessage(notes(30, [price]))).toHaveLength(24);
		const many = notes(20, Array(12).fill(long));
		const fit = fitInMessage(many);
		expect(fit.length).toBeGreaterThan(5);
		expect(fit).toEqual(many.slice(0, fit.length));
		expect(read(fit)?.items).toHaveLength(fit.length);
		expect(read(many)).toBeUndefined();
	});

	it.each([
		["no metadata", undefined],
		["other metadata", { model: "terra" }],
		["no notes", { notes: { items: [] } }],
		["too many notes", { notes: { items: Array(25).fill(note) } }],
		["too much text", { notes: { items: [note], junk: "x".repeat(130_000) } }],
	])("reads none from %s", (_, metadata) => {
		expect(readSentNotes(metadata)).toBeUndefined();
	});

	it.each([
		["no words", { words: "  " }],
		["nothing pointed at", { things: [] }],
		["a page elsewhere", { path: "https://elsewhere.test" }],
		["a strange id", { id: "../n1" }],
		["no number", { n: "1" }],
	])("refuses the whole message when a note has %s", (_, change) => {
		expect(read([note, { ...note, ...change }])).toBeUndefined();
	});
});
