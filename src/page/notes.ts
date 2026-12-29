/**
 * Notes, as the page sees them. The builder owns every note: this draws the last view it sent and
 * reports what is pointed at, pressed and chosen. It keeps nothing and decides nothing.
 */
import {
	type NotePin,
	type NotesCommand,
	type NotesEvent,
	type NotesView,
	type PageThing,
	type ThingRect,
	noteAbout,
	notesCommand,
	notesEvent,
} from "../shared/page-notes.js";
import { PREVIEW_COMMAND_SOURCE } from "../shared/preview-navigation.js";
import { type Named, around, boxOfNamed, thingAt } from "./describe.js";
import { candidates, findThing } from "./find.js";
import { type Shape, dressPin, openLayer, restyle } from "./layer.js";
import { underPoint } from "./leaf.js";
import { styleOf } from "./look.js";
import { step } from "./steps.js";
import { toThing } from "./thing.js";

const PIN = 28;
const IS_MAC = /^Mac/.test(navigator.platform);

/** A corner of the page's own pixels, or a box in them. */
interface Spot {
	left: number;
	top: number;
	width: number;
	height: number;
}

const isPicture = ({ kind }: Named) => /^(photo|video|embed|drawing)$/.test(kind);
const isSection = ({ kind }: Named) => /^(section|page)$/.test(kind);
const spoken = ({ name, el, twins }: Named) =>
	twins.length > 1 ? `${name}, ${twins.indexOf(el) + 1} of ${twins.length}` : name;
const boxStyle = ({ left, top, width, height }: Spot) =>
	`left:${left}px;top:${top}px;width:${width}px;height:${height}px`;

export function startNotes(builderOrigin: string): void {
	const post = (event: NotesEvent) => window.parent.postMessage(notesEvent(event), builderOrigin);
	let notes: ReturnType<typeof openNotes> | undefined;
	const obey = (command: NotesCommand) => {
		const { mode, pins, picked } = command.view;
		if (mode === "off" && !pins.length && !picked.length) {
			notes?.close();
			notes = undefined;
			return;
		}
		notes ??= openNotes(post);
		notes.show(command);
	};
	window.addEventListener("message", ({ source, origin, data }) => {
		if (source !== window.parent || origin !== builderOrigin) return;
		const command = data as ReturnType<typeof notesCommand> | null;
		if (command?.source !== PREVIEW_COMMAND_SOURCE || command.type !== "notes") return;
		// A page that is still arriving would look as if it had lost things.
		if (document.readyState !== "loading") obey(command);
		else document.addEventListener("DOMContentLoaded", () => obey(command), { once: true });
	});
}

