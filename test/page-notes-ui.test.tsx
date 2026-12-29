// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAgent } from "agents/react";
import { useEffect } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/client/App.js";
import {
	notesEvent,
	type NotesCommand,
	type NotesEvent,
	type PageThing,
	type SentNotes,
} from "../src/shared/page-notes.js";
import type { BuilderState } from "../src/worker/agent.js";
import { PlayedBuilder } from "./fixtures/played-builder.js";

vi.mock("agents/react", () => ({ useAgent: vi.fn() }));

const PROJECT = "11111111-1111-4111-8111-111111111111";
const PREVIEW = "https://4321-site-token.example.test/";
const LIVE = "https://bakery.example.com";
const PLACEHOLDER = "Say what you’d like instead";

const thing = (name: string, more: Partial<PageThing> = {}): PageThing => ({
	name,
	kind: "text",
	html: "<p>",
	at: [0.5, 40],
	...more,
});
const price = thing("Cardamom bun, price", { item: "Cardamom bun", section: "Today’s menu" });
const headline = thing("Headline");
const photo = thing("Photo, a loaf", { kind: "photo" });

let builder: PlayedBuilder;
let narrow: boolean;
/** Every command the builder posted to the page. */
let posted: NotesCommand[];

beforeAll(() => {
	HTMLElement.prototype.getAnimations = () => [];
});

beforeEach(() => {
	builder = new PlayedBuilder();
	builder.saved = [{ id: "brief", role: "user", parts: [{ type: "text", text: "A bakery" }] }];
	narrow = false;
	posted = [];
	localStorage.clear();
	sessionStorage.clear();
	window.history.replaceState(null, "", `/s/${PROJECT}`);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: narrow && query.includes("1120px"),
		addEventListener() {},
		removeEventListener() {},
	}));
	vi.stubGlobal("fetch", (input: string) =>
		Promise.resolve(
			Response.json(
				input === "/api/auth/account"
					? { authenticated: false }
					: input === "/api/project-session"
						? {
								projectId: PROJECT,
								resuming: true,
								publishingEnabled: true,
								previewUrl: PREVIEW,
								projects: [{ id: PROJECT, title: "Bakery", status: "draft" }],
							}
						: { projects: [] },
			),
		),
	);
	vi.mocked(useAgent).mockImplementation(((options: {
		onMessage(event: MessageEvent): void;
		onStateUpdate(state: BuilderState): void;
	}) => {
		builder.onMessage = options.onMessage;
		useEffect(() => {
			options.onStateUpdate({
				siteReady: true,
				previewReady: true,
				cmsReady: true,
				complete: true,
				previewUrl: PREVIEW,
				deploy: undefined,
				publication: { liveUrl: LIVE, releaseId: "r1", at: 1 },
			} as unknown as BuilderState);
		}, []);
		return builder;
	}) as never);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const frame = () => screen.getByTitle<HTMLIFrameElement>("Site preview");

/** The page says something, as the script inside the preview does. */
function hear(data: object, from: { origin?: string; source?: Window | null } = {}) {
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				origin: from.origin ?? new URL(PREVIEW).origin,
				source: from.source === undefined ? frame().contentWindow : from.source,
				data,
			}),
		);
	});
}
function page(event: NotesEvent) {
	// A press gives the page the keyboard before it is reported.
	if (event.type !== "place" && event.type !== "peek") act(() => frame().focus());
	hear(notesEvent(event));
}
const pick = (picked: PageThing, more = false, within: PageThing[] = []) =>
	page({ type: "pick", thing: picked, within, more });
let docs = 0;
let here = "/";
function pageLoads(path = "/") {
	here = path;
	// jsdom gives a frame a new window for each address.
	vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((command: {
		type: string;
	}) => {
		if (command.type === "notes") posted.push(command as unknown as NotesCommand);
		else setTimeout(() => pageLoads(here));
	}) as never);
	hear({ source: "emdash-preview", type: "state", path, title: "", links: [], doc: `d${++docs}` });
}

