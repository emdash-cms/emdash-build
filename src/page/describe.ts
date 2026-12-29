import { type Leaf, everyLeaf, leafAt, underPoint } from "./leaf.js";
import { once } from "./look-over.js";
import {
	type Box,
	CONTROLS,
	HEADINGS,
	SILENT,
	boxOf,
	hasBackdrop,
	isBoxed,
	isButton,
	isField,
	isIcon,
	isShown,
	isSolid,
	pixels,
	rectOf,
	styleOf,
} from "./look.js";
import {
	type Item,
	edgeOf,
	fellowsOf,
	headingBefore,
	headingFollows,
	headline,
	isLandmark,
	itemOf,
	labelOf,
	piecesIn,
	sectionName,
	sectionOf,
	titleOf,
} from "./parts.js";
import {
	capital,
	hasOwnText,
	hasWords,
	isCapitals,
	isDate,
	isDay,
	isFigure,
	isMoney,
	quoted,
	says,
	short,
	spaced,
	wordsOf,
} from "./words.js";

/** Something on the page and what its owner would call it. */
export interface Named {
	el: Element;
	name: string;
	kind: string;
	/** Itself and the things like it, in order. */
	twins: Element[];
	section: Element | null;
	/** Missing when the thing is the section. */
	inSection?: string;
	item: Element | null;
	inItem?: string;
	text?: string;
	field?: string;
}

const WORD_KINDS = new Set(["text", "link", "question", "label", "caption"]);

export const boxOfNamed = ({ el, kind }: Pick<Named, "el" | "kind">): Box =>
	boxOf(el, WORD_KINDS.has(kind));

const SYMBOLS: [RegExp, string][] = [
	[/[✱-✼❂-❋★☆*⁂]/u, "star"],
	[/[←-⇿➔-➾]/u, "arrow"],
	[/[•·●○◦∙]/u, "dot"],
	[/[♥♡❤]/u, "heart"],
	[/[☀☼🌞]/u, "sun"],
	[/[☾☽🌙]/u, "moon"],
	[/[✓✔✅]/u, "tick"],
	[/[|/—–_-]/u, "line"],
	[/\p{Extended_Pictographic}/u, "emoji"],
];

function symbolOf(el: Element): string | undefined {
	const text = (el.textContent ?? "").trim();
	if (!text || text.length > 4) return;
	return SYMBOLS.find(([shape]) => shape.test(text))?.[1] ?? "symbol";
}

/** A letter or two in a small shape of its own. */
const isInitials = (el: Element, text: string) =>
	/^\p{L}{1,3}[.]?$/u.test(text) &&
	isIcon(el) &&
	(isSolid(el) || pixels(styleOf(el).borderTopWidth) > 0);

function kindOf({ el, backdrop }: Leaf): string {
	if (backdrop) return "photo";
	if (isField(el) && !el.matches("[type=submit]")) return "form field";
	if (el.matches("summary")) return "question";
	if (el.matches("label,th,dt,legend")) return "label";
	if (el.matches("figcaption,caption")) return "caption";
	if (el.matches("a,button,input,[role=button],[role=tab]"))
		return isButton(el) ? "button" : "link";
	if (el.matches("video")) return "video";
	if (el.matches("iframe,object,embed")) return "embed";
	if (el.matches("img,canvas,svg"))
		return isIcon(el) ? "icon" : el.matches("svg") ? "drawing" : "photo";
	const text = wordsOf(el);
	if (isInitials(el, text)) return "icon";
	if (!hasWords(text)) return hasBackdrop(el) ? "photo" : (symbolOf(el) ?? "decoration");
	if (text.length > 40 || el.matches("li,li > *") || !isButton(el)) return "text";
	return /btn|button/i.test(el.getAttribute("class") ?? "") ? "button" : "badge";
}

/* The CMS field in plain words */

const FIELD_WORDS: Record<string, string> = {
	intro: "introduction",
	desc: "description",
	img: "photo",
	image: "photo",
	body: "text",
	content: "text",
	copy: "text",
};
const PLAIN_FIELDS = new Set(
	"hours introduction description photo times text price name title date day time address location place phone email role category type quote author caption answer question summary label note venue stage city year size duration subtitle tagline details story bio ingredients allergens medium client status".split(
		" ",
	),
);
const PROSE_FIELD =
	/(^|_)(text|copy|body|content|story|note|message|blurb|description|summary|about|bio|detail|details)$/;