function openNotes(post: (event: NotesEvent) => void) {
	const layer = openLayer();
	const closing = new AbortController();
	const { signal } = closing;
	let view: NotesView = { mode: "off", pins: [], picked: [] };
	let found = new Map<PageThing, Named | null>();
	/** What the pointer or the arrow keys are on, and what makes it light up, if anything does. */
	let current: Named | null = null;
	let lit: "pointer" | "keys" | null = null;
	let pointer = { x: 0, y: 0, moved: false };
	let page: Spot = { left: 0, top: 0, width: 0, height: 0 };
	const buttons = new Map<string, HTMLButtonElement>();
	const glows = new Map<HTMLElement, NotePin>();
	let peeked: string | null = null;
	const sent = { peek: "", place: "" };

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
		const things = [...view.pins.flatMap((pin) => pin.things), ...view.picked];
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
		if (view.mode === "point" && (pointer.moved || (lit === "pointer" && isScrolled))) {
			pointer.moved = false;
			current = thingAt(pointer.x, pointer.y);
			lit = "pointer";
		}
		drawShapes();
		const spots = placePins();
		for (const [glow, pin] of glows) {
			const [named] = inSight(pin.things);
			restyle(glow, named ? boxStyle(outlineOf(named)) : "display:none");
		}
		report(spots);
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
		const outline = (named: Named, look: "box" | "twin") =>
			shapes.push({ look, style: boxStyle(outlineOf(named)) });
		const open = view.pins.find(({ id }) => id === view.open);
		const chosen = inSight([...view.picked, ...(open?.things ?? [])]);
		for (const named of chosen) outline(named, "box");
		if (lit && current?.el.isConnected && isInSight(current)) {
			const { el, twins } = current;
			for (const twin of twins) {
				const other = { ...current, el: twin };
				if (twin !== el && isInSight(other)) outline(other, "twin");
			}
			if (!chosen.some((named) => named.el === el)) outline(current, "box");
			shapes.push(nameTag(outlineOf(current), spoken(current)));
		}
		layer.draw(shapes);
	}

	/** Above the top left corner, or the nearest place to it that is in sight. */
	function nameTag({ left, top, height }: Spot, text: string): Shape {
		const sight = -page.top;
		const above = top - 28;
		const below = top + height + 4;
		const y =
			above > sight ? above : below < sight + innerHeight - 28 ? below : Math.max(top, sight) + 8;
		return {
			look: "name",
			style: `translate:max(6px,min(${left}px,${page.width - 6}px - 100%)) ${y}px`,
			text,
		};
	}

	/** Each pin at the top right corner of its thing, beside the words, and beside the pins already there. */
	function placePins(): Map<string, Spot> {
		const spots = new Map<string, Spot>();
		for (const pin of view.pins) {
			const button = buttons.get(pin.id)!;
			const [named] = inSight(pin.things);
			if (!named && pin.things.some((thing) => found.get(thing)?.el.isConnected)) {
				restyle(button, "display:none");
				continue;
			}
			const { at } = pin.things[0]!;
			const box = named ? onLayer(named) : undefined;
			const right = box ? box.left + box.width : at[0] * page.width;
			const isInside = !!named && (isPicture(named) || isSection(named));
			const last = page.width - PIN - 6;
			let left = Math.max(6, Math.min(isInside ? right - PIN - 10 : right - 2, last));
			// Without room beside the words it goes clear above them.
			const lift = isInside ? 10 : left < right - 2 ? -PIN - 3 : 2 - PIN;
			const top = Math.max(4, (box?.top ?? at[1]) + lift);
			const isTaken = () =>
				[...spots.values()].some(
					(other) => Math.abs(other.left - left) < PIN && Math.abs(other.top - top) < PIN,
				);
			let step = isInside ? -PIN - 4 : PIN + 4;
			for (let tries = view.pins.length; tries && isTaken(); tries--) {
				if (left + step > last) step = -step;
				left += step;
			}
			spots.set(pin.id, { left, top, width: PIN, height: PIN });
			restyle(button, `left:${left}px;top:${top}px`);
		}
		return spots;
	}

	/* Reporting */

	const inWindow = ({ left, top, width, height }: Spot): ThingRect => ({
		left: Math.round(left + page.left),
		top: Math.round(top + page.top),
		width: Math.round(width),
		height: Math.round(height),
	});

	function report(spots: Map<string, Spot>) {
		const spot = peeked === null ? undefined : spots.get(peeked);
		const peek: NotesEvent =
			peeked !== null && spot
				? { type: "peek", id: peeked, rect: inWindow(spot) }
				: { type: "peek", id: null };
		if (JSON.stringify(peek) !== sent.peek) {
			if (sent.peek || peek.id !== null) post(peek);
			sent.peek = JSON.stringify(peek);
		}

		const things = view.pins.find(({ id }) => id === view.open)?.things ?? view.picked.slice(-1);
		const [named] = onPage(things);
		const place = things.length
			? JSON.stringify([view.open, things, named && inWindow(onLayer(named))])
			: "";
		if (place && place !== sent.place)
			post({ type: "place", rect: named ? inWindow(onLayer(named)) : null });
		sent.place = place;
	}

	function pick(named: Named, more: boolean) {
		current = named;
		lit = null;
		post({ type: "pick", thing: toThing(named), within: around(named).map(toThing), more });
	}

	/* The pointer */

	const isMore = (event: MouseEvent | KeyboardEvent) => (IS_MAC ? event.metaKey : event.ctrlKey);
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
	sheet.addEventListener("click", (event) =>
		pick(thingAt(event.clientX, event.clientY), isMore(event)),
	);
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
			if (view.mode === "off" || event.target === host || isSiteOnTop()) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		},
		{ capture: true, signal },
	);

	/* The keyboard */

	window.addEventListener(
		"keydown",
		(event) => {
			if (view.mode === "off" || event.isComposing || isSiteOnTop()) return;
			if (event.key === "Escape") post({ type: "escape" });
			else if (event.key === "Enter") {
				if (event.target === host) return;
				if (view.mode === "point" && current?.el.isConnected) pick(current, isMore(event));
			} else if (event.key.startsWith("Arrow")) {
				if (view.mode === "point") moveTo(step(event.key, current));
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
		bringIntoView(named, "instant");
		layer.say(spoken(named));
	}

	function bringIntoView(named: Named, behavior: ScrollBehavior) {
		const { top, bottom, height } = boxOfNamed(named);
		if (isInSight(named) && top >= 40 && bottom <= innerHeight - 40) return;
		named.el.scrollIntoView({ block: height > innerHeight * 0.6 ? "start" : "center", behavior });
	}

	/* What the builder says */

	function dressPins() {
		for (const [id, button] of buttons)
			if (!view.pins.some((pin) => pin.id === id)) {
				button.remove();
				buttons.delete(id);
				if (peeked === id) peeked = null;
			}
		for (const pin of view.pins) {
			let button = buttons.get(pin.id);
			if (!button) {
				const { id } = pin;
				button = document.createElement("button");
				button.addEventListener("click", () => post({ type: "pin", id }));
				for (const type of ["pointerenter", "focus"])
					button.addEventListener(type, () => (peeked = id));
				for (const type of ["pointerleave", "blur"])
					button.addEventListener(type, () => {
						if (peeked === id) peeked = null;
					});
				buttons.set(id, button);
				layer.pins.appendChild(button);
			}
			dressPin(button, pin, noteAbout(pin));
		}
	}

	function glowOnce(pin: NotePin) {
		const glow = document.createElement("div");
		glow.className = "glow";
		glow.addEventListener("animationend", () => {
			glow.remove();
			glows.delete(glow);
		});
		glows.set(glow, pin);
		layer.pins.insertBefore(glow, layer.pins.firstChild);
	}

	return {
		show({ view: next, show, glow = [] }: NotesCommand) {
			view = next;
			if (view.mode !== "point") lit = null;
			if (view.mode === "off") current = null;
			sheet.hidden = view.mode === "off";
			sheet.classList.toggle("point", view.mode === "point");
			look();
			dressPins();
			for (const pin of view.pins) if (glow.includes(pin.id)) glowOnce(pin);
			const pin = view.pins.find(({ id }) => id === show);
			if (!pin) return;
			const isCalm = matchMedia("(prefers-reduced-motion: reduce)").matches;
			const behavior = isCalm ? "instant" : "smooth";
			const [named] = onPage(pin.things);
			if (named) bringIntoView(named, behavior);
			else scrollTo({ top: pin.things[0]!.at[1] - innerHeight / 2, behavior });
		},
		close() {
			cancelAnimationFrame(frame);
			watcher.disconnect();
			closing.abort();
			host.remove();
		},
	};
}