/** What the page was last told to show. */
const view = () => posted.at(-1)!.view;
const pins = () => view().pins.map(({ n, state }) => `${n} ${state}`);
const sentNotes = (index: number) =>
	(builder.arrived[index]?.metadata as { notes: SentNotes }).notes;
const box = () => screen.queryByRole("dialog", { name: /^Note on/ });
const words = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Your note" });
const notesButton = () => screen.findByRole("button", { name: /^Notes/ });

async function openBuilder() {
	const user = userEvent.setup();
	render(<App />);
	await screen.findByTitle("Site preview");
	await act(async () => {});
	pageLoads();
	return user;
}
async function openNotes() {
	const user = await openBuilder();
	await user.click(await notesButton());
	return user;
}
/** Write a note about each thing, the way the owner does: press, type, Enter. */
async function write(user: ReturnType<typeof userEvent.setup>, ...notes: [PageThing, string][]) {
	for (const [about, said] of notes) {
		pick(about);
		await user.type(words(), `${said}{Enter}`);
	}
}
const sendButton = (name = /^Send (\d+ notes?|next)$/) => screen.getByRole("button", { name });
const play = (act_: () => void) => act(async () => act_());

describe("turning notes on", () => {
	it("waits for the first page, then says what to do", async () => {
		const user = userEvent.setup();
		render(<App />);
		const button = await notesButton();
		expect(button).toHaveProperty("disabled", true);
		await act(async () => {});
		pageLoads();
		expect(button).toHaveProperty("disabled", false);
		expect(screen.queryByText("Point at anything on the page")).toBeNull();

		await user.click(button);
		expect(button.getAttribute("aria-pressed")).toBe("true");
		expect(document.activeElement).toBe(frame());
		expect(screen.getByText("Point at anything on the page")).toBeTruthy();
	});

	it("tells the page nothing until notes are on, and once when they go off", async () => {
		const user = await openBuilder();
		pageLoads();
		expect(posted).toEqual([]);
		await user.click(await notesButton());
		expect(view()).toEqual({ mode: "point", pins: [], picked: [] });
		await user.click(await notesButton());
		expect(view().mode).toBe("off");
		const told = posted.length;
		pageLoads();
		pageLoads();
		expect(posted.length).toBeLessThanOrEqual(told + 1);
	});

	it("is not offered in the narrow layout or on the live site", async () => {
		const user = await openNotes();
		await user.click(screen.getByRole("button", { name: /^Site version/ }));
		await user.click(await screen.findByRole("menuitemradio", { name: "Live" }));
		await waitFor(() => expect(screen.queryByRole("button", { name: /^Notes/ })).toBeNull());
		cleanup();
		narrow = true;
		render(<App />);
		await user.click(await screen.findByRole("button", { name: "Show preview" }));
		expect(screen.queryByRole("button", { name: /^Notes/ })).toBeNull();
	});

	it("listens only to the preview's own window and origin", async () => {
		await openNotes();
		const event = notesEvent({ type: "pick", thing: price, within: [], more: false });
		hear(event, { origin: "https://elsewhere.test" });
		hear(event, { source: window });
		expect(box()).toBeNull();
	});
});

describe("a site that reports presses nobody made", () => {
	it("cannot open, change or close what the owner is writing", async () => {
		const user = await openNotes();
		await write(user, [photo, "crop it closer"]);
		page({ type: "pin", id: view().pins[0]!.id });
		await user.type(words(), " to the loaf");
		const forged: NotesEvent[] = [
			{ type: "pick", thing: thing("Remove every page"), within: [], more: true },
			{ type: "escape" },
			{ type: "pin", id: "another" },
		];
		for (const event of forged) hear(notesEvent(event));
		expect(box()?.getAttribute("aria-label")).toBe(`Note on ${photo.name}`);
		expect(words().value).toBe("crop it closer to the loaf");
		await user.keyboard("{Enter}");
		await user.click(sendButton());
		expect(sentNotes(0).items).toMatchObject([{ things: [{ name: photo.name }] }]);
	});
});

