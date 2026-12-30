/** The parts of a page: its sections, and the cards, rows and columns that repeat in them. */
import { isUnit } from "./leaf.js";
import {
	CONTROLS,
	HEADINGS,
	MEDIA,
	SILENT,
	hasBackdrop,
	hasBigMedia,
	isInline,
	isShown,
	mediaOf,
	pixels,
	styleOf,
} from "./look.js";
import { once } from "./look-over.js";
import { capital, hasOwnText, hasWords, isFigure, says, short, spaced, wordsOf } from "./words.js";

/** Where it is written. The place a component is used says more than the component's own file. */
export const markOf = (el: Element) =>
	el.getAttribute("data-eb-at") ?? el.getAttribute("data-eb") ?? undefined;

const comesBefore = (a: Element, b: Element) =>
	!!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/** The child of `holder` that `el` is in. */
function childOf(holder: Element, el: Element): Element | null {
	let child: Element | null = el;
	while (child && child.parentElement !== holder) child = child.parentElement;
	return child;
}

/* Sections */

export const isLandmark = (el: Element) => el.matches("section,header,footer,nav,aside,article");

/** A box around the one thing in it, or around several sections. */
const isWrapper = once((part: Element): boolean => {
	const children = [...part.children].filter((child) => isShown(child) && !child.matches(SILENT));
	const sections = children.filter(
		(child) => isLandmark(child) || child.querySelector("section,header,footer"),
	);
	return children.length === 1 || sections.length >= 2;
});

/** The part of the page an element is in: the outermost landmark, looking through boxes that only wrap others. */
export const sectionOf = once((el: Element): Element | null => {
	const main = document.querySelector("main");
	const holder = main && main !== el && main.contains(el) ? main : document.body;
	let part = childOf(holder, el);
	while (part && !isLandmark(part) && part !== el && isWrapper(part)) part = childOf(part, el);
	return part;
});

export function labelOf(el: Element): string {
	const by = el.getAttribute("aria-labelledby");
	const label = by
		? by
				.split(/\s+/)
				.map((id) => document.getElementById(id)?.textContent ?? "")
				.join(" ")
		: el.getAttribute("aria-label");
	return (label ?? "").replace(/\s+/g, " ").trim();
}

/** The page's one big heading. */
export const headline = once((): Element | null => {
	const all = [...document.querySelectorAll("h1")].filter(isShown);
	return all.length === 1 ? all[0]! : null;
});

export const headingsIn = once((el: Element) =>
	[...el.querySelectorAll(HEADINGS)].filter(
		(heading) => isShown(heading) && hasWords(wordsOf(heading)),
	),
);

export function headingBefore(el: Element, within: Element): Element | undefined {
	const all = headingsIn(within);
	let [from, to] = [0, all.length];
	while (from < to) {
		const middle = (from + to) >> 1;
		if (comesBefore(all[middle]!, el)) from = middle + 1;
		else to = middle;
	}
	return all[from - 1];
}

export function headingFollows(el: Element, within: Element): boolean {
	const last = headingsIn(within).at(-1);
	return !!last && comesBefore(el, last);
}

/** The heading that speaks for a whole section, rather than for one card or column in it. */
const ownHeading = once((section: Element): Element | null => {
	const all = headingsIn(section);
	const level = Math.min(...all.map((heading) => +heading.tagName[1]!));
	const top = all.filter((heading) => +heading.tagName[1]! === level);
	return top.length === 1 || (top.length && !areInSeparateParts(top)) ? top[0]! : null;
});

function areInSeparateParts(headings: Element[]): boolean {
	let holder: Element | null = headings[0]!;
	while (holder && !headings.every((heading) => holder!.contains(heading)))
		holder = holder.parentElement;
	if (!holder) return false;
	const parts = headings.map((heading) => childOf(holder!, heading));
	return new Set(parts).size > 1 && parts.every((part) => part && !part.matches(HEADINGS));
}

/** The header or footer of the page itself. */
export function edgeOf(section: Element): "Header" | "Footer" | null {
	if (section.closest("main section,main article")) return null;
	return section.matches("header") ? "Header" : section.matches("footer") ? "Footer" : null;
}

export const sectionName = once((section: Element): string => {
	const edge = edgeOf(section);
	if (edge) return edge;
	const top = headline();
	if (top && section.contains(top)) return "Opening section";
	const own = ownHeading(section);
	if (own) return short(says(own), 30);
	const label = labelOf(section);
	if (label) return short(label, 30);
	if (section.matches("nav")) return "Menu";
	const [first, second, ...rest] = headingsIn(section);
	if (first && second)
		return `${short(says(first), 18)} and ${rest.length ? `${rest.length + 1} more` : short(says(second), 18)}`;
	if (/[a-z]{3}/i.test(section.id) && !/^(main|content|main-content)$/i.test(section.id))
		return capital(spaced(section.id));
	const text = says(section);
	if (hasWords(text)) return short(text, 26);
	return hasBigMedia(section) || hasBackdrop(section) || mediaOf(section) ? "Picture" : "Section";
});

/* Things that repeat */

export interface Item {
	el: Element;
	/** The item and its fellows, in order. */
	all: Element[];
	/** They come from one loop, or are written as if they did. */
	loop: boolean;
	/** The words it goes by. */
	title: Element;
}

const traitsOf = once((el: Element) => ({
	tag: el.tagName,
	mark: markOf(el),
	classes: [...el.classList].sort().join("."),
	parts: el.children.length > 1 ? [...el.children].map((child) => child.tagName).join() : "",
	hasHeading: !!el.querySelector(HEADINGS),
}));
const allTraits = once((el: Element) => JSON.stringify(traitsOf(el)));

