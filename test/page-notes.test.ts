// @vitest-environment jsdom

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	type NotesCommand,
	type NotesEvent,
	type PageThing,
	notesCommand,
	readNotesEvent,
} from "../src/shared/page-notes.js";
import { startNotes } from "../src/page/notes.js";
import { BAKERY, layOut } from "./page-layout.js";

const BUILDER = "https://build.test";
const off: NotesCommand = { view: { mode: "off", pins: [], picked: [] } };
const point: NotesCommand = { view: { mode: "point", pins: [], picked: [] } };

const bunPrice: [number, number] = [890, 540];
const bunRow: [number, number] = [500, 560];

let reported: NotesEvent[] = [];
let drawing: ShadowRoot | undefined;
const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

/** The builder's side of the messages. In jsdom the page is its own parent. */
async function tell(command: unknown, from: { origin?: string; source?: Window | null } = {}) {
	window.dispatchEvent(
		new MessageEvent("message", { origin: BUILDER, source: window, data: command, ...from }),
	);
	await frame();
}
const show = (command: NotesCommand) => tell(notesCommand(command));

beforeEach(async () => {
	layOut(BAKERY);
	reported = [];
	drawing = undefined;
	vi.spyOn(window, "postMessage").mockImplementation(((data: unknown, target: string) => {
		expect(target).toBe(BUILDER);
		reported.push(readNotesEvent(structuredClone(data))!);
	}) as typeof window.postMessage);
	const attach = Element.prototype.attachShadow;
	vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
		expect(init.mode).toBe("closed");
		return (drawing = attach.call(this, init));
	});
	vi.stubGlobal("matchMedia", () => ({ matches: false }));
	Element.prototype.scrollIntoView = vi.fn();
	const listening = vi.spyOn(window, "addEventListener");
	startNotes(BUILDER);
	const [, onMessage] = listening.mock.calls.find(([type]) => (type as string) === "message")!;
	onTestFinished(async () => {
		await show(off);
		window.removeEventListener("message", onMessage as EventListener);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
});

const layer = () => document.querySelector("html > emdash-notes");
const drawn = (look: string) =>
	[...(drawing?.querySelectorAll(`.${look}`) ?? [])].map((el) => el.textContent);
const pins = () => [...drawing!.querySelectorAll("button")];
const said = () => drawing!.querySelector("[aria-live]")!.textContent;

const on = (el: Element, type: string, [x, y]: [number, number], init: MouseEventInit = {}) =>
	el.dispatchEvent(
		new MouseEvent(type, {
			bubbles: true,
			cancelable: true,
			composed: true,
			clientX: x,
			clientY: y,
			...init,
		}),
	);
const press = (at: [number, number], init?: MouseEventInit) =>
	on(drawing!.querySelector(".sheet")!, "click", at, init);
async function hover(at: [number, number]) {
	on(drawing!.querySelector(".sheet")!, "pointermove", at);
	await frame();
}
async function type(key: string, target: Element = document.body) {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
	target.dispatchEvent(event);
	await frame();
	return event;
}

/** Press something and hand back how the page describes it. */
async function pickAt(at: [number, number]): Promise<PageThing> {
	await show(point);
	press(at);
	const event = reported.pop();
	if (event?.type !== "pick") throw new Error("Nothing was picked");
	return event.thing;
}

describe("staying out of the way", () => {
	it("draws nothing and listens to nothing until there is something to show", async () => {
		const listening = vi.spyOn(window, "addEventListener").mockClear();
		await show(off);
		await type("ArrowDown");
		expect(layer()).toBeNull();
		expect(listening).not.toHaveBeenCalled();
		expect(reported).toEqual([]);
	});

	it.each([
		["another site", { origin: "https://elsewhere.test" }],
		["another window", { source: null }],
	])("does not listen to %s", async (_, from) => {
		await tell(notesCommand(point), from);
		expect(layer()).toBeNull();
	});

	it("ignores the builder's other messages", async () => {
		await tell({ source: "emdash-build", type: "command", command: "reload" });
		await tell(null);
		expect(layer()).toBeNull();
	});

	it("lets the page get shorter while the body keeps its height", async () => {
		let content = 2600;
		const drawnHeight = () =>
			Math.max(
				0,
				...[layer(), ...(drawing?.children ?? [])].map(
					(el) => parseFloat((el as HTMLElement | null)?.style.height ?? "") || 0,
				),
			);
		Object.defineProperty(document.documentElement, "scrollHeight", {
			configurable: true,
			get: () => Math.max(content, drawnHeight()),
		});
		onTestFinished(() => {
			Reflect.deleteProperty(document.documentElement, "scrollHeight");
		});
		await show(point);
		content = 700;
		await frame();
		expect(document.documentElement.scrollHeight).toBe(700);
	});

	it("leaves the page as it was when notes are over", async () => {
		await show(point);
		expect(layer()).not.toBeNull();
		await show(off);
		expect(layer()).toBeNull();
		expect((await type("ArrowDown")).defaultPrevented).toBe(false);
		expect(on(document.querySelector("#menu-link")!, "click", [740, 30])).toBe(true);
	});
});

