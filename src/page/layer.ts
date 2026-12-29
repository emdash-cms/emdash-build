import type { NotePin } from "../shared/page-notes.js";
import { NOTES_TAG } from "./look.js";

const CSS = `
div{font:500 13px/1 system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.sheet[hidden]{display:none}
.sheet{position:fixed;inset:0;pointer-events:auto;user-select:none;-webkit-user-select:none}
.sheet.point{cursor:crosshair}
.box,.twin,.name,.pin,.glow{position:absolute;box-sizing:border-box}
.box,.twin,.glow{border-radius:7px}
.box{border:2px solid #b4511f;background:#b4511f0f;box-shadow:0 0 0 1px #fffc}
.twin{border:1.5px dotted #b4511fb0;box-shadow:0 0 0 1px #ffffff8c}
.name{left:0;top:0;max-width:calc(100% - 12px);padding:5px 8px 6px;border-radius:7px;background:#b4511f;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.glow{background:#ffd9a8;mix-blend-mode:multiply;animation:glow 1.3s ease-out forwards}
.pin{width:28px;height:28px;padding:0;border:0;border-radius:50% 50% 50% 5px;display:grid;place-items:center;pointer-events:auto;cursor:pointer;font:inherit;font-weight:650;background:#b4511f;color:#fff;box-shadow:0 0 0 2px #fff,0 3px 12px #0005}
.pin:focus-visible{outline:3px solid #2b2a27;outline-offset:3px}
.pin[data-state=next]{background:#e7c9b8;color:#7d3512}
.pin[data-state=done]{background:#1f7a55}
.pin[data-state=failed]{background:#b3261e}
.pin[data-state=working]::after{content:"";position:absolute;inset:-6px;border-radius:50%;border:2px solid #b4511f}
.said{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@keyframes glow{to{opacity:0}}
@media (prefers-reduced-motion:no-preference){
.pin{transition:background .25s,scale .2s cubic-bezier(.2,.8,.2,1)}
.pin:hover{scale:1.08}
.pin[data-state=working]::after{animation:ring 1.1s ease-out infinite}
@keyframes ring{from{scale:.75}to{scale:1.25;opacity:0}}
}`;

const STATE_WORDS = {
	unsent: "not sent",
	next: "up next",
	working: "being worked on",
	done: "done",
	failed: "didn’t work",
};

export interface Shape {
	look: "box" | "twin" | "name";
	style: string;
	text?: string;
}

export interface Layer {
	host: HTMLElement;
	/** Takes the pointer while notes are being written, so nothing on the page reacts to it. */
	sheet: HTMLElement;
	pins: HTMLElement;
	draw(shapes: Shape[]): void;
	say(text: string): void;
	/** Keeps the layer as large as the page and no larger, so it never adds anything to scroll. */
	fit(): void;
}

/**
 * Everything we draw, in the page's own coordinates so that it scrolls with it. It is a child of
 * `<html>` in a closed root: the site's styles cannot reach it, and a page transition, which
 * replaces the body, leaves it alone.
 */
export function openLayer(): Layer {
	const root = document.documentElement;
	const host = document.createElement(NOTES_TAG);
	host.style.cssText =
		"all:initial!important;position:absolute!important;top:0!important;left:0!important;width:100%!important;overflow:clip!important;pointer-events:none!important;z-index:2147483647!important";
	const shadow = host.attachShadow({ mode: "closed" });
	const add = (className: string, tag = "div") => {
		const el = document.createElement(tag);
		el.className = className;
		return shadow.appendChild(el);
	};
	add("", "style").textContent = CSS;
	// Sized in here, where the site cannot watch it change.
	const page = add("page");
	const sheet = add("sheet");
	const shapesIn = add("shapes");
	const pins = add("pins");
	const said = add("said");
	said.setAttribute("aria-live", "polite");
	root.appendChild(host);

	return {
		host,
		sheet,
		pins,
		draw(shapes) {
			while (shapesIn.childElementCount > shapes.length) shapesIn.lastChild!.remove();
			shapes.forEach(({ look, style, text = "" }, i) => {
				const el = shapesIn.children[i] ?? shapesIn.appendChild(document.createElement("div"));
				if (el.className !== look) el.className = look;
				if (el.textContent !== text) el.textContent = text;
				restyle(el, style);
			});
		},
		say(text) {
			said.textContent = text;
		},
		fit() {
			// Without our own height first, or a page that got shorter would stay as tall as we are.
			page.style.height = "0";
			page.style.height = `${root.scrollHeight}px`;
		},
	};
}

/** Written only when it changed: this runs on every frame. */
export function restyle(el: Element, style: string): void {
	if (el.getAttribute("style") !== style) el.setAttribute("style", style);
}

export function dressPin(button: HTMLElement, { n, state }: NotePin, about: string): void {
	button.className = "pin";
	button.dataset.state = state;
	button.textContent = state === "done" ? "✓" : state === "failed" ? "!" : String(n);
	button.setAttribute(
		"aria-label",
		`Note ${n}, ${about.replaceAll(",", "")}, ${STATE_WORDS[state]}`,
	);
}