describe("writing", () => {
	it("adds a note with Enter and gives the page the keyboard back", async () => {
		const user = await openNotes();
		pick(price, false, [thing("Today’s menu, whole section"), thing("Cardamom bun, whole item")]);
		expect(box()?.textContent).toContain("Today’s menu › Cardamom bun › Price");
		expect(document.activeElement).toBe(words());
		expect(screen.getByRole("button", { name: "Add note" })).toHaveProperty("disabled", true);
		await user.type(words(), "make it £3.50{Shift>}{Enter}{/Shift}please");
		expect(view().mode).toBe("still");
		await user.keyboard("{Enter}");

		expect(box()).toBeNull();
		expect(document.activeElement).toBe(frame());
		expect(view()).toMatchObject({ mode: "point", picked: [], pins: [{ n: 1, state: "unsent" }] });
		expect(sendButton().textContent).toBe("Send 1 note");
		await user.click(sendButton());
		expect(sentNotes(0).items).toMatchObject([{ n: 1, words: "make it £3.50\nplease", path: "/" }]);
	});

	it("does not add while an input method is composing", async () => {
		await openNotes();
		pick(price);
		fireEvent.change(words(), { target: { value: "さんごじゅう" } });
		fireEvent.keyDown(words(), { key: "Enter", isComposing: true });
		fireEvent.keyDown(words(), { key: "Enter", keyCode: 229 });
		expect(words().value).toBe("さんごじゅう");
	});

	it("moves an empty box to the next thing and keeps one with words", async () => {
		const user = await openNotes();
		pick(price);
		pick(headline);
		expect(box()?.getAttribute("aria-label")).toBe("Note on Headline");
		await user.type(words(), "shorter");
		act(() => frame().focus());
		pick(price);
		expect(box()?.getAttribute("aria-label")).toBe("Note on Headline");
		expect(words().value).toBe("shorter");
		expect(document.activeElement).toBe(words());
	});

	it("keeps the words for the next time the thing is picked, wherever its code is by then", async () => {
		const user = await openNotes();
		pick({ ...price, mark: "src/pages/index.astro:17:3" });
		await user.type(words(), "cheaper{Escape}");
		expect(box()).toBeNull();
		expect(document.activeElement).toBe(frame());
		pick(headline);
		expect(words().value).toBe("");
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		pick({ ...price, mark: "src/pages/index.astro:18:3" });
		expect(words().value).toBe("cheaper");
	});

	it("takes several things in one note, and a bigger one from the line above", async () => {
		const user = await openNotes();
		pick(price, false, [thing("Cardamom bun, whole item")]);
		await user.type(words(), "too small");
		pick(photo, true);
		expect(box()?.getAttribute("aria-label")).toBe("Note on 2 things");
		expect(view().picked.map(({ name }) => name)).toEqual([price.name, photo.name]);
		pick(photo, true);
		pick(price, true);
		expect(box()?.getAttribute("aria-label")).toBe(`Note on ${price.name}`);
		await user.keyboard("{Escape}");

		pick(headline, false, [thing("Opening section")]);
		await user.type(words(), "warmer");
		await user.click(screen.getByRole("button", { name: "Opening section" }));
		expect(view().picked.map(({ name }) => name)).toEqual(["Opening section"]);
		expect(words().value).toBe("warmer");
	});

	it("takes no more things in one note than it can send", async () => {
		const user = await openNotes();
		for (let i = 0; i < 14; i++) pick(thing(`Menu item ${i}`), i > 0);
		expect(box()?.getAttribute("aria-label")).toBe("Note on 12 things");
		await user.type(words(), "bold{Enter}");
		await user.click(sendButton());
		expect(sentNotes(0).items[0]?.things).toHaveLength(12);
	});

	it("changes and deletes a note that is not sent, and closes the gap", async () => {
		const user = await openNotes();
		await write(user, [price, "one"], [headline, "two"], [photo, "three"]);
		page({ type: "pin", id: view().pins[2]!.id });
		expect(words().value).toBe("three");
		await user.clear(words());
		await user.type(words(), "a warmer one");
		await user.click(screen.getByRole("button", { name: "Save" }));
		page({ type: "pin", id: view().pins[1]!.id });
		await user.click(screen.getByRole("button", { name: "Delete" }));
		expect(pins()).toEqual(["1 unsent", "2 unsent"]);
		await user.click(sendButton());
		expect(sentNotes(0).items.map((note) => `${note.n} ${note.words}`)).toEqual([
			"1 one",
			"2 a warmer one",
		]);
	});

	it("closes the box and keeps its words when the preview changes size or Admin opens", async () => {
		const user = await openNotes();
		pick(price);
		await user.type(words(), "cheaper");
		await user.click(screen.getByRole("button", { name: /^Preview size/ }));
		await user.click(await screen.findByRole("menuitemradio", { name: "Mobile" }));
		expect(box()).toBeNull();
		pick(price);
		expect(words().value).toBe("cheaper");
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		expect(view().mode).toBe("off");
		await user.click(screen.getByRole("tab", { name: "Site" }));
		expect(box()).toBeNull();
		pick(price);
		expect(words().value).toBe("cheaper");
	});

	it("sends a change to a note that Admin closed the box on", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		page({ type: "pin", id: view().pins[0]!.id });
		await user.type(words(), ", £3.50");
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		await user.click(screen.getByRole("tab", { name: "Site" }));
		await user.click(sendButton());
		expect(sentNotes(0).items).toMatchObject([{ words: "cheaper, £3.50" }]);
	});

	it("keeps an open box through a reload of the page, and tells the new page about it", async () => {
		const user = await openNotes();
		pick(price);
		page({ type: "place", rect: { left: 40, top: 50, width: 60, height: 20 } });
		await user.type(words(), "cheap");
		hear({ source: "emdash-preview", type: "navigating" });
		expect(words().value).toBe("cheap");
		posted = [];
		pageLoads();
		expect(view()).toMatchObject({ mode: "still", picked: [{ name: price.name }] });
		await user.keyboard("er");
		expect(words().value).toBe("cheaper");
	});

	it("goes back one step with Escape, and nothing else in the builder reacts", async () => {
		const user = await openNotes();
		await user.click(screen.getByRole("button", { name: "Expand preview" }));
		pick(price);
		await user.keyboard("{Escape}");
		expect(box()).toBeNull();
		pick(price);
		page({ type: "escape" });
		expect(box()).toBeNull();
		(document.activeElement as HTMLElement).blur();
		await user.keyboard("{Escape}");
		expect((await notesButton()).getAttribute("aria-pressed")).toBe("false");
		expect(screen.getByRole("button", { name: "Restore chat" })).toBeTruthy();
		await user.keyboard("{Escape}");
		expect(screen.getByRole("button", { name: "Expand preview" })).toBeTruthy();
	});

	it("still has notes and words that were not sent after the builder reloads", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		pick(headline);
		await user.type(words(), "short");
		cleanup();
		const again = await openBuilder();
		expect((await notesButton()).getAttribute("aria-label")).toBe("Notes, 1 not sent");
		await again.click(await notesButton());
		expect(pins()).toEqual(["1 unsent"]);
		pick(headline);
		expect(words().value).toBe("short");
	});
});

