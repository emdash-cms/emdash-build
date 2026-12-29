/** How things look on the page: what can be seen, where it is, and what is painted behind it. */

import { once } from "./look-over.js";

export interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
	width: number;
	height: number;
}

export const HEADINGS = "h1,h2,h3,h4,h5,h6";
export const CONTROLS =
	"a[href],button,summary,label,input:not([type=hidden]),select,textarea,[role=button],[role=tab]";
export const MEDIA = "img,video,canvas,iframe,object,embed";
export const SILENT = "script,style,noscript,template,svg,[hidden]";
/** The element that holds everything we draw. */
export const PICKS_TAG = "emdash-picks";

export const styleOf = (el: Element) => getComputedStyle(el);
export const rectOf = (el: Element) => el.getBoundingClientRect();
export const pixels = (value: string) => parseFloat(value) || 0;

export const isShown = once(
	(el: Element) => el.getClientRects().length > 0 && styleOf(el).visibility !== "hidden",
);

export const isInline = (el: Element) => /^(inline|contents|ruby)$/.test(styleOf(el).display);

export const holds = (box: Omit<Box, "width" | "height">, x: number, y: number, pad = 0) =>
	x >= box.left - pad && x <= box.right + pad && y >= box.top - pad && y <= box.bottom + pad;

/** The space its words take, not the line they could have filled. */
export function tightBox(el: Element): DOMRect {
	const range = document.createRange();
	range.selectNodeContents(el);
	const box = range.getBoundingClientRect();
	return box.width && box.height ? box : rectOf(el);
}

/** Where a thing can be seen: around its words when it is words, and never past a box that cuts it off. */
export function boxOf(el: Element, isWords: boolean): Box {
	let { left, top, right, bottom } = isWords && !isBoxed(el) ? tightBox(el) : rectOf(el);
	for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
		if (styleOf(up).overflow === "visible") continue;
		const clip = rectOf(up);
		left = Math.max(left, clip.left);
		top = Math.max(top, clip.top);
		right = Math.min(right, clip.right);
		bottom = Math.min(bottom, clip.bottom);
	}
	return {
		left,
		top,
		right,
		bottom,
		width: Math.max(0, right - left),
		height: Math.max(0, bottom - top),
	};
}

/** The picture an element is or belongs to. A drawing is one thing, whatever shapes it is made of. */
export function mediaOf(el: Element): Element | null {
	let svg = el.closest("svg");
	if (!svg) return el.matches(MEDIA) ? el : null;
	for (let up; (up = svg.parentElement?.closest("svg"));) svg = up;
	return svg;
}

export function isIcon(el: Element): boolean {
	const box = rectOf(el);
	return box.width <= 56 && box.height <= 56;
}

export const hasBigMedia = (el: Element) =>
	[...el.querySelectorAll(`${MEDIA},svg`)].some((media) => isShown(media) && !isIcon(media));

export function hasBackdrop(el: Element): boolean {
	const image = styleOf(el).backgroundImage;
	return /url\(/.test(image) && !/url\("?data:image\/svg/.test(image);
}

/** Painted, so nothing shows through it. */
export function isSolid(el: Element): boolean {
	const style = styleOf(el);
	const alpha = /^rgba\(.*,\s*([\d.]+)\)$/.exec(style.backgroundColor)?.[1];
	return (
		style.backgroundColor !== "transparent" && (!alpha || +alpha > 0.6) && +style.opacity > 0.6
	);
}

/** Words with a box of their own around them: a button, a badge, a card. */
export function isBoxed(el: Element): boolean {
	const style = styleOf(el);
	const framed =
		isSolid(el) ||
		(pixels(style.borderLeftWidth) > 0 && pixels(style.borderTopWidth) > 0) ||
		style.boxShadow !== "none";
	return framed && pixels(style.paddingLeft) >= 6;
}

export const isField = (el: Element) => el.matches("input,select,textarea");

export const isButton = (el: Element) =>
	el.matches("button,[role=button],input[type=submit]") ||
	isBoxed(el) ||
	(/(^|\s)(btn|button)(\s|-|$)/i.test(el.getAttribute("class") ?? "") && isSolid(el));
