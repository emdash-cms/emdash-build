import { PICKS_TAG } from "./look.js";

const CSS = `
div{font:500 12px/1 system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.sheet{position:fixed;inset:0;pointer-events:auto;user-select:none;-webkit-user-select:none;cursor:default}
.box,.picked,.name{position:absolute;box-sizing:border-box}
.box,.picked{border:1.5px solid #2f6fed;border-radius:3px}
.picked{background:#2f6fed14}
.name{left:0;top:0;max-width:calc(100% - 12px);padding:4px 7px 5px;border-radius:5px;background:#2f6fed;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.said{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}`;

export interface Shape {
	look: "box" | "picked" | "name";
	style: string;
	text?: string;
}

export interface Layer {
	host: HTMLElement;
	/** Takes the pointer, so nothing on the page reacts to it. */
	sheet: HTMLElement;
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
	const host = document.createElement(PICKS_TAG);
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
	const said = add("said");
	said.setAttribute("aria-live", "polite");
	root.appendChild(host);

	return {
		host,
		sheet,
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
function restyle(el: Element, style: string): void {
	if (el.getAttribute("style") !== style) el.setAttribute("style", style);
}