/**
 * "weekend_price" on the Weekend ticket is its price. A name only a builder would use says
 * nothing to the owner, so short words stand for themselves instead.
 */
function fieldWords(field: string, title: string, text: string): string {
	const all = (FIELD_WORDS[field] ?? spaced(field)).split(" ");
	const known = title.toLowerCase().split(/\s+/);
	const left = all.filter((word) => !known.includes(word));
	const last = all.at(-1)!;
	if (text.length <= 24 && !PLAIN_FIELDS.has(FIELD_WORDS[last] ?? last)) return quoted(text);
	return left.length ? left.join(" ") : field === "hours" ? "times" : all.join(" ");
}

/* Names */

interface Context {
	el: Element;
	kind: string;
	text: string;
	field?: string;
	section: Element | null;
	/** "Header" and "Footer" need no heading to say where something is. */
	edge: "Header" | "Footer" | null;
	where: string;
	item: Item | null;
	title: string;
	isTitle: boolean;
	isListed: boolean;
}

/** The link home, which goes by what it is and not by the business's name. */
function homeLinkName(el: Element, text: string): string {
	if (!hasWords(text)) return "Logo";
	const sizes = piecesIn(el)
		.filter((piece) => says(piece).length > 3)
		.map((piece) => pixels(styleOf(piece).fontSize));
	const largest = Math.max(hasOwnText(el) ? pixels(styleOf(el).fontSize) : 0, ...sizes);
	return sizes.some((size) => size < largest * 0.75) ? "Site name and tagline" : "Site name";
}

function columnOf(el: Element): string {
	const cell = el.closest("td");
	const heading = cell?.closest("table")?.querySelectorAll("tr:first-child th")[cell.cellIndex];
	return heading ? says(heading).toLowerCase() : "";
}

function isFirstProse(el: Element, item: Element): boolean {
	const title = titleOf(item);
	const prose = piecesIn(item).find(
		(piece) =>
			says(piece).length > 24 &&
			!isFigure(says(piece)) &&
			piece !== title &&
			!piece.contains(title),
	);
	return prose === el;
}

/** Which part of a card or row it is: "price", "photo", "description". */
function partOfItem({ el, kind, text, field, item, title, isTitle }: Context): string {
	if (isTitle) {
		if (kind === "question") return "question";
		if (isDate(text)) return "date";
		if (isDay(text)) return "day";
		return field || item!.title.closest(`${HEADINGS},strong,b,a,td,dt,figcaption`)
			? "name"
			: "label";
	}
	const column = columnOf(el);
	if (column) return column;
	if (kind === "link" || kind === "button")
		return item!.el.querySelectorAll("a[href],button").length > 1
			? `${kind} “${short(text, 20)}”`
			: kind;
	if (kind !== "text") return kind;
	if (field) return fieldWords(field, title, text);
	if (isMoney(text)) return "price";
	if (el.closest("details")) return "answer";
	if (text.length <= 24) return quoted(text);
	if (el.closest("blockquote")) return "quote";
	return isFirstProse(el, item!.el) ? "description" : "text";
}

function formFieldName(el: Element): string {
	const { labels, placeholder, name } = el as HTMLInputElement;
	const label = labels?.[0] ? says(labels[0]) : "";
	return `Form field, ${short(label || placeholder || labelOf(el) || spaced(name || "unnamed"))}`;
}

const isListItem = (el: Element, { section, text, isListed }: Context): boolean => {
	if (el.matches("li")) return isListed;
	const parent = el.parentElement;
	return (
		!!parent?.matches("li") && fellowsOf(parent, section!).all.length > 1 && says(parent) === text
	);
};

/** No other long text comes before it under the same heading. */
function opensItsPart(el: Element, section: Element, near: Element | undefined): boolean {
	return !piecesIn(section).some(
		(piece) =>
			piece !== el &&
			says(piece).length > 60 &&
			!piece.contains(el) &&
			!el.contains(piece) &&
			!!(piece.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) &&
			headingBefore(piece, section) === near &&
			!itemOf(piece, section),
	);
}

