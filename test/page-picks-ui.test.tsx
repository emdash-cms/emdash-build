// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useAgent } from "agents/react";
import { useEffect } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/client/App.js";
import { placeBox } from "../src/client/page-picks/CommentBox.js";
import {
	MAX_PICKS,
	picksEvent,
	type PagePicks,
	type PageThing,
	type PicksEvent,
	type PicksView,
} from "../src/shared/page-picks.js";
import type { BuilderState } from "../src/worker/agent.js";
import { PlayedBuilder } from "./fixtures/played-builder.js";

vi.mock("agents/react", () => ({ useAgent: vi.fn() }));

const PROJECT = "11111111-1111-4111-8111-111111111111";
const PREVIEW = "https://4321-site-token.example.test/";

const thing = (name: string, more: Partial<PageThing> = {}): PageThing => ({
	name,
	kind: "text",
	html: "<p>",
	at: [0.5, 40],
	...more,
});
const price = thing("Cardamom bun, price", { item: "Cardamom bun", section: "Today’s menu" });
const headline = thing("Headline");

let builder: PlayedBuilder;
let narrow: boolean;
/** What the page was told to show, each time. */
let posted: PicksView[];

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
			} as unknown as BuilderState);
		}, []);
		return builder;
	}) as never);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const frame = () => screen.getByTitle<HTMLIFrameElement>("Site preview");

/** The page says something, as the script inside the preview does. */
function hear(data: object, origin = new URL(PREVIEW).origin) {
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", { origin, source: frame().contentWindow, data }),
		);
	});
}
function page(event: PicksEvent) {
	// A press gives the page the keyboard before it is reported.
	act(() => frame().focus());
	hear(picksEvent(event));
}
const rect = { left: 40, top: 60, width: 80, height: 20 };
const press = (thing: PageThing) => page({ type: "pick", thing, rect });
function pageLoads(path = "/") {
	// jsdom gives a frame a new window for each address.
	vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(((command: {
		type: string;
		view: PicksView;
	}) => {
		if (command.type === "picks") posted.push(command.view);
	}) as never);
	hear({ source: "emdash-preview", type: "state", path, title: "", links: [], doc: path });
}

const pointer = () => screen.findByRole("button", { name: "Point and comment" });
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message EmDash" });
const comment = () => screen.queryByRole<HTMLTextAreaElement>("textbox", { name: /^Comment on/ });
/** What waits in the message box, each with what was said about it. */
const attached = () =>
	screen
		.queryAllByRole("button", { name: /^Remove / })
		.map((button) => [...button.parentElement!.querySelectorAll("span")].map((s) => s.textContent));
const sent = () =>
	builder.arrived.map(({ parts, metadata }) => [
		parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
		(metadata as { picks?: PagePicks } | undefined)?.picks?.things.map(({ comment }) => comment),
	]);
const play = (step: () => void) => act(async () => step());

async function openBuilder() {
	const user = userEvent.setup();
	render(<App />);
	await screen.findByTitle("Site preview");
	await act(async () => {});
	pageLoads();
	return user;
}
async function startPointing() {
	const user = await openBuilder();
	await user.click(await pointer());
	return user;
}

describe("the pointer button", () => {
	it("waits for the first page, then gives the page the keyboard", async () => {
		const user = userEvent.setup();
		render(<App />);
		expect(await pointer()).toHaveProperty("disabled", true);
		await act(async () => {});
		pageLoads();
		await user.click(await pointer());
		expect((await pointer()).getAttribute("aria-pressed")).toBe("true");
		expect(document.activeElement).toBe(frame());
	});

	it("tells the page nothing until it is on, and once when it goes off", async () => {
		const user = await openBuilder();
		pageLoads("/about");
		expect(posted).toEqual([]);
		await user.click(await pointer());
		expect(posted).toEqual([{ on: true, picked: [] }]);
		await user.click(await pointer());
		expect(posted.at(-1)).toEqual({ on: false, picked: [] });
		const told = posted.length;
		pageLoads("/");
		expect(posted).toHaveLength(told);
	});

	it("is not offered in a window too narrow for the page beside the chat", async () => {
		narrow = true;
		render(<App />);
		await act(async () => {});
		expect(screen.queryByRole("button", { name: "Point and comment" })).toBeNull();
	});
});

