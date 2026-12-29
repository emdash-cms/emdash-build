import { once } from "./look-over.js";
import { isInline, SILENT } from "./look.js";

/** An element's words as they read on the page, with a space where one block ends and the next begins. */
export const wordsOf = once((el: Element): string => {
	let out = "";
	const read = (node: Node) => {
		if (node instanceof Text) out += node.data;
		if (!(node instanceof Element) || node.matches(SILENT)) return;
		const gap = node.tagName === "BR" || !isInline(node) ? " " : "";
		out += gap;
		node.childNodes.forEach(read);
		out += gap;
	};
	read(el);
	return out.replace(/\s+/g, " ").trim();
});

/** Its words without the arrows, dots and dashes that decorate them. */
export const says = (el: Element) =>
	wordsOf(el)
		.replace(/^[^\p{L}\p{N}£$€¥#@“"'‘(+©]+/u, "")
		.replace(/[^\p{L}\p{N}?!%”"'’)+£$€]+$/u, "")
		.trim();

export const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);
export const hasOwnText = (el: Element) =>
	[...el.childNodes].some((node) => node instanceof Text && /\S/.test(node.data));

const DANGLING =
	/[\s,.;:–—-]+$|\s(a|an|and|at|by|for|from|in|is|it|of|on|or|our|that|the|to|who|with|you|your)$/i;

/** Cut at a word, and not after one that leaves the reader hanging. */
export function short(text: string, max = 34): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	let kept = space > max * 0.5 ? cut.slice(0, space) : cut.slice(0, max - 1);
	while (kept.length > 8 && DANGLING.test(kept)) kept = kept.replace(DANGLING, "");
	return `${kept}…`;
}

export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "opening_hours" and "openingHours" as "opening hours". */
export const spaced = (slug: string) =>
	slug
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.toLowerCase()
		.trim();

export const quoted = (text: string) => (/^\d+$/.test(text) ? `number ${text}` : `“${text}”`);

export const isMoney = (text: string) =>
	/^(from\s+)?[£$€¥]\s?\d[\d.,]*(\s?\/?\s?\p{L}+)?$/iu.test(text) ||
	/^\d[\d.,]*\s?(kr|€|zł|chf|sek|usd|gbp|eur)$/i.test(text);

/** A price, a number or a time, rather than something with a name. */
export const isFigure = (text: string) =>
	isMoney(text) || !/\p{L}{2}/u.test(text) || (/^\d/.test(text) && !/\p{L}{3}/u.test(text));

export const isDay = (text: string) =>
	text.length <= 30 && /\b(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?s?\b/i.test(text);

export const isDate = (text: string) =>
	text.length <= 30 &&
	/\d/.test(text) &&
	/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.test(text);

/** Most scripts have no capitals, so "nothing in it is lower case" is not enough. */
export const isCapitals = (text: string) =>
	/\p{Lu}{3}/u.test(text) && !/[\p{Ll}\p{Lo}]/u.test(text);