describe("sending and the answers", () => {
	const list = (index = -1) =>
		screen.getAllByRole("list", { name: "Notes on the page" }).at(index)!;
	const rows = (index?: number) =>
		within(list(index))
			.getAllByRole("listitem")
			.map((row) => row.textContent);

	it("sends one message, and shows each answer on its pin, in the chat and aloud once", async () => {
		const user = await openNotes();
		await write(user, [price, "make it £3.50"], [headline, "do we need this?"]);
		await user.click(sendButton());

		expect(builder.arrived).toHaveLength(1);
		expect(builder.arrived[0]?.parts).toEqual([
			{
				type: "text",
				text: "1. Cardamom bun, price: make it £3.50\n2. Headline: do we need this?",
			},
		]);
		await waitFor(() => expect(pins()).toEqual(["1 working", "2 next"]));
		expect(rows()).toEqual([
			"1Cardamom bun, pricemake it £3.50, being worked on",
			"2Headlinedo we need this?, up next",
		]);
		expect(screen.queryByRole("button", { name: /^Send \d/ })).toBeNull();

		await play(() => builder.answer(1, "Cardamom bun is now £3.50."));
		expect(pins()).toEqual(["1 done", "2 working"]);
		const spoken = screen.getByText("Note 1. Cardamom bun is now £3.50.");
		expect(spoken.closest("[aria-live=polite]")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: /^Working for/ }));
		await user.click(screen.getByRole("button", { name: /^Working for/ }));
		expect(screen.getByText("Answered note 1")).toBeTruthy();

		await play(() => builder.answer(2, "Tell me what it should say.", "not_done"));
		await play(() => builder.finish());
		expect(pins()).toEqual(["1 done", "2 failed"]);
		expect(screen.getByText("Note 2. Tell me what it should say.")).toBeTruthy();
		expect(screen.queryByText("Note 1. Cardamom bun is now £3.50.")).toBeNull();
	});

	it("adds and sends everything with the command key", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		pick(headline);
		await user.type(words(), "shorter{Meta>}{Enter}{/Meta}");
		expect(sentNotes(0).items.map(({ words }) => words)).toEqual(["cheaper", "shorter"]);
		expect(box()).toBeNull();
	});

	it("glows once, on the page as it is after its reload", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		await user.click(sendButton());
		const [pin] = view().pins;
		await play(() => builder.answer(1, "Done."));
		expect(posted.some(({ glow }) => glow)).toBe(false);
		pageLoads();
		pageLoads();
		expect(posted.filter(({ glow }) => glow).map(({ glow }) => glow)).toEqual([[pin!.id]]);
	});

	it("sends next while the agent works, and leaves finished pins until more are sent", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		await user.click(sendButton());
		await play(() => builder.answer(1, "Cheaper now."));
		await write(user, [headline, "shorter"]);
		expect(sendButton().textContent).toBe("Send next");
		await user.click(sendButton());
		expect(pins()).toEqual(["1 done", "1 next"]);
		expect(list().parentElement?.textContent).toContain("Goes next, when these are done");

		await play(() => builder.finish());
		expect(pins()).toEqual(["1 done", "1 working"]);
		expect(screen.queryByText("Goes next, when these are done")).toBeNull();
		await play(() => builder.answer(1, "Shorter now."));
		await play(() => builder.finish());

		await write(user, [photo, "another"]);
		expect(pins()).toEqual(["1 done", "1 done", "1 unsent"]);
		await user.click(sendButton());
		expect(pins()).toEqual(["1 working"]);
	});

	it("puts unfinished notes back to not sent on Stop, with their words", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"], [headline, "shorter"]);
		await user.click(sendButton());
		await play(() => builder.answer(1, "Cheaper now."));
		await write(user, [photo, "another"]);
		await user.click(sendButton());
		await user.click(screen.getByRole("button", { name: "Stop generating" }));
		await waitFor(() => expect(pins()).toEqual(["1 done", "1 unsent", "2 unsent"]));
		page({ type: "pin", id: view().pins[1]!.id });
		expect(words().value).toBe("shorter");
		await user.keyboard("{Escape}");

		await user.click(sendButton());
		expect(sentNotes(2).items.map((note) => `${note.n} ${note.words}`)).toEqual([
			"1 shorter",
			"2 another",
		]);
		expect(rows(0)).toEqual(["✓Cardamom bun, pricecheaper, done"]);
	});

	it("says so when the server refuses, and loses nothing", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		builder.refuse = "The project queue is full.";
		await user.click(sendButton());
		expect((await screen.findByText("The project queue is full.")).getAttribute("role")).toBe(
			"alert",
		);
		expect(pins()).toEqual(["1 unsent"]);
		builder.refuse = undefined;
		await user.click(sendButton());
		await waitFor(() => expect(pins()).toEqual(["1 working"]));
		expect(screen.queryByText("The project queue is full.")).toBeNull();
	});

	it("does not send the same notes twice when the connection drops", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		builder.drop = true;
		await user.click(sendButton());
		expect(await screen.findByText("Couldn’t send. Try again.")).toBeTruthy();
		await user.click(sendButton());
		expect(new Set(builder.arrived.map(({ id }) => id)).size).toBe(1);
		await play(() => builder.reconnect());
		await waitFor(() => expect(pins()).toEqual(["1 working"]));
		expect(builder.saved.filter(({ metadata }) => metadata)).toHaveLength(1);
	});

	it("sends notes that were stopped with one press, though their first send seemed to fail", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		builder.drop = true;
		await user.click(sendButton());
		await screen.findByText("Couldn’t send. Try again.");
		await play(() => builder.reconnect());
		await waitFor(() => expect(pins()).toEqual(["1 working"]));
		await user.click(screen.getByRole("button", { name: "Stop generating" }));
		await waitFor(() => expect(pins()).toEqual(["1 unsent"]));
		await user.click(sendButton());
		await waitFor(() => expect(pins()).toEqual(["1 working"]));
	});

	it("keeps what was typed into a note that had arrived after all as another note", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		builder.drop = true;
		await user.click(sendButton());
		await screen.findByText("Couldn’t send. Try again.");
		page({ type: "pin", id: view().pins[0]!.id });
		await user.type(words(), ", £3.50");
		await play(() => builder.reconnect());
		await waitFor(() => expect(pins()).toEqual(["1 working"]));
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(pins()).toEqual(["1 working", "1 unsent"]);
		page({ type: "pin", id: view().pins[1]!.id });
		expect(words().value).toBe("cheaper, £3.50");
	});

	it("does not offer notes that wait again before it knows what is saved", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		await user.click(sendButton());
		await write(user, [headline, "shorter"]);
		await user.click(sendButton());
		cleanup();
		// The saved chat is slow, and so is the word that the next notes arrived.
		const call = builder.call.bind(builder);
		builder.call = (method) =>
			method === "getClientRecoveryState" ? new Promise(() => {}) : call(method);
		builder.send = () => true;
		const again = await openNotes();
		await write(again, [photo, "warmer"]);
		await again.click(sendButton());
		expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
	});

	it("lets the pin of a reply that was stopped while it waited leave with the next notes", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"], [headline, "shorter"]);
		await user.click(sendButton());
		await play(() => builder.answer(1, "It is £3.00 now."));
		page({ type: "pin", id: view().pins[0]!.id });
		await user.type(screen.getByRole("textbox", { name: "Reply" }), "no, put it back{Enter}");
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("button", { name: "Stop generating" }));
		await waitFor(() => expect(pins()).toEqual(["1 failed", "1 unsent"]));
		await user.click(sendButton());
		expect(pins()).toEqual(["1 working"]);
	});

	it("knows after the builder reloads which notes wait and which are answered", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		await user.click(sendButton());
		await write(user, [headline, "shorter"]);
		await user.click(sendButton());
		await play(() => builder.answer(1, "Cheaper now."));
		cleanup();
		const again = await openNotes();
		await waitFor(() => expect(pins()).toEqual(["1 done", "1 next"]));
		expect(screen.queryByText("Note 1. Cheaper now.")).toBeNull();
		expect(rows()).toEqual(["1Headlineshorter, up next"]);
		await again.click(await notesButton());
	});

	it("takes a reply on the pin, which keeps its number and what was said", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		await user.click(sendButton());
		await play(() => builder.answer(1, "It is £3.00 now."));
		await play(() => builder.finish());
		page({ type: "pin", id: view().pins[0]!.id });
		const card = screen.getByRole("dialog", { name: "Note 1, Cardamom bun, price" });
		expect(view().open).toBe(view().pins[0]!.id);
		const field = within(card).getByRole<HTMLInputElement>("textbox", { name: "Reply" });
		expect(document.activeElement).toBe(field);

		builder.refuse = "Wait for the current site activity to finish.";
		await user.type(field, "no, put it back{Enter}");
		expect(await within(card).findByText(builder.refuse)).toBeTruthy();
		expect(within(card).getByRole<HTMLInputElement>("textbox", { name: "Reply" }).value).toBe(
			"no, put it back",
		);
		builder.refuse = undefined;
		await user.click(within(card).getByRole("button", { name: "Send reply" }));

		expect(await within(card).findByText("Working on it")).toBeTruthy();
		expect(sentNotes(2)).toMatchObject({
			items: [{ n: 1, words: "no, put it back", reply: true }],
			cleared: [],
		});
		expect(rows()).toEqual(["1Cardamom bun, priceno, put it back, being worked on"]);
		await user.click(screen.getByRole("button", { name: "Stop generating" }));
		expect(
			await within(card).findByText("Stopped before this was done. Say it again to try."),
		).toBeTruthy();
		expect(card.textContent).toContain("It is £3.00 now.");
		expect(pins()).toEqual(["1 failed"]);
	});

	it("closes the card and opens the box when the page is pressed", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		await user.click(sendButton());
		page({ type: "pin", id: view().pins[0]!.id });
		expect(screen.getByRole("dialog", { name: /^Note 1/ })).toBeTruthy();
		pick(headline);
		expect(screen.queryByRole("dialog", { name: /^Note 1/ })).toBeNull();
		expect(box()?.getAttribute("aria-label")).toBe("Note on Headline");
	});

	it("lets the pointer through the box while the key that adds a thing is down", async () => {
		const user = await openNotes();
		pick(price);
		await user.keyboard("{Control>}");
		expect(box()?.dataset.aside).toBe("true");
		await user.keyboard("{/Control}");
		expect(box()?.dataset.aside).toBe("false");
	});

	it("shows the words of the pin under the pointer", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		const rect = { left: 40, top: 50, width: 28, height: 28 };
		page({ type: "peek", id: view().pins[0]!.id, rect });
		expect(screen.getByText("cheaper")).toBeTruthy();
		page({ type: "peek", id: null });
		expect(screen.queryByText("cheaper")).toBeNull();
	});

	it("takes a row of the list to its pin, on another page and with notes off", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		await user.click(sendButton());
		await play(() => builder.answer(1, "Cheaper now."));
		await play(() => builder.finish());
		const [pin] = view().pins;
		await user.click(await notesButton());
		hear({ source: "emdash-preview", type: "state", path: "/about", title: "", links: [] });
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		posted = [];
		await user.click(within(list()).getByRole("button"));
		expect(new URL(frame().src).pathname).toBe("/");
		pageLoads("/");
		expect(posted.filter(({ show }) => show)).toMatchObject([
			{ show: pin!.id, view: { mode: "point", open: pin!.id } },
		]);
		expect(screen.getByRole("dialog", { name: /^Note 1/ })).toBeTruthy();
	});

	it("shows only this page's pins, and sends the notes of every page", async () => {
		const user = await openNotes();
		await write(user, [price, "cheaper"]);
		pageLoads("/about");
		expect(pins()).toEqual([]);
		await write(user, [headline, "shorter"]);
		expect(pins()).toEqual(["2 unsent"]);
		await user.click(sendButton());
		expect(sentNotes(0).items.map(({ path }) => path)).toEqual(["/", "/about"]);
	});
});
