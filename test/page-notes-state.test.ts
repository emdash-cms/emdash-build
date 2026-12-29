import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { shortName, workOutNotes, type KeptNotes } from "../src/client/page-notes/notes.js";
import type { NoteAnswer, PageNote, PageThing } from "../src/shared/page-notes.js";

const thing: PageThing = { name: "Cardamom bun, price", kind: "text", html: "<p>", at: [0.5, 10] };
const item = (id: string, n: number, more: Partial<PageNote> = {}): PageNote => ({
	id,
	n,
	words: `words ${id}`,
	path: "/",
	width: 1000,
	things: [thing],
	...more,
});
const sent = (id: string, items: PageNote[], cleared: string[] = []): UIMessage => ({
	id,
	role: "user",
	parts: [{ type: "text", text: "notes" }],
	metadata: { notes: { items, cleared } },
});
const said = (id: string, text = "ok"): UIMessage => ({
	id,
	role: "user",
	parts: [{ type: "text", text }],
});
const answers = (id: string, given: NoteAnswer[], more: object = {}): UIMessage => ({
	id,
	role: "assistant",
	parts: given.map((input, index) => ({
		type: "dynamic-tool",
		toolName: "answer_note",
		toolCallId: `${id}-${index}`,
		state: "output-available",
		input,
		output: {},
		...more,
	})) as UIMessage["parts"],
});
const done = (note: number, say = `did ${note}`): NoteAnswer => ({ note, result: "done", say });

function states({
	messages = [],
	running = false,
	pending = [],
	kept = {},
}: {
	messages?: UIMessage[];
	running?: boolean;
	pending?: string[];
	kept?: Partial<KeptNotes>;
}) {
	return workOutNotes({
		messages,
		running,
		pending: new Set(pending),
		kept: { unsent: [], sent: {}, deleted: [], typed: {}, ...kept },
	});
}
const brief = (notes: ReturnType<typeof states>) =>
	notes.filter((note) => !note.gone).map((note) => `${note.n} ${note.id} ${note.state}`);

describe("how each note is going", () => {
	const two = sent("m1", [item("a", 1), item("b", 2)]);

	it.each<[string, Parameters<typeof states>[0], string[]]>([
		["written and not sent", { kept: { unsent: [item("a", 0)] } }, ["1 a unsent"]],
		[
			"sent, and the chat does not have it yet",
			{ pending: ["m1"], kept: { sent: { m1: { items: [item("a", 1)], cleared: [] } } } },
			["1 a next"],
		],
		[
			"shown in the chat before it is saved",
			{ messages: [two], pending: ["m1"] },
			["1 a next", "2 b next"],
		],
		["being worked on", { messages: [two], running: true }, ["1 a working", "2 b next"]],
		[
			"the first is done",
			{ messages: [two, answers("r", [done(1)])], running: true },
			["1 a done", "2 b working"],
		],
		[
			"a question answered and a note that did not work",
			{
				messages: [
					two,
					answers("r", [
						{ note: 1, result: "answered", say: "It says when you open." },
						{ note: 2, result: "not_done", say: "Tell me the price." },
					]),
				],
			},
			["1 a done", "2 b failed"],
		],
		["stopped half way", { messages: [two, answers("r", [done(1)])] }, ["1 a done", "1 b unsent"]],
		[
			"stopped while it waited",
			{ kept: { sent: { m1: { items: [item("a", 4)], cleared: ["z"] } } } },
			["1 a unsent"],
		],
		[
			"a refused answer is no answer",
			{ messages: [two, answers("r", [done(1)], { output: { success: false } })], running: true },
			["1 a working", "2 b next"],
		],
		[
			"an answer still being written is no answer",
			{ messages: [two, answers("r", [done(1)], { state: "input-streaming" })], running: true },
			["1 a working", "2 b next"],
		],
		[
			"another message is being worked on",
			{ messages: [two, answers("r", [done(1)]), said("m2")], running: true },
			["1 a done", "1 b unsent"],
		],
		[
			"a message that waits behind the running one",
			{
				messages: [two],
				running: true,
				pending: ["m2"],
				kept: { sent: { m2: { items: [item("c", 3)], cleared: [] } } },
			},
			["1 a working", "2 b next", "3 c next"],
		],
	])("%s", (_name, input, expected) => {
		expect(brief(states(input))).toEqual(expected);
	});

	it("keeps the last of two answers to one note", () => {
		const [note] = states({
			messages: [sent("m1", [item("a", 1)]), answers("r", [done(1, "first"), done(1, "second")])],
		});
		expect(note?.talk).toEqual([{ who: "agent", text: "second" }]);
	});

	it("carries the talk of a note through its replies", () => {
		const messages = [
			two,
			answers("r1", [done(1), done(2)]),
			sent("m2", [item("b", 2, { reply: true, words: "no, put it back" })]),
		];
		const talk = [
			{ who: "agent", text: "did 2" },
			{ who: "owner", text: "no, put it back" },
		];
		const working = states({ messages, running: true })[1]!;
		expect(working).toMatchObject({ n: 2, words: "words b", state: "working", talk });

		const stopped = states({ messages })[1]!;
		expect(stopped).toMatchObject({ n: 2, state: "failed" });
		expect(stopped.talk.at(-1)).toEqual({
			who: "agent",
			text: "Stopped before this was done. Say it again to try.",
		});
	});

	it("numbers the notes to send from one, whatever is being done, and closes gaps", () => {
		const unsent = [item("c", 0), item("d", 0)];
		const during = { messages: [two], running: true };
		expect(brief(states({ ...during, kept: { unsent } }))).toEqual([
			"1 a working",
			"2 b next",
			"1 c unsent",
			"2 d unsent",
		]);
		expect(brief(states({ ...during, kept: { unsent: unsent.slice(1) } }))).toEqual([
			"1 a working",
			"2 b next",
			"1 d unsent",
		]);
	});

	it("lets finished pins leave once more notes are sent", () => {
		const messages = [
			two,
			answers("r", [done(1), done(2)]),
			sent("m2", [item("c", 1)], ["a", "b"]),
		];
		const notes = states({ messages, running: true });
		expect(brief(notes)).toEqual(["1 c working"]);
		expect(notes[0]).toMatchObject({ id: "a", gone: true, state: "done" });
	});

	it("shows a note that came back once, where it was last sent", () => {
		const messages = [two, sent("m2", [item("a", 1), item("b", 2)])];
		expect(states({ messages, running: true }).map((note) => note.listedIn)).toEqual(["m2", "m2"]);
	});

	it("uses the edited words of a note that came back, in its place, and leaves out a deleted one", () => {
		const kept = { unsent: [item("a", 0, { words: "better words" })], deleted: ["b"] };
		const notes = states({ messages: [two], kept });
		expect(brief(notes)).toEqual(["1 a unsent"]);
		expect(notes[0]?.words).toBe("better words");
	});
});

it("shortens a name when what holds it is beside it", () => {
	expect(shortName({ ...thing, item: "Cardamom bun" })).toBe("Price");
	expect(shortName({ ...thing, name: "Cardamom bun, whole item", item: "Cardamom bun" })).toBe(
		"Cardamom bun",
	);
	expect(shortName({ ...thing, name: "Heading, We give the dough time" })).toBe("Heading");
});