/** Press a thing, say something about it, and press Enter. */
async function say(user: ReturnType<typeof userEvent.setup>, thing: PageThing, words: string) {
	press(thing);
	await user.type(comment()!, `${words}{Enter}`);
}

describe("commenting on the page", () => {
	it("opens a box beside what was pressed, and Enter attaches the comment", async () => {
		const user = await startPointing();
		press(price);
		expect(document.activeElement).toBe(comment());
		expect(posted.at(-1)).toEqual({ on: true, picked: [], open: price });
		await user.keyboard("Make it £4{Enter}");
		expect(comment()).toBeNull();
		expect(attached()).toEqual([["Cardamom bun, price", "Make it £4"]]);
		expect(document.activeElement).toBe(box());
		expect(builder.arrived).toEqual([]);
	});

	it("takes as many as you like, and never tells the page what was said", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		press(headline);
		await user.type(comment()!, "Shorter");
		await user.click(screen.getByRole("button", { name: "Add to chat" }));
		expect(attached()).toEqual([
			["Cardamom bun, price", "Make it £4"],
			["Headline", "Shorter"],
		]);
		expect(posted.at(-1)).toEqual({ on: true, picked: [price, headline] });
		await user.click(screen.getByRole("button", { name: "Remove Headline" }));
		expect(attached()).toHaveLength(1);
	});

	it("keeps what was typed when the next thing is pressed, and drops an empty box", async () => {
		const user = await startPointing();
		press(price);
		await user.type(comment()!, "Make it £4");
		press(headline);
		expect(attached()).toEqual([["Cardamom bun, price", "Make it £4"]]);
		press(price);
		expect(attached()).toHaveLength(1);
	});

	it("shows what was said when a thing is pressed again, to change it", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		press(price);
		expect(comment()!.value).toBe("Make it £4");
		await user.clear(comment()!);
		await user.type(comment()!, "Make it £5{Enter}");
		expect(attached()).toEqual([["Cardamom bun, price", "Make it £5"]]);
	});

	it("attaches a thing without a comment, for words in the message box", async () => {
		const user = await startPointing();
		press(price);
		await user.keyboard("{Enter}");
		expect(attached()).toEqual([["Cardamom bun, price"]]);
		expect(screen.getByRole("button", { name: /^Send/ })).toHaveProperty("disabled", true);
		await user.type(box(), "Make this £4{Enter}");
		expect(sent()).toEqual([["Make this £4", [undefined]]]);
	});

	it("closes the box with Escape, then stops pointing, and keeps what is attached", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		press(headline);
		await user.type(comment()!, "Never mind{Escape}");
		expect(comment()).toBeNull();
		expect(document.activeElement).toBe(frame());
		expect((await pointer()).getAttribute("aria-pressed")).toBe("true");
		page({ type: "escape" });
		expect((await pointer()).getAttribute("aria-pressed")).toBe("false");
		expect(attached()).toEqual([["Cardamom bun, price", "Make it £4"]]);
	});

	it("goes back to a comment from its chip, on whichever page it is", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		await say(user, headline, "Shorter");
		await user.click(await pointer());
		await user.click(
			screen.getByRole("button", { name: "Change your comment on Cardamom bun, price" }),
		);
		expect(comment()!.value).toBe("Make it £4");
		expect(document.activeElement).toBe(comment());
		expect(posted.at(-1)).toEqual({
			on: true,
			picked: [price, headline],
			open: price,
			reveal: 1,
		});
		hear(picksEvent({ type: "place", rect }));
		expect(posted.at(-1)).toMatchObject({ open: price, reveal: 1 });
		await user.type(comment()!, "!{Enter}");
		expect(attached()[0]).toEqual(["Cardamom bun, price", "Make it £4!"]);

		pageLoads("/about");
		expect(posted.at(-1)).toEqual({ on: true, picked: [] });
		await user.click(screen.getByRole("button", { name: "Change your comment on Headline" }));
		expect(comment()!.value).toBe("Shorter");
		pageLoads("/");
		expect(posted.at(-1)).toMatchObject({ open: headline, reveal: 2 });
	});

	it("leaves the box where it is, with its words, when the chip is pressed again and again", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		const chip = screen.getByRole("button", { name: /^Change your comment/ });
		await user.click(chip);
		hear(picksEvent({ type: "place", rect }));
		await user.type(comment()!, ", please");
		const card = screen.getByRole("dialog");
		for (let time = 2; time < 6; time++) {
			await user.click(chip);
			expect(card.dataset.placed).toBe("true");
			expect(comment()!.value).toBe("Make it £4, please");
			expect(document.activeElement).toBe(comment());
			expect(posted.at(-1)).toMatchObject({ open: price, reveal: time });
		}
	});

	it("ignores what nobody pressed", async () => {
		await startPointing();
		act(() => box().focus());
		hear(picksEvent({ type: "pick", thing: price, rect }));
		expect(comment()).toBeNull();
		act(() => frame().focus());
		hear(picksEvent({ type: "pick", thing: price, rect }), "https://elsewhere.test");
		expect(comment()).toBeNull();
	});

	it("keeps comments from more than one page, and over a reload of the builder", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		pageLoads("/about");
		expect(posted.at(-1)).toEqual({ on: true, picked: [] });
		await say(user, headline, "Shorter");
		cleanup();
		await openBuilder();
		expect(attached()).toHaveLength(2);
	});
});

