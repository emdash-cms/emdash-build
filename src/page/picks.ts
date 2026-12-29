/**
 * Picking, as the page sees it. The builder owns what is picked: this outlines the last view it sent
 * and reports what is pressed. It keeps nothing and decides nothing.
 */
import {
	type PageThing,
	type PicksEvent,
	type PicksView,
	type ThingRect,
	picksCommand,
	picksEvent,
} from "../shared/page-picks.js";
import { PREVIEW_COMMAND_SOURCE } from "../shared/preview-navigation.js";
import { type Named, boxOfNamed, thingAt } from "./describe.js";
import { candidates, findThing } from "./find.js";
import { type Shape, openLayer } from "./layer.js";
import { underPoint } from "./leaf.js";
import { styleOf } from "./look.js";
import { step } from "./steps.js";
import { toThing } from "./thing.js";

/** A box in the page's own pixels. */
type Spot = ThingRect;

const isPicture = ({ kind }: Named) => /^(photo|video|embed|drawing)$/.test(kind);
const isSection = ({ kind }: Named) => /^(section|page)$/.test(kind);
const spoken = ({ name, el, twins }: Named) =>
	twins.length > 1 ? `${name}, ${twins.indexOf(el) + 1} of ${twins.length}` : name;
const boxStyle = ({ left, top, width, height }: Spot) =>
	`left:${left}px;top:${top}px;width:${width}px;height:${height}px`;

export function startPicks(builderOrigin: string): void {
	const post = (event: PicksEvent) => window.parent.postMessage(picksEvent(event), builderOrigin);
	let picks: ReturnType<typeof openPicks> | undefined;
	const obey = (view: PicksView) => {
		if (view.on) (picks ??= openPicks(post)).show(view);
		else {
			picks?.close();
			picks = undefined;
		}
	};
	window.addEventListener("message", ({ source, origin, data }) => {
		if (source !== window.parent || origin !== builderOrigin) return;
		const command = data as ReturnType<typeof picksCommand> | null;
		if (command?.source !== PREVIEW_COMMAND_SOURCE || command.type !== "picks") return;
		// A page that is still arriving would look as if it had lost things.
		if (document.readyState !== "loading") obey(command.view);
		else document.addEventListener("DOMContentLoaded", () => obey(command.view), { once: true });
	});
}

