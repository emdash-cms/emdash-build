// @vitest-environment jsdom

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	type PageThing,
	type PicksEvent,
	type PicksView,
	picksCommand,
	readPicksEvent,
} from "../src/shared/page-picks.js";
import { startPicks } from "../src/page/picks.js";
import { BAKERY, layOut } from "./page-layout.js";

const BUILDER = "https://build.test";
const off: PicksView = { on: false, picked: [] };
const point: PicksView = { on: true, picked: [] };

const bunPrice: [number, number] = [890, 540];
const bunRow: [number, number] = [500, 560];

let reported: PicksEvent[] = [];
let drawing: ShadowRoot | undefined;
const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

/** The builder's side of the messages. In jsdom the page is its own parent. */
async function tell(command: unknown, from: { origin?: string; source?: Window | null } = {}) {
	window.dispatchEvent(
		new MessageEvent("message", { origin: BUILDER, source: window, data: command, ...from }),
	);
	await frame();
}
const show = (view: PicksView) => tell(picksCommand(view));

beforeEach(async () => {
	layOut(BAKERY);
	reported = [];
	drawing = undefined;
	vi.spyOn(window, "postMessage").mockImplementation(((data: unknown, target: string) => {
		expect(target).toBe(BUILDER);
		reported.push(readPicksEvent(structuredClone(data))!);
	}) as typeof window.postMessage);
	const attach = Element.prototype.attachShadow;
	vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
		expect(init.mode).toBe("closed");
		return (drawing = attach.call(this, init));
	});
	vi.stubGlobal("matchMedia", () => ({ matches: false }));
	Element.prototype.scrollIntoView = vi.fn();
	const listening = vi.spyOn(window, "addEventListener");
	startPicks(BUILDER);
	const [, onMessage] = listening.mock.calls.find(([type]) => (type as string) === "message")!;
	onTestFinished(async () => {
		await show(off);
		window.removeEventListener("message", onMessage as EventListener);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
});

const layer = () => document.querySelector("html > emdash-picks");
const drawn = (look: string) =>
	[...(drawing?.querySelectorAll(`.${look}`) ?? [])].map((el) => el.textContent);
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
		await tell(picksCommand(point), from);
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

	it("leaves the page as it was when picking is over", async () => {
		await show(point);
		expect(layer()).not.toBeNull();
		await show(off);
		expect(layer()).toBeNull();
		expect((await type("ArrowDown")).defaultPrevented).toBe(false);
		expect(on(document.querySelector("#menu-link")!, "click", [740, 30])).toBe(true);
	});
});

describe("pointing and pressing", () => {
	it("lights up what the pointer is on, with its name", async () => {
		await show(point);
		await hover(bunPrice);
		expect(drawn("name")).toEqual(["Cardamom bun, price"]);
		expect(drawn("box")).toHaveLength(1);
		expect(reported).toEqual([]);
	});

	it("reports what was pressed", async () => {
		await show(point);
		press(bunPrice);
		expect(reported).toMatchObject([
			{
				type: "pick",
				thing: { name: "Cardamom bun, price", text: "£3.50" },
				rect: { width: expect.any(Number), height: expect.any(Number) },
			},
		]);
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

	it("outlines what is picked, and finds it again when the page has changed", async () => {
		const picked = [await pickAt([90, 540]), await pickAt(bunPrice)];
		await show({ on: true, picked });
		expect(drawn("picked")).toHaveLength(2);
		const price = document.querySelector("#bun-price")!;
		const row = price.parentElement!;
		price.remove();
		await vi.waitFor(() => expect(drawn("picked")).toHaveLength(1));
		row.appendChild(price);
		await vi.waitFor(() => expect(drawn("picked")).toHaveLength(2));
	});

	it("outlines what is commented on, and says where it is each time it moves", async () => {
		const thing = await pickAt(bunPrice);
		reported.length = 0;
		await show({ on: true, picked: [], open: thing });
		expect(drawn("picked")).toHaveLength(1);
		const places = reported.length;
		document.querySelector("#bun-price")!.setAttribute("data-box", "700 300 60 20");
		await frame();
		await frame();
		expect(reported).toHaveLength(places + 1);
		expect(reported.at(-1)).toEqual({
			type: "place",
			rect: { left: 695, top: 295, width: 70, height: 30 },
		});
		await frame();
		expect(reported).toHaveLength(places + 1);
	});

	it("brings what the owner came back to into view, and outlines it once", async () => {
		const thing = await pickAt(bunPrice);
		const el = document.querySelector("#bun-price")!;
		el.setAttribute("data-box", "860 5000 60 20");
		const scrolled = vi.fn(() => el.setAttribute("data-box", "860 300 60 20"));
		el.scrollIntoView = scrolled;
		await show({ on: true, picked: [thing], open: thing });
		expect(scrolled).not.toHaveBeenCalled();
		await show({ on: true, picked: [thing], open: thing, reveal: 1 });
		await frame();
		await show({ on: true, picked: [thing], open: thing, reveal: 1 });
		await frame();
		expect(scrolled).toHaveBeenCalledOnce();
		expect(reported.at(-1)).toMatchObject({ type: "place", rect: { top: 295 } });
		expect(drawn("picked")).toHaveLength(1);
		el.setAttribute("data-box", "860 5000 60 20");
		await show({ on: true, picked: [thing], open: thing, reveal: 2 });
		await frame();
		expect(scrolled).toHaveBeenCalledTimes(2);
	});

	it("draws nothing for a thing that is scrolled out of its box", async () => {
		const picked = [await pickAt(bunPrice)];
		document.querySelector("#menu ul")!.setAttribute("style", "overflow:auto");
		document.querySelector("#bun-price")!.setAttribute("data-box", "860 300 60 20");
		await show({ on: true, picked });
		expect(drawn("picked")).toEqual([]);
	});

	it("takes next to none of the page’s time while a thing is gone and a clock ticks", async () => {
		const view = { on: true, picked: [await pickAt(bunPrice)] };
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
		document.querySelector("#menu ul")!.innerHTML = "";
		await frame();
		await show(view);
		await show(structuredClone(view));
		for (let second = 0; second < 10; second++) {
			clock.textContent = `${second}`;
			now += 1000;
			await frame();
		}
		expect(spent).toBeGreaterThan(0);
		expect(spent).toBeLessThan(400);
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
		expect(reported).toMatchObject([{ type: "pick", thing: { name: "Site name" } }]);
		expect((await type("Tab")).defaultPrevented).toBe(false);
	});

	it("reports Escape", async () => {
		await show(point);
		await type("Escape");
		expect(reported).toEqual([{ type: "escape" }]);
	});
});