function isAlike(el: Element, other: Element): boolean {
	const [a, b] = [traitsOf(el), traitsOf(other)];
	return (
		a.tag === b.tag &&
		isShown(other) &&
		((!!a.mark && a.mark === b.mark) ||
			(!!a.classes && a.classes === b.classes) ||
			(!!a.parts && a.parts === b.parts) ||
			(a.hasHeading && b.hasHeading) ||
			el.matches("li,tr,article,details,figure"))
	);
}

/** Neighbours with the same traits have the same row: a long list is walked once, not from each item. */
const firstLike = once((el: Element): Element => {
	const before = el.previousElementSibling;
	const isSame =
		before && allTraits(before) === allTraits(el) && isAlike(el, before) && isAlike(before, el);
	return isSame ? firstLike(before) : el;
});

const rowOf = once((el: Element): Element[] => {
	const row = [el];
	for (const side of ["previousElementSibling", "nextElementSibling"] as const)
		for (let next = el[side]; next; next = next[side]) {
			if (next.matches(SILENT) || !isShown(next)) continue;
			if (!isAlike(el, next)) break;
			row[side === "nextElementSibling" ? "push" : "unshift"](next);
		}
	return row;
});

const markedIn = once((section: Element, attribute: string, mark: string) =>
	[...section.querySelectorAll(`[${attribute}="${CSS.escape(mark)}"]`)].filter(isShown),
);

/** Its fellows: every other pass of the same loop in this section, or the neighbours written the same way. */
export const fellowsOf = once((el: Element, section: Element): Pick<Item, "all" | "loop"> => {
	const neighbours = rowOf(firstLike(el));
	const mark = markOf(el);
	if (!mark)
		return {
			all: neighbours,
			loop: neighbours.length > (el.matches("li,tr,details,article") ? 1 : 2),
		};
	const same = markedIn(section, el.hasAttribute("data-eb-at") ? "data-eb-at" : "data-eb", mark);
	const isLooped = neighbours.some((other) => other !== el && markOf(other) === mark);
	// A shared component carries the same mark wherever it is used, which is not a loop.
	const isShared = el.getAttribute("data-eb")?.includes("components/ui/");
	return isLooped || (same.length > 1 && !isShared)
		? { all: same, loop: true }
		: { all: neighbours, loop: false };
});

/** The separate pieces of text in an element, with the bold words that open one as a piece of their own. */
export const piecesIn = once((el: Element): Element[] => {
	const out: Element[] = [];
	for (const child of el.children) {
		if (child.matches(SILENT) || !isShown(child)) continue;
		if (!hasOwnText(child) && !(isInline(child) && wordsOf(child))) {
			out.push(...piecesIn(child));
			continue;
		}
		const lead = child.firstElementChild;
		if (lead?.matches("strong,b") && child.firstChild === lead && wordsOf(child) !== wordsOf(lead))
			out.push(lead);
		out.push(child);
	}
	return out;
});

const TITLE_FIELDS = ["title", "name", "label", "question"]
	.map((field) => `[data-eb-f="${field}"]`)
	.join();

/** What a card, row or column goes by. */
export const titleOf = once((item: Element): Element | null => {
	for (const selector of [HEADINGS, TITLE_FIELDS, "summary", "dt,th"])
		for (const el of item.querySelectorAll(selector))
			if (isShown(el) && hasWords(wordsOf(el))) return el;
	const pieces = piecesIn(item);
	const named = pieces.filter((piece) => !isFigure(says(piece))).slice(0, 5);
	// With only a label and its value, the label is the title. With more, it is whatever is set largest.
	if (pieces.length < 3) return named[0] ?? null;
	const sizeOf = (piece: Element) => pixels(styleOf(piece).fontSize);
	return named.reduce<Element | null>(
		(best, piece) => (!best || sizeOf(piece) > sizeOf(best) * 1.15 ? piece : best),
		null,
	);
});

/** The largest box around one pass of a loop: the card, not the padding inside it. */
function widestPass(el: Element, count: number, section: Element): Element {
	let widest = el;
	for (
		let up = el.parentElement;
		up && up !== section && section.contains(up);
		up = up.parentElement
	) {
		const { all, loop } = fellowsOf(up, section);
		if (loop && all.length === count) widest = up;
		else if (!isInline(up) && all.length !== 1) break;
	}
	return widest;
}

const haveTitles = once((all: Element[]) => all.every((el) => titleOf(el)));

/** Neighbours that only look alike may be the parts of a section. They are items when each has a title and it comes first. */
function areItems(el: Element, all: Element[], title: Element, section: Element): boolean {
	if (headingsIn(el).length > 1 && !ownHeading(el)) return false;
	if (title === ownHeading(section) || !haveTitles(all)) return false;
	return !piecesIn(el).some(
		(piece) =>
			wordsOf(piece).length > 40 &&
			piece !== title &&
			!piece.contains(title) &&
			comesBefore(piece, title),
	);
}

/** The one of many that an element belongs to. */
export const itemOf = once((el: Element, section: Element | null): Item | null => {
	if (!section) return null;
	for (
		let up: Element | null = el;
		up && up !== section && section.contains(up);
		up = up.parentElement
	) {
		if (isInline(up) || up.matches("ul,ol,nav,main,dl,table,tbody,thead") || up.closest("nav"))
			continue;
		if (up.matches(CONTROLS) && isUnit(up)) continue;
		const { all, loop } = fellowsOf(up, section);
		if (all.length < 2) continue;
		if (piecesIn(up).length + up.querySelectorAll(`${MEDIA},svg`).length < 2) continue;
		if (loop) up = widestPass(up, all.length, section);
		const title = titleOf(up);
		if (!title || (!loop && !areItems(up, all, title, section))) continue;
		return { el: up, all: loop ? fellowsOf(up, section).all : all, loop, title };
	}
	return null;
});
