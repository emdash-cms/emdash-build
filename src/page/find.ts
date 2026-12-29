import type { PageThing } from "../shared/page-notes.js";
import { type Named, everyThing } from "./describe.js";
import { lookOver } from "./look-over.js";
import { toThing } from "./thing.js";
import { short } from "./words.js";

export interface Candidate {
	named: Named;
	thing: PageThing;
}

/** Everything on the page now. Read it once to look for several things. */
export const candidates = (): Candidate[] =>
	lookOver(() => everyThing().map((named) => ({ named, thing: toThing(named) })));

/** How far down the page a thing may be from where it was and still be in the same place: less than a line. */
const NEAR = 8;

const tagOf = ({ html }: PageThing) => /^<[\w-]+/.exec(html)?.[0];
const classOf = ({ html }: PageThing) => / class="([^"]*)/.exec(html)?.[1];
/** "whole row" of "Saturday, whole row". */
const partOf = ({ name, item = "" }: PageThing) => name.slice(item.length);
const isWhole = ({ kind }: PageThing) => /^(item|section|page)$/.test(kind);

/**
 * The thing as it is on the page now, or null when it is gone. The page may have new words, moved
 * lines, a longer or shorter list, or no marks. Landing on the wrong thing is worse than on none.
 */
export function findThing(thing: PageThing, all = candidates()): Named | null {
	const same = (other: PageThing, ...keys: (keyof PageThing)[]) =>
		keys.every((key) => other[key] === thing[key]);
	// A title or a section that no longer shows was renamed or removed.
	const titleShows =
		!!thing.item &&
		all.some(
			({ thing: other }) =>
				same(other, "item") ||
				// The last one left of a list is no longer an item.
				(same(other, "section") && !other.item && short(other.text ?? "", 30) === thing.item),
		);
	const sectionShows = all.some(({ thing: other }) => same(other, "section"));

	const sameMark = (other: PageThing) => !!thing.mark && same(other, "mark");
	const sameSection = (other: PageThing) => !sectionShows || same(other, "section");
	const sameItem = (other: PageThing) => same(other, "item") || (titleShows && !other.item);
	const sameWords = (other: PageThing) =>
		sameItem(other) &&
		(thing.text
			? same(other, "text")
			: same(other, "kind") && (isWhole(thing) || same(other, "html")));
	// The same one of as many, so nothing is where a dropped item was. A mark says where something is
	// written, which after a removal may be the next thing: alone it is never enough.
	const samePlace = (other: PageThing) =>
		!titleShows &&
		(thing.of
			? other.of?.join() === thing.of.join()
			: !other.of && (sameMark(other) || Math.abs(other.at[1] - thing.at[1]) < NEAR));

	const sameClass = (other: PageThing) => classOf(other) === classOf(thing);
	const rules: ((other: PageThing) => boolean)[] = [
		(other) => sameWords(other) && sameSection(other) && (sameMark(other) || sameClass(other)),
		(other) => titleShows && same(other, "item") && sameMark(other),
		(other) => titleShows && same(other, "item", "name"),
		// What is in its place, or says the same but is written another way: whichever is closer.
		(other) =>
			sameSection(other) &&
			(sameWords(other) ||
				(samePlace(other) &&
					same(other, "kind") &&
					sameClass(other) &&
					(thing.kind !== "item" || partOf(other) === partOf(thing)))),
	];
	const alike = all.filter(
		({ thing: other }) =>
			tagOf(other) === tagOf(thing) &&
			(isWhole(other) || isWhole(thing) ? same(other, "kind") : true),
	);
	// Of several items with one title, the one in the same place in the list.
	const homes = alike.filter(
		({ named, thing: other }) =>
			named.item && same(other, "item", "section") && other.of?.join() === thing.of?.join(),
	);
	const isHome = ({ named }: Candidate) =>
		!homes.length || homes.some((home) => home.named.item === named.item);
	for (const rule of rules) {
		const found = alike.filter((other) => isHome(other) && rule(other.thing));
		if (found.length) return nearest(found, thing);
	}
	return null;
}

function nearest(found: Candidate[], { at }: PageThing): Named {
	// New words end somewhere else on their line, so how far across counts for little.
	const away = ({ thing: other }: Candidate) =>
		Math.abs(other.at[1] - at[1]) + Math.abs(other.at[0] - at[0]) * 100;
	return found.reduce((best, other) => (away(other) < away(best) ? other : best)).named;
}