function openPicks(post: (event: PicksEvent) => void) {
	const layer = openLayer();
	const closing = new AbortController();
	const { signal } = closing;
	let view: PicksView = { on: true, picked: [] };
	let found = new Map<PageThing, Named | null>();
	/** What the pointer or the arrow keys are on, and what makes it light up, if anything does. */
	let current: Named | null = null;
	let lit: "pointer" | "keys" | null = null;
	let pointer = { x: 0, y: 0, moved: false };
	let page: Spot = { left: 0, top: 0, width: 0, height: 0 };
	/** Where the builder last heard the open thing is. */
	let placed = "";
	let revealed: number | undefined;

	/* Finding */

	/** By the thing as text, because every view brings its things anew. */
	let known = new Map<string, Named | null>();
	let isChanged = false;
	let lookedAt = 0;
	let lookTook = 0;
	const watcher = new MutationObserver(() => (isChanged = true));
	watcher.observe(document.documentElement, {
		attributes: true,
		childList: true,
		characterData: true,
		subtree: true,
	});

	// A picture that arrives and a new width show things too, without a word of it in the page.
	for (const type of ["load", "resize"])
		window.addEventListener(type, () => (isChanged = true), { capture: true, signal });

	function look() {
		const things = [...view.picked, ...(view.open ? [view.open] : [])];
		const keys = things.map((thing) => JSON.stringify(thing));
		if (keys.length && (isChanged || !keys.every((key) => known.has(key)))) {
			const start = performance.now();
			const all = candidates();
			known = new Map(keys.map((key, i) => [key, findThing(things[i]!, all)]));
			isChanged = false;
			lookedAt = performance.now();
			lookTook = lookedAt - start;
		}
		found = new Map(things.map((thing, i) => [thing, known.get(keys[i]!) ?? null]));
	}
	// What is gone may never come back on a page that never stops changing, so looking for it may
	// take no more than a fiftieth of the time.
	const lookAgain = () =>
		isChanged &&
		performance.now() - lookedAt > Math.max(300, lookTook * 50) &&
		[...found.values()].some((named) => !named?.el.isConnected) &&
		look();
	const onPage = (things: PageThing[]) =>
		things
			.map((thing) => found.get(thing))
			.filter((named): named is Named => !!named?.el.getClientRects().length);
	/** Not scrolled out of a carousel or another box that cuts it off. */
	const isInSight = (named: Named) => {
		const { width, height } = boxOfNamed(named);
		return width > 0 && height > 0;
	};
	const inSight = (things: PageThing[]) => onPage(things).filter(isInSight);

	/* Drawing */

	// On every frame, because things move with scrolling, late images, fonts and the site's own motion.
	let frame = requestAnimationFrame(function draw() {
		lookAgain();
		layer.fit();
		const { left, top, width, height } = layer.host.getBoundingClientRect();
		const isScrolled = left !== page.left || top !== page.top;
		page = { left, top, width, height };
		if (pointer.moved || (lit === "pointer" && isScrolled)) {
			pointer.moved = false;
			current = thingAt(pointer.x, pointer.y);
			lit = "pointer";
		}
		drawShapes();
		placeOpen();
		frame = requestAnimationFrame(draw);
	});

	const onLayer = (named: Named): Spot => {
		const { left, top, width, height } = boxOfNamed(named);
		return { left: left - page.left, top: top - page.top, width, height };
	};

	function outlineOf(named: Named): Spot {
		const box = onLayer(named);
		const pad = isPicture(named) ? -3 : 5;
		// Rows and sections touch, so what is around one stays off the next.
		const padY = isSection(named) ? -3 : named.kind === "item" ? 0 : pad;
		const left = Math.max(box.left - pad, 2);
		const right = Math.min(box.left + box.width + pad, page.width - 2);
		const top = Math.max(box.top - padY, 2);
		return { left, top, width: right - left, height: box.top + box.height + padY - top };
	}

	function drawShapes() {
		const shapes: Shape[] = [];
		// What is commented on again is picked already.
		const byElement = new Map(inSight([...found.keys()]).map((named) => [named.el, named]));
		const chosen = [...byElement.values()];
		for (const named of chosen) shapes.push({ look: "picked", style: boxStyle(outlineOf(named)) });
		if (lit && current?.el.isConnected && isInSight(current)) {
			const { el } = current;
			const box = outlineOf(current);
			if (!chosen.some((named) => named.el === el))
				shapes.push({ look: "box", style: boxStyle(box) });
			shapes.push(nameTag(box, current.name));
		}
		layer.draw(shapes);
	}

	/** Above the top left corner, or the nearest place to it that is in sight. */
	function nameTag({ left, top, height }: Spot, text: string): Shape {
		const sight = -page.top;
		const above = top - 25;
		const below = top + height + 4;
		const y =
			above > sight ? above : below < sight + innerHeight - 28 ? below : Math.max(top, sight) + 8;
		return {
			look: "name",
			style: `translate:max(6px,min(${left}px,${page.width - 6}px - 100%)) ${y}px`,
			text,
		};
	}

	const inWindow = (named: Named): ThingRect => {
		const { left, top, width, height } = outlineOf(named);
		return {
			left: Math.round(left + page.left),
			top: Math.round(top + page.top),
			width: Math.round(width),
			height: Math.round(height),
		};
	};

	/** The owner's box stays beside its thing while the page scrolls or changes. */
	function placeOpen() {
		const named = view.open && found.get(view.open);
		if (!named?.el.getClientRects().length) return;
		if (view.reveal !== revealed) {
			revealed = view.reveal;
			placed = "";
			if (revealed) bringIntoView(named);
		}
		const rect = inWindow(named);
		const place = JSON.stringify(rect);
		if (place !== placed) post({ type: "place", rect });
		placed = place;
	}

	function pick(named: Named) {
		current = named;
		lit = null;
		const rect = inWindow(named);
		placed = JSON.stringify(rect);
		post({ type: "pick", thing: toThing(named), rect });
	}

	/* The pointer */

	const { sheet, host } = layer;
	// The browser shows these above our layer, and lets nothing outside a modal dialog be pressed.
	const isSiteOnTop = () => !!document.querySelector(":is(:modal, :popover-open)");
	// What happens on our layer is not the site's business.
	for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
		host.addEventListener(type, (event) => event.stopPropagation());
	sheet.addEventListener("pointermove", ({ clientX: x, clientY: y }) => {
		// A page scrolled by the keyboard moves under a pointer that is still.
		if (x !== pointer.x || y !== pointer.y) pointer = { x, y, moved: true };
	});
	sheet.addEventListener("pointerleave", () => {
		pointer.moved = false;
		if (lit === "pointer") lit = null;
	});
	sheet.addEventListener("click", (event) => pick(thingAt(event.clientX, event.clientY)));
	sheet.addEventListener(
		"wheel",
		(event) => {
			// The sheet is not in the scrolling box under it, so the browser would scroll the page instead.
			const { clientX, clientY, deltaX, deltaY } = event;
			for (const el of underPoint(clientX, clientY)) {
				if (el.matches("html,body") || !/auto|scroll/.test(styleOf(el).overflow)) continue;
				const { scrollLeft, scrollTop } = el;
				el.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
				if (el.scrollLeft === scrollLeft && el.scrollTop === scrollTop) continue;
				event.preventDefault();
				return;
			}
		},
		{ passive: false },
	);
	// Space on a focused button is a click too, and never reaches the sheet.
	window.addEventListener(
		"click",
		(event) => {
			if (event.target === host || isSiteOnTop()) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		},
		{ capture: true, signal },
	);

	/* The keyboard */

	window.addEventListener(
		"keydown",
		(event) => {
			if (event.isComposing || isSiteOnTop()) return;
			if (event.key === "Escape") post({ type: "escape" });
			else if (event.key === "Enter") {
				if (current?.el.isConnected) pick(current);
			} else if (event.key.startsWith("Arrow")) {
				moveTo(step(event.key, current));
			} else return;
			event.preventDefault();
			event.stopImmediatePropagation();
		},
		{ capture: true, signal },
	);

	function moveTo(named: Named | null) {
		if (!named) return;
		current = named;
		lit = "keys";
		bringIntoView(named);
		layer.say(spoken(named));
	}

	function bringIntoView(named: Named) {
		const { top, bottom, height } = boxOfNamed(named);
		if (isInSight(named) && top >= 40 && bottom <= innerHeight - 40) return;
		named.el.scrollIntoView({
			block: height > innerHeight * 0.6 ? "start" : "center",
			behavior: "instant",
		});
	}

	return {
		show(next: PicksView) {
			view = next;
			look();
		},
		close() {
			cancelAnimationFrame(frame);
			watcher.disconnect();
			closing.abort();
			host.remove();
		},
	};
}
