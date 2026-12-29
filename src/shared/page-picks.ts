/**
 * Picking things on the page: with the pointer on, the owner presses something in the preview and
 * comments on it there. Each one waits in the message box, and their next message carries them all.
 */
import { PREVIEW_BRIDGE_SOURCE, PREVIEW_COMMAND_SOURCE } from "./preview-navigation.js";

/** Something on the page, in its owner's words, with enough to find it again once the page has changed. */
export interface PageThing {
	/** "Cardamom bun, price" */
	name: string;
	/** "text", "photo", "button", "item", "section"... */
	kind: string;
	/** The third of four like it. */
	of?: [number, number];
	/** Its words, or a picture's description. */
	text?: string;
	/** The CMS field it shows. */
	field?: string;
	/** Where it is written: "src/pages/index.astro:17:3". Missing on sites whose preview does not mark its elements. */
	mark?: string;
	/** Its opening tag as the browser has it, without the marks. */
	html: string;
	/** What the row or card it is part of goes by. */
	item?: string;
	/** The part of the page it is in. */
	section?: string;
	/** Its top right corner: a share of the page's width, and pixels from the top of the page. */
	at: [number, number];
}

/** Something picked for a message, with what the owner said about it. */
export interface PagePick extends PageThing {
	/** The page it is on. */
	path: string;
	comment?: string;
}

/** What a chat message is about, when things on the page were picked for it. */
export interface PagePicks {
	/** How wide the preview was. */
	width: number;
	things: PagePick[];
}

/** A box in the page's window. */
export interface ThingRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

/** Everything the page shows. It is sent whole, so a page that reloads catches up from one message. */
export interface PicksView {
	on: boolean;
	picked: PageThing[];
	/** What the owner is commenting on. The page says where it is, and again when it moves. */
	open?: PageThing;
	/** Goes up each time the owner comes back to it from the chat, to bring it into view. */
	reveal?: number;
}

export type PicksEvent =
	/** Pressed, or chosen with Enter. */
	| { type: "pick"; thing: PageThing; rect: ThingRect }
	/** Where the open thing is now. */
	| { type: "place"; rect: ThingRect }
	| { type: "escape" };

export function picksCommand(view: PicksView) {
	return { source: PREVIEW_COMMAND_SOURCE, type: "picks", view } as const;
}

export function picksEvent(event: PicksEvent) {
	return { source: PREVIEW_BRIDGE_SOURCE, type: "picks", event } as const;
}

export const MAX_PICKS = 20;
export const MAX_COMMENT_LENGTH = 2000;
const MARK = /^src\/[\w@./[\] -]{1,200}\.astro:\d{1,6}:\d{1,6}$/;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
const line = (value: unknown, max: number): string | undefined =>
	typeof value === "string"
		? value.replace(/\s+/g, " ").trim().slice(0, max) || undefined
		: undefined;
const finite = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

function readThing(value: unknown): PageThing | undefined {
	const raw = fields(value);
	const name = line(raw?.name, 120);
	if (!raw || !name || !Array.isArray(raw.at) || !finite(raw.at[0]) || !finite(raw.at[1])) return;
	const of =
		Array.isArray(raw.of) && raw.of.every((n) => Number.isInteger(n) && n > 0) ? raw.of : [];
	const mark = typeof raw.mark === "string" && MARK.test(raw.mark) ? raw.mark : undefined;
	const field =
		typeof raw.field === "string" && /^\w{1,64}$/.test(raw.field) ? raw.field : undefined;
	const text = line(raw.text, 600);
	const item = line(raw.item, 120);
	const section = line(raw.section, 120);
	return {
		name,
		kind: line(raw.kind, 24) ?? "text",
		html: line(raw.html, 300) ?? "",
		at: [raw.at[0], raw.at[1]],
		...(of.length === 2 ? { of: [of[0], of[1]] } : {}),
		...(text ? { text } : {}),
		...(field ? { field } : {}),
		...(mark ? { mark } : {}),
		...(item ? { item } : {}),
		...(section ? { section } : {}),
	};
}

function readPick(value: unknown): PagePick | undefined {
	const raw = fields(value);
	const thing = readThing(raw);
	if (!thing || typeof raw?.path !== "string" || !raw.path.startsWith("/")) return;
	const comment =
		typeof raw.comment === "string" ? raw.comment.trim().slice(0, MAX_COMMENT_LENGTH) : "";
	return { ...thing, path: raw.path.slice(0, 2048), ...(comment ? { comment } : {}) };
}

/** What a message is about, or undefined when it says nothing that can be read. */
export function readPicks(metadata: unknown): PagePicks | undefined {
	const raw = fields(fields(metadata)?.picks);
	if (
		!raw ||
		!finite(raw.width) ||
		!Array.isArray(raw.things) ||
		!raw.things.length ||
		raw.things.length > MAX_PICKS
	)
		return;
	const things = raw.things.flatMap((thing) => readPick(thing) ?? []);
	if (things.length !== raw.things.length) return;
	return { width: Math.round(raw.width), things };
}

const commentLines = (picks?: PagePicks) =>
	(picks?.things ?? [])
		.flatMap(({ name, comment }) => (comment ? [`${name}: ${comment}`] : []))
		.join("\n");

/** The text of a message: the comments, then what was written in the message box. */
export function withComments(words: string, picks?: PagePicks): string {
	return [commentLines(picks), words].filter(Boolean).join("\n\n");
}

/** What was written in the message box, without the comments. */
export function withoutComments(text: string, picks?: PagePicks): string {
	const comments = commentLines(picks);
	return comments && text.startsWith(comments) ? text.slice(comments.length).trim() : text;
}

function readRect(value: unknown): ThingRect | undefined {
	const { left, top, width, height } = fields(value) ?? {};
	return finite(left) && finite(top) && finite(width) && finite(height)
		? { left, top, width, height }
		: undefined;
}

/** A picks message from the page, which is the site's own and may say anything. */
export function readPicksEvent(data: unknown): PicksEvent | null {
	const message = fields(data);
	if (message?.source !== PREVIEW_BRIDGE_SOURCE || message.type !== "picks") return null;
	const raw = fields(message.event);
	if (raw?.type === "escape") return { type: "escape" };
	const rect = readRect(raw?.rect);
	if (!rect) return null;
	if (raw?.type === "place") return { type: "place", rect };
	const thing = raw?.type === "pick" ? readThing(raw.thing) : undefined;
	return thing ? { type: "pick", thing, rect } : null;
}
