import {
	CONTROLS,
	HEADINGS,
	PICKS_TAG,
	hasBackdrop,
	hasBigMedia,
	holds,
	isBoxed,
	isButton,
	isField,
	isInline,
	isShown,
	isSolid,
	mediaOf,
	rectOf,
	tightBox,
} from "./look.js";
import { hasOwnText, hasWords, wordsOf } from "./words.js";

/** The smallest thing worth pointing at: some words, a picture, a button. */
export interface Leaf {
	el: Element;
	/** What is meant is the picture painted behind the element, not what is in it. */
	backdrop: boolean;
}

/** A link or button that reads as one thing, not one wrapped around a whole card. */
export const isUnit = (control: Element) =>
	isField(control) ||
	(!control.querySelector(`${HEADINGS},p,li`) &&
		!hasBigMedia(control) &&
		wordsOf(control).length <= 90 &&
		(!!wordsOf(control) || !!control.querySelector("svg,img")));

function controlHolds(control: Element, x: number, y: number): boolean {
	if (isButton(control)) return holds(rectOf(control), x, y, 1);
	if (isField(control) || control.matches("summary")) return holds(rectOf(control), x, y, 6);
	const line = rectOf(control);
	const { left, right, top, bottom } = tightBox(control);
	return holds(
		{ left, right, top: Math.min(top, line.top), bottom: Math.max(bottom, line.bottom) },
		x,
		y,
		6,
	);
}

/** The block of words this element belongs to, or the one CMS field inside it. */
function textAt(el: Element, x: number, y: number): Element | null {
	for (let up: Element | null = el; up && isInline(up); up = up.parentElement)
		if (up.hasAttribute("data-eb-f") && hasWords(wordsOf(up)) && holds(tightBox(up), x, y, 4))
			return up;

	const isBlock = (child: Element) =>
		!isInline(child) && !child.matches("br,svg,img") && isShown(child) && !!wordsOf(child);
	let block = el;
	while (
		isInline(block) &&
		block.parentElement &&
		![...block.parentElement.children].some((child) => child !== block && isBlock(child))
	)
		block = block.parentElement;
	if (block.matches("body,main,html")) return null;

	const children = [...block.children];
	if (
		!isInline(block) &&
		!hasOwnText(block) &&
		!children.some((child) => isInline(child) && wordsOf(child))
	)
		return null;
	if (children.some(isBlock)) return ownTextHolds(block, x, y) ? block : null;
	return holds(tightBox(block), x, y, 6) || (isBoxed(block) && holds(rectOf(block), x, y))
		? block
		: null;
}

const ownTextHolds = (el: Element, x: number, y: number) =>
	[...el.childNodes].some((node) => {
		if (!(node instanceof Text) || !node.data.trim()) return false;
		const range = document.createRange();
		range.selectNode(node);
		return [...range.getClientRects()].some((line) => holds(line, x, y, 3));
	});

/** The link, button or field whose words are all there is, as in the padding around a menu link. */
function onlyPartIn(text: Element): Element | undefined {
	const [part, another] = text.querySelectorAll(`${CONTROLS},[data-eb-f]`);
	if (!part || another || wordsOf(part) !== wordsOf(text)) return;
	return !part.matches(CONTROLS) || isUnit(part) ? part : undefined;
}

/** What the element gives to point at in this spot, if anything. */
function leafOn(el: Element, x: number, y: number): Leaf | null {
	const control = el.closest(CONTROLS);
	if (control && isShown(control) && isUnit(control) && controlHolds(control, x, y))
		return { el: control, backdrop: false };
	const media = mediaOf(el);
	if (media) return rectOf(media).width > 2 ? { el: media, backdrop: false } : null;
	const text = textAt(el, x, y);
	if (text) return { el: onlyPartIn(text) ?? text, backdrop: false };
	return hasBackdrop(el) ? { el, backdrop: true } : null;
}

export const underPoint = (x: number, y: number) =>
	document.elementsFromPoint(x, y).filter((el) => el.localName !== PICKS_TAG);

/** The first thing under the pointer that can really be seen there. */
export function leafAt(x: number, y: number): Leaf | null {
	let cover: Element | undefined;
	for (const el of underPoint(x, y)) {
		if (el === document.documentElement || el === document.body) return null;
		if (cover && !el.contains(cover)) continue;
		const leaf = leafOn(el, x, y);
		if (leaf) return leaf;
		if (!mediaOf(el) && isSolid(el)) cover ??= el;
	}
	return null;
}

/** Everything on the page that can be pointed at, in reading order. */
export function everyLeaf(): Leaf[] {
	const found = new Map<Element, Leaf>();
	const add = (el: Element, box: DOMRect | undefined) => {
		if (!box || box.width <= 2 || box.height <= 2 || !isShown(el)) return;
		const leaf = leafOn(el, box.left + box.width / 2, box.top + box.height / 2);
		if (leaf && !found.has(leaf.el)) found.set(leaf.el, leaf);
	};
	const walk = document.createTreeWalker(
		document.body,
		NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
	);
	for (let node = walk.nextNode(); node; node = walk.nextNode()) {
		if (node instanceof Element) {
			if (mediaOf(node) === node || node.matches(CONTROLS) || hasBackdrop(node))
				add(node, rectOf(node));
		} else if (node.parentElement && /\S/.test((node as Text).data)) {
			const range = document.createRange();
			range.selectNode(node);
			add(node.parentElement, range.getClientRects()[0]);
		}
	}
	return [...found.values()];
}
