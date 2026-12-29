import { describe, expect, it } from "vitest";
import { ANSWER_NOTE_TOOL, type PageNote, type PageThing } from "../src/shared/page-notes.js";
import { notesBrief, type NoteRound } from "../src/worker/builder/notes.js";

const price: PageThing = {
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
};
const hours: PageThing = {
	name: "Opening hours",
	kind: "text",
	text: "Open 9 to 5",
	mark: "src/components/Footer.astro:8:5",
	html: '<p class="hours">',
	section: "Footer",
	at: [0.5, 2400],
};
const photo: PageThing = {
	name: "Rye loaf, photo",
	kind: "photo",
	of: [1, 4],
	text: "A dark rye loaf",
	html: '<img class="photo">',
	at: [0.2, 500],
};
const on = { path: "/", width: 1280 };

const none = () => [];
/** The notes themselves, after the rules for all of them. */
const withoutRules = (brief: string) => brief.slice(brief.indexOf("\n\nNote ") + 2);

describe("what the model is told about notes", () => {
	it("says where each note is, what is there and what the owner said", () => {
		const items: PageNote[] = [
			{ id: "a", n: 1, words: "Make it £3.50", things: [price], ...on },
			{ id: "b", n: 2, words: "Too small to read", things: [hours], path: "/visit", width: 390 },
			{ id: "c", n: 3, words: "Swap these two around", things: [photo, price], ...on },
		];
		expect(withoutRules(notesBrief(items, none))).toMatchInlineSnapshot(`
			"Note 1: Cardamom bun, price, 3 of 4
			Page: /, seen 1280 px wide
			Shows: "£4.20"
			In: Today's menu, Cardamom bun
			CMS field: price
			Code: src/pages/index.astro line 17, <p class="price">
			They say: Make it £3.50

			Note 2: Opening hours
			Page: /visit, seen 390 px wide
			Shows: "Open 9 to 5"
			In: Footer
			Code: src/components/Footer.astro line 8, <p class="hours">
			They say: Too small to read

			Note 3: 2 things
			Page: /, seen 1280 px wide
			- Rye loaf, photo, 1 of 4
			  Shows: "A dark rye loaf"
			  Code: <img class="photo">
			- Cardamom bun, price, 3 of 4
			  Shows: "£4.20"
			  In: Today's menu, Cardamom bun
			  CMS field: price
			  Code: src/pages/index.astro line 17, <p class="price">
			They say: Swap these two around"
		`);
	});

	it("tells a reply what was asked, changed and answered before it", () => {
		const rounds: NoteRound[] = [
			{
				changes: [
					{
						tool: "content_update",
						input: { collection: "menu", id: "bun", data: { price: "3.80" } },
						replaced: [{ at: "menu/bun", was: { data: { price: "4.20" } } }],
					},
				],
				shared: false,
				answer: { words: "Make this cheaper", result: "done", say: "The bun is now £3.80." },
			},
			{
				changes: [
					{
						tool: "edit_file",
						input: { path: "src/pages/index.astro", oldText: "text-sm", newText: "text-lg" },
					},
				],
				shared: true,
				answer: {
					words: "No, I meant it should stand out",
					result: "done",
					say: "The price is larger.",
				},
			},
		];
		const reply: PageNote = {
			id: "a",
			n: 1,
			words: "Put it back",
			things: [{ ...price, text: "£3.80" }],
			reply: true,
			...on,
		};
		expect(withoutRules(notesBrief([reply], () => rounds))).toMatchInlineSnapshot(`
			"Note 1, a reply to what you did before: Cardamom bun, price, 3 of 4
			Page: /, seen 1280 px wide
			Shows: "£3.80"
			In: Today's menu, Cardamom bun
			CMS field: price
			Code: src/pages/index.astro line 17, <p class="price">
			They said: Make this cheaper
			You did: {"tool":"content_update","input":{"collection":"menu","id":"bun","data":{"price":"3.80"}},"replaced":[{"at":"menu/bun","was":{"data":{"price":"4.20"}}}]}
			You answered: The bun is now £3.80.
			They said: No, I meant it should stand out
			You did, for several notes at once (put back only this one's part): {"tool":"edit_file","input":{"path":"src/pages/index.astro","oldText":"text-sm","newText":"text-lg"}}
			You answered: The price is larger.
			Now they say: Put it back"
		`);
	});

	it("drops old text that would crowd out the message, and says so", () => {
		const long = { tool: "write_file", replaced: [{ at: "src/a.astro", was: "x".repeat(60_000) }] };
		const round: NoteRound = { changes: [long, long], shared: false };
		const brief = notesBrief(
			[{ id: "a", n: 1, words: "Put it back", things: [hours], reply: true, ...on }],
			() => [round],
		);
		expect(brief.length).toBeLessThan(70_000);
		expect(brief).toContain("write_file (too long to show)");
	});

	it("names the tool it must answer with", () => {
		const brief = notesBrief([{ id: "a", n: 1, words: "Why?", things: [hours], ...on }], none);
		expect(brief).toContain(`call ${ANSWER_NOTE_TOOL}`);
	});
});