/** Words that are not in a loop, a menu or a heading. */
function textName(context: Context): string {
	const { el, text, field, section, edge, item, title, isTitle } = context;
	const isProse = text.length > 60 || (!!field && PROSE_FIELD.test(field));
	if (edge) return `${edge}, ${short(text, 30)}`;
	if (section && isListItem(el, context)) return `List item, ${short(text)}`;
	if (!item && text.length <= 80 && pixels(styleOf(el).fontSize) >= 28 && !isFigure(text))
		return `Heading, ${short(text)}`;

	const plainField = field ? fieldWords(field, title, text) : "";
	if (isTitle) {
		const alone = field ? fieldWords(field, "", text) : "“";
		if (!alone.startsWith("“")) return `${capital(alone)}, ${short(text)}`;
		const label = isCapitals(text) ? "Small text" : text.length <= 24 ? "Label" : "Text";
		return `${label}, ${short(text)}`;
	}
	if (item) {
		if (field && !isProse) return `${title}, ${plainField}`;
		if (text.length <= 24 && !field) return `${title}, ${quoted(text)}`;
		return `${title}, ${isFirstProse(el, item.el) ? "description" : "text"}`;
	}

	const near = section ? headingBefore(el, section) : undefined;
	if (near && near === headline() && (text.length > 60 || field === "intro"))
		if (opensItsPart(el, section!, near)) return "Introduction";
	if (field && !isProse && !plainField.startsWith("“")) return capital(plainField);
	const opensSection = !near && !!section && headingFollows(el, section);
	if (text.length <= 60 && (opensSection || isCapitals(text)))
		return `${isCapitals(text) ? "Small text" : "Label"}, ${short(text)}`;
	if (el.closest("blockquote") && !el.closest("footer,cite")) return `Quote, ${short(text)}`;
	return `Text, ${short(text)}`;
}

/** What a picture shows, without the "A photo of" that descriptions like to open with. */
const depicted = (alt: string) =>
	short(
		capital(
			alt
				.replace(
					/^(?:an? )?(photo(graph)?|picture|image|illustration|drawing|sketch) (of|showing) (an? |the )?|^an? /i,
					"",
				)
				.replace(/\.$/, ""),
		),
	);

const altOf = (el: Element) => (el.getAttribute("alt") || labelOf(el)).trim();

function pictureName({ el, kind, text, section, where, item, title }: Context, backdrop: boolean) {
	const alt = altOf(el);
	if (alt && kind !== "icon") return `${capital(kind)}, ${depicted(alt)}`;
	if (kind === "icon" && hasWords(text)) return `${item ? title : where}, icon “${text}”`;
	if (item) return `${title}, ${kind}`;
	return section === el && !backdrop ? capital(kind) : `${where}, ${kind}`;
}

function nameOf(context: Context, backdrop: boolean): string {
	const { el, kind, text, edge, item, title } = context;
	const isLink = kind === "link" || kind === "button";
	const isHome =
		el.matches("a") && /^(\/|https?:\/\/[^/]+\/?)$/.test(el.getAttribute("href") ?? "");
	if (edge === "Header" && kind === "photo" && el.closest("a,header") && rectOf(el).height < 140)
		return "Logo";
	if (edge && isHome && kind === "link") return homeLinkName(el, text);
	if (isLink && el.closest("nav"))
		return `${edge === "Footer" ? "Footer" : "Menu"} link, ${short(text)}`;
	if (kind === "link" && edge === "Footer") return `Footer link, ${short(text)}`;
	if (item?.loop) return `${title}, ${partOfItem(context)}`;
	const heading = el.closest(HEADINGS);
	if (heading) return heading === headline() ? "Headline" : `Heading, ${short(says(heading))}`;
	if (kind === "form field") return formFieldName(el);
	if (kind === "text") return textName(context);
	if (WORD_KINDS.has(kind) || kind === "button" || kind === "badge") {
		const words = text || labelOf(el) || (el as HTMLInputElement).value || "no words";
		return `${capital(kind)}, ${short(words)}`;
	}
	return pictureName(context, backdrop);
}

const taggedIn = once((all: Element[], tag: string) => all.filter((el) => el.tagName === tag));

/** What is at the end of the same path in each item. */
const allAt = once((items: Element[], path: string, tag: string) =>
	items
		.map((item) =>
			path
				.split("/")
				.slice(1)
				.reduce<Element | undefined>((at, n) => at?.children[+n], item),
		)
		.filter((twin): twin is Element => twin?.tagName === tag && isShown(twin)),
);

/** The same place in each of the item's fellows. */
function twinsInItems(el: Element, item: Item): Element[] {
	let path = "";
	for (let step = el; step !== item.el; step = step.parentElement!)
		path = `/${[...step.parentElement!.children].indexOf(step)}${path}`;
	const twins = allAt(item.all, path, el.tagName);
	return twins.includes(el) ? twins : [el];
}