describe("pointing and pressing", () => {
	it("lights up what the pointer is on, with its name and the others like it", async () => {
		await show(point);
		await hover(bunPrice);
		expect(drawn("name")).toEqual(["Cardamom bun, price, 2 of 3"]);
		expect(drawn("box")).toHaveLength(1);
		expect(drawn("twin")).toHaveLength(2);
		expect(reported).toEqual([]);
	});

	it("reports what was pressed and what holds it, the biggest first", async () => {
		await show(point);
		press(bunPrice);
		expect(reported).toMatchObject([
			{
				type: "pick",
				thing: { name: "Cardamom bun, price", text: "£3.50" },
				within: [{ name: "Today’s menu, whole section" }, { name: "Cardamom bun, whole row" }],
				more: false,
			},
		]);
	});

	it("reports a press with Ctrl held as one more thing", async () => {
		await show(point);
		press(bunPrice, { ctrlKey: true });
		expect(reported).toMatchObject([{ type: "pick", more: true }]);
	});

	it("reports a press but lights nothing up while a box has words in it", async () => {
		await show({ view: { ...point.view, mode: "still" } });
		await hover(bunPrice);
		expect(drawn("box")).toEqual([]);
		press(bunRow);
		expect(reported).toMatchObject([{ type: "pick", thing: { name: "Cardamom bun, whole row" } }]);
	});

	it("names a disabled button, and stops clicks made with the keyboard", async () => {
		const clicked = vi.fn();
		document.addEventListener("click", clicked);
		onTestFinished(() => document.removeEventListener("click", clicked));
		await show(point);
		press([90, 250]);
		expect(reported).toMatchObject([{ thing: { name: "Button, See the menu" } }]);
		expect(on(document.querySelector("#menu-link")!, "click", [0, 0])).toBe(false);
		expect(clicked).not.toHaveBeenCalled();
	});

	it("leaves clicks and keys to the site while a dialog of its own is open", async () => {
		const button = document.querySelector("#menu-link")!;
		// jsdom has no top layer, so no element ever matches these.
		const query = document.querySelector.bind(document);
		const isOpen = vi
			.spyOn(document, "querySelector")
			.mockImplementation((selector: string) =>
				/:modal|:popover-open/.test(selector) ? button : query(selector),
			);
		await show(point);
		expect(on(button, "click", [740, 30])).toBe(true);
		expect((await type("Escape", button)).defaultPrevented).toBe(false);
		expect(reported).toEqual([]);
		isOpen.mockRestore();
		expect(on(button, "click", [740, 30])).toBe(false);
		expect((await type("Escape", button)).defaultPrevented).toBe(true);
	});

	it("outlines what the builder has picked, and says where the last of it is", async () => {
		const things = [await pickAt([90, 540]), await pickAt(bunPrice)];
		await show({ view: { mode: "still", pins: [], picked: things } });
		expect(drawn("box")).toHaveLength(2);
		const place = { left: 860, top: 530, width: 60, height: 20 };
		expect(reported).toEqual([{ type: "place", rect: place }]);
		await frame();
		expect(reported).toHaveLength(1);
		document.querySelector("#bun-price")!.setAttribute("data-box", "700 530 60 20");
		await frame();
		expect(reported[1]).toEqual({ type: "place", rect: { ...place, left: 700 } });
		document.querySelector("#bun-price")!.remove();
		await frame();
		expect(reported[2]).toEqual({ type: "place", rect: null });
	});
});

describe("the keyboard", () => {
	const walk = async (...keys: string[]) => {
		const heard = [];
		for (const key of keys) {
			await type(key);
			heard.push(said());
		}
		return heard;
	};

	it("moves between things, out to what holds them, and back in", async () => {
		await show(point);
		press([90, 540]);
		expect(await walk("ArrowDown", "ArrowLeft", "ArrowDown", "ArrowUp", "ArrowLeft")).toEqual([
			"Cardamom bun, price, 2 of 3",
			"Cardamom bun, whole row, 2 of 3",
			"Fruit tart, whole row, 3 of 3",
			"Cardamom bun, whole row, 2 of 3",
			"Today’s menu, whole section",
		]);
		expect(await walk("ArrowDown", "ArrowUp", "ArrowRight", "ArrowDown", "ArrowUp")).toEqual([
			"Visit us, whole section",
			"Today’s menu, whole section",
			"Heading, Today’s menu",
			"Rye loaf, name, 1 of 3",
			"Heading, Today’s menu",
		]);
		expect(drawn("name")).toEqual(["Heading, Today’s menu"]);
	});

	it("starts with the first thing in sight, picks with Enter, and leaves Tab alone", async () => {
		await show(point);
		expect(await walk("ArrowDown")).toEqual(["Site name"]);
		expect((await type("Enter")).defaultPrevented).toBe(true);
		expect(reported).toMatchObject([{ type: "pick", thing: { name: "Site name" }, more: false }]);
		expect((await type("Tab")).defaultPrevented).toBe(false);
	});

	it("reports Escape, also while a box has words in it", async () => {
		await show({ view: { ...point.view, mode: "still" } });
		await type("ArrowDown");
		await type("Escape");
		expect(reported).toEqual([{ type: "escape" }]);
	});
});