describe("sending", () => {
	it("leaves out a comment that was erased, and one taken off while its box is open", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		await say(user, headline, "Shorter");
		press(price);
		await user.clear(comment()!);
		await user.type(box(), "Thanks!{Enter}");
		expect(sent()).toEqual([["Headline: Shorter\n\nThanks!", [undefined, "Shorter"]]]);
		await play(() => builder.finish());

		await say(user, price, "Make it £4");
		await user.click(screen.getByRole("button", { name: /^Change your comment/ }));
		// Its box is hidden on another page.
		pageLoads("/about");
		await user.click(screen.getByRole("button", { name: "Remove Cardamom bun, price" }));
		await user.type(box(), "Add a map{Enter}");
		expect(sent()[1]).toEqual(["Add a map", undefined]);
	});

	it("sends every comment with one Enter, and shows them in the chat", async () => {
		const user = await startPointing();
		await say(user, price, "Make it £4");
		await say(user, headline, "Shorter");
		await user.keyboard("{Enter}");
		expect(builder.arrived).toHaveLength(1);
		expect(builder.arrived[0]?.metadata).toEqual({
			picks: {
				width: 0,
				things: [
					{ ...price, path: "/", comment: "Make it £4" },
					{ ...headline, path: "/", comment: "Shorter" },
				],
			},
		});
		expect(sent()[0]![0]).toBe("Cardamom bun, price: Make it £4\nHeadline: Shorter");
		expect(attached()).toEqual([]);
		const about = screen.getByRole("list", { name: "Picked on the page" });
		expect(
			within(about)
				.getAllByRole("listitem")
				.map((item) => item.textContent),
		).toEqual(["Cardamom bun, priceMake it £4", "HeadlineShorter"]);
		expect(screen.queryByText(/price: Make it/)).toBeNull();
	});

	it("takes along what is still in the open box, and the words in the message box", async () => {
		const user = await startPointing();
		await user.type(box(), "Thanks!");
		press(price);
		await user.type(comment()!, "Make it £4");
		await user.click(screen.getByRole("button", { name: /^Send/ }));
		expect(sent()).toEqual([["Cardamom bun, price: Make it £4\n\nThanks!", ["Make it £4"]]]);
		expect(comment()).toBeNull();
		expect(screen.getByText("Thanks!")).toBeTruthy();
	});

	it("keeps each message with comments apart while a turn runs, and joins plain ones", async () => {
		const user = await startPointing();
		await user.type(box(), "Warmer colours{Enter}");
		await say(user, price, "Make it £4");
		await user.keyboard("{Enter}");
		await say(user, headline, "Shorter");
		await user.keyboard("{Enter}");
		await user.type(box(), "Add a map{Enter}");
		await user.type(box(), "And a phone number{Enter}");
		expect(sent()).toHaveLength(1);
		for (let turn = 0; turn < 4; turn++) await play(() => builder.finish());
		expect(sent()).toEqual([
			["Warmer colours", undefined],
			["Cardamom bun, price: Make it £4", ["Make it £4"]],
			["Headline: Shorter", ["Shorter"]],
			["Add a map\nAnd a phone number", undefined],
		]);
	});

	it("gives back the words and the comments when the message is refused", async () => {
		const user = await startPointing();
		builder.refuse = "This project is being restored.";
		await say(user, price, "Make it £4");
		await user.type(box(), "Thanks!{Enter}");
		await act(async () => {});
		expect(box().value).toBe("Thanks!");
		expect(attached()).toEqual([["Cardamom bun, price", "Make it £4"]]);
	});

	it("gives back every refused message's comments, beside the ones made since", async () => {
		const user = await startPointing();
		await user.type(box(), "Warmer colours{Enter}");
		await say(user, price, "Make it £4");
		await user.keyboard("{Enter}");
		await say(user, headline, "Shorter");
		await user.keyboard("{Enter}");
		await say(user, price, "And bigger");
		builder.refuse = "Wait for the current site activity to finish.";
		await play(() => builder.finish());
		await act(async () => {});
		expect(sent()).toHaveLength(3);
		expect(attached()).toEqual([
			["Headline", "Shorter"],
			["Cardamom bun, price", "Make it £4\nAnd bigger"],
		]);
		expect(box().value).toBe("");
	});

	it.each(["", "Bigger"])(
		"gives a refused comment back to the box that is open on its thing, before “%s”",
		async (words) => {
			const user = await startPointing();
			await user.type(box(), "Warmer colours{Enter}");
			await say(user, price, "Make it £4");
			await user.keyboard("{Enter}");
			press(price);
			fireEvent.change(comment()!, { target: { value: words } });
			builder.refuse = "Wait for the current site activity to finish.";
			await play(() => builder.finish());
			await act(async () => {});
			press(headline);
			expect(attached()).toEqual([
				["Cardamom bun, price", ["Make it £4", words].filter(Boolean).join("\n")],
			]);
		},
	);

	it("keeps refused comments as words when there is no room for them", async () => {
		const user = await startPointing();
		await user.type(box(), "Warmer colours{Enter}");
		await say(user, headline, "Shorter");
		await user.keyboard("{Enter}");
		// The last of them is still being written.
		for (let n = 1; n <= MAX_PICKS; n++) {
			press(thing(`Row ${n}`));
			fireEvent.change(comment()!, { target: { value: "Bigger" } });
		}
		builder.refuse = "Wait for the current site activity to finish.";
		await play(() => builder.finish());
		await act(async () => {});
		expect(attached()).toHaveLength(MAX_PICKS - 1);
		expect(comment()!.value).toBe("Bigger");
		expect(box().value).toBe("Headline: Shorter");
	});
});

describe("where the box goes", () => {
	const card = { width: 300, height: 44 };
	const view = { width: 1000, height: 700 };
	it.each([
		["under its thing", { left: 100, top: 100, width: 200, height: 40 }, { left: 100, top: 148 }],
		[
			"above it, at the foot of the page",
			{ left: 100, top: 640, width: 200, height: 40 },
			{ left: 100, top: 588 },
		],
		[
			"inside, for a thing at the edge",
			{ left: 940, top: 100, width: 60, height: 20 },
			{ left: 690, top: 128 },
		],
		[
			"inside, for a thing taller than the page",
			{ left: 0, top: -50, width: 1000, height: 900 },
			{ left: 10, top: 646 },
		],
		[
			"inside, for a thing scrolled away",
			{ left: 100, top: -400, width: 200, height: 40 },
			{ left: 100, top: 10 },
		],
	])("%s", (_, thing, at) => {
		expect(placeBox(thing, card, view)).toEqual(at);
	});
});