export function describe(leaf: Leaf): Named {
	const { el, backdrop } = leaf;
	const section = sectionOf(el);
	const item = itemOf(el, section);
	const kind = kindOf(leaf);
	const text = says(el);
	const isSection = section === el && !backdrop;
	const where = !section ? "" : isSection ? capital(kind) : sectionName(section);
	const title = item ? short(says(item.title), 30) : "";
	const field =
		el.getAttribute("data-eb-f") ??
		el.querySelector(":scope > [data-eb-f]:only-child")?.getAttribute("data-eb-f") ??
		undefined;
	const own = fellowsOf(el, section ?? document.body);
	const name = nameOf(
		{
			el,
			kind,
			text,
			field,
			section,
			edge: section && edgeOf(section),
			where,
			item,
			title,
			isTitle:
				!!item && says(item.title) === text && (item.title.contains(el) || el.contains(item.title)),
			isListed: own.all.length > 1,
		},
		backdrop,
	);
	const isLooped = own.loop && own.all.length > 1;
	return {
		el,
		name,
		kind,
		twins: isLooped ? taggedIn(own.all, el.tagName) : item ? twinsInItems(el, item) : [el],
		section,
		inSection: isSection ? undefined : where || undefined,
		item: item?.el ?? null,
		inItem: title || undefined,
		text: text || altOf(el) || undefined,
		field,
	};
}

/** The whole section, for the space between things. */
export function describeSection(section: Element): Named {
	const name = sectionName(section);
	return {
		el: section,
		name: /^(Header|Footer|Opening section)$/.test(name)
			? `Whole ${name.toLowerCase()}`
			: `${name}, whole section`,
		kind: "section",
		twins: [section],
		section,
		inSection: name,
		item: null,
	};
}

export function describeItem(item: Item, section: Element): Named {
	const title = short(says(item.title), 30);
	const box = rectOf(item.el);
	const isRow = box.width > rectOf(section).width * 0.4 && box.height < 130;
	return {
		el: item.el,
		name: `${title}, whole ${isBoxed(item.el) ? "card" : isRow ? "row" : "item"}`,
		kind: "item",
		twins: item.all,
		section,
		inSection: sectionName(section),
		item: item.el,
		inItem: title,
	};
}

const describePage = (): Named => ({
	el: document.body,
	name: "Whole page",
	kind: "page",
	twins: [document.body],
	section: null,
	item: null,
});

/** What the pointer is on: the smallest useful thing, or around it the card, the section or the page. */
export function thingAt(x: number, y: number): Named {
	const leaf = leafAt(x, y);
	if (leaf) return describe(leaf);
	const el = underPoint(x, y).find(
		(under) =>
			!under.matches("html,body,main") &&
			(sectionOf(under) !== under ||
				isLandmark(under) ||
				under.parentElement?.matches("main,body")),
	);
	const section = el ? sectionOf(el) : sectionBeside(y);
	if (!section) return describePage();
	const item = el && itemOf(el, section);
	const box = item && rectOf(item.el);
	return box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
		? describeItem(item, section)
		: describeSection(section);
}

/** Beside a section that keeps to a column: the section at this height. */
function sectionBeside(y: number): Element | null {
	const all = document.querySelectorAll(
		"main > *, main > * > *, body > header, body > footer, body > section, body > div > section",
	);
	const at = [...all].find((el) => {
		if (!isShown(el) || !isLandmark(el)) return false;
		const box = rectOf(el);
		return y >= box.top && y <= box.bottom;
	});
	return at ? sectionOf(at) : null;
}

/** What holds a thing, the biggest first. */
export function around({ el, section, item }: Named): Named[] {
	const out: Named[] = [];
	if (section && section !== el) out.push(describeSection(section));
	const holder = item && item !== el ? itemOf(item, section) : null;
	if (holder) out.push(describeItem(holder, section!));
	return out;
}

/** Everything that can be pointed at, the sections and items around the smallest things included. */
export function everyThing(): Named[] {
	const holders = new Map<Element, Named>();
	for (const el of document.querySelectorAll("main > *, body > :not(main)"))
		if (isShown(el) && !el.matches(`${SILENT},${CONTROLS}`)) holders.set(el, describeSection(el));
	const leaves = everyLeaf().map(describe);
	for (const leaf of leaves) for (const holder of around(leaf)) holders.set(holder.el, holder);
	return [...leaves, ...holders.values(), describePage()];
}