describe("pins", () => {
	const withPin = async (state: "unsent" | "done" | "failed" = "done", at = bunPrice) => {
		const things = [await pickAt(at)];
		return { view: { ...point.view, pins: [{ id: "a", n: 2, state, things }] } } as NotesCommand;
	};

	it.each([
		["unsent", "2", "Note 2, Cardamom bun price, not sent"],
		["done", "✓", "Note 2, Cardamom bun price, done"],
		["failed", "!", "Note 2, Cardamom bun price, didn’t work"],
	] as const)("a note that is %s shows %s", async (state, text, label) => {
		await show(await withPin(state));
		expect(pins().map((pin) => [pin.textContent, pin.getAttribute("aria-label")])).toEqual([
			[text, label],
		]);
	});

	it("reports a press on a pin, and where the pin is while it is looked at", async () => {
		await show(await withPin());
		const [pin] = pins();
		pin!.click();
		pin!.focus();
		await frame();
		pin!.blur();
		await frame();
		expect(reported).toEqual([
			{ type: "pin", id: "a" },
			{ type: "peek", id: "a", rect: expect.objectContaining({ width: 28, height: 28 }) },
			{ type: "peek", id: null },
		]);
	});

	it("puts several pins on one thing side by side, inside the page", async () => {
		const command = await withPin("unsent", [500, 380]);
		const [pin] = command.view.pins;
		const all = ["a", "b", "c"].map((id, i) => ({ ...pin!, id, n: i + 1 }));
		await show({ view: { ...command.view, pins: all } });
		const lefts = pins().map((el) => parseFloat(el.style.left));
		expect(new Set(lefts).size).toBe(3);
		for (const left of lefts) expect(left).toBeGreaterThan(0);
	});

	it("keeps the pin of a removed thing where it was, and finds the thing when it is back", async () => {
		const command = await withPin();
		await show(command);
		const row = document.querySelector("#bun")!.parentElement!;
		const list = row.parentElement!;
		const before = pins()[0]!.style.top;
		row.remove();
		await show(command);
		expect(pins()[0]!.style.top).toBe(before);
		list.appendChild(row);
		row.querySelector("#bun-price")!.setAttribute("data-box", "860 700 60 20");
		await vi.waitFor(() => expect(pins()[0]!.style.top).not.toBe(before));
	});

	it("takes next to none of the page’s time while a thing is gone and a clock ticks", async () => {
		const command = await withPin();
		const list = document.querySelector("#menu ul")!;
		const rows = list.innerHTML;
		const clock = document.querySelector("footer")!.appendChild(document.createElement("p"));
		let now = 1000;
		let spent = 0;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const walk = document.createTreeWalker.bind(document);
		vi.spyOn(document, "createTreeWalker").mockImplementation((...args) => {
			now += 40;
			spent += 40;
			return walk(...args);
		});
		list.innerHTML = "";
		await frame();
		await show(command);
		expect(spent).toBe(40);
		await show(structuredClone(command));
		expect(spent).toBe(40);

		for (let second = 0; second < 10; second++) {
			clock.textContent = `${second}`;
			now += 1000;
			await frame();
		}
		expect(spent).toBeLessThan(400);

		list.innerHTML = rows;
		list.querySelector("#bun-price")!.setAttribute("data-box", "860 700 60 20");
		now += 5000;
		await frame();
		expect(pins()[0]!.style.top).toBe("674px");
	});

	it("draws nothing for a thing that is scrolled out of its box, until it can be seen again", async () => {
		const command = await withPin();
		const list = document.querySelector("#menu ul")!;
		const price = document.querySelector("#bun-price")!;
		const shown = () =>
			[...drawing!.querySelectorAll<HTMLElement>(".pin,.box,.glow")]
				.filter((el) => el.style.display !== "none")
				.map((el) => el.className);
		list.setAttribute("style", "overflow:auto");
		await show({ view: { ...command.view, open: "a" }, glow: ["a"] });
		expect(shown()).toEqual(["box", "glow", "pin"]);

		price.setAttribute("data-box", "860 300 60 20");
		await frame();
		expect(shown()).toEqual([]);
		expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();

		await show({ ...command, show: "a" });
		expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toEqual([price]);
		price.setAttribute("data-box", "860 700 60 20");
		await frame();
		expect(shown()).toEqual(["glow", "pin"]);
	});

	it("scrolls to the pin it is asked to show, and lights its thing once", async () => {
		const command = await withPin("done", [300, 990]);
		vi.stubGlobal("innerHeight", 600);
		await show({ ...command, show: "a", glow: ["a"] });
		expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({
			block: "center",
			behavior: "smooth",
		});
		expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts[0]).toBe(
			document.querySelector("#visit-text"),
		);
		const glow = drawing!.querySelector(".glow")!;
		glow.dispatchEvent(new Event("animationend"));
		expect(drawn("glow")).toEqual([]);
		expect(document.querySelector("#visit-text")!.className).toBe("");
	});
});
