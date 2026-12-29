/**
 * Notes on the page: the owner points at something in the preview and says what
 * they would like instead. The page names what was pointed at, the builder keeps
 * the notes and their pins, and the agent answers each one.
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

export interface PageNote {
	id: string;
	/** The number on its pin. */
	n: number;
	words: string;
	/** The page it was left on, and how wide the preview was. */
	path: string;
	width: number;
	/** What it is about: more than one thing when several were picked together. */
	things: PageThing[];
	/** The words steer the answer to a note that was sent before under the same id. */
	reply?: true;
}

/** What a chat message carries besides its text when it was sent from the page. */
export interface SentNotes {
	items: PageNote[];
	/** Finished notes whose pins leave now that these are sent. */
	cleared: string[];
}

/** The agent's one way to answer a note. Its calls in a reply are where every pin gets its state. */
export const ANSWER_NOTE_TOOL = "answer_note";

export interface NoteAnswer {
	/** The number on the pin. */
	note: number;
	result: "done" | "answered" | "not_done";
	/** One sentence for the owner. */
	say: string;
}

export type NoteState = "unsent" | "next" | "working" | "done" | "failed";

export interface NotePin {
	id: string;
	n: number;
	state: NoteState;
	things: PageThing[];
}

/** Everything the page shows for notes. It is sent whole, so a page that reloads catches up from one message. */
export interface NotesView {
	/** "still": a press is reported but nothing lights up, while the open box has words in it. */
	mode: "off" | "point" | "still";
	pins: NotePin[];
	/** What the open box is about. */
	picked: PageThing[];
	/** The pin whose card is open. */
	open?: string;
}

export interface NotesCommand {
	view: NotesView;
	/** Bring this pin into view. */
	show?: string;
	/** Pins whose thing has just changed. */
	glow?: string[];
}

/** Where something is inside the preview, in the page's own pixels. */
export interface ThingRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export type NotesEvent =
	/** Pressed, or chosen with Enter. `within` is what holds it, the biggest first. */
	| { type: "pick"; thing: PageThing; within: PageThing[]; more: boolean }
	| { type: "pin"; id: string }
	| { type: "peek"; id: string; rect: ThingRect }
	| { type: "peek"; id: null }
	/** Where the thing of the open box or card is now; null when the page does not have it. */
	| { type: "place"; rect: ThingRect | null }
	| { type: "escape" };

export function notesCommand(command: NotesCommand) {
	return { source: PREVIEW_COMMAND_SOURCE, type: "notes", ...command } as const;
}

export function notesEvent(event: NotesEvent) {
	return { source: PREVIEW_BRIDGE_SOURCE, type: "notes", event } as const;
}

const MAX_NOTES = 24;
export const MAX_THINGS = 12;
const MAX_SENT_LENGTH = 120_000;
export const MAX_NOTE_LENGTH = 2000;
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

function readThings(value: unknown): PageThing[] {
	if (!Array.isArray(value)) return [];
	return value.slice(0, MAX_THINGS).flatMap((thing) => readThing(thing) ?? []);
}

function readNote(value: unknown): PageNote | undefined {
	const raw = fields(value);
	const things = readThings(raw?.things);
	if (
		!raw ||
		typeof raw.id !== "string" ||
		!/^[\w-]{1,64}$/.test(raw.id) ||
		!Number.isInteger(raw.n) ||
		typeof raw.words !== "string" ||
		!raw.words.trim() ||
		typeof raw.path !== "string" ||
		!raw.path.startsWith("/") ||
		!finite(raw.width) ||
		!things.length
	)
		return;
	return {
		id: raw.id,
		n: raw.n as number,
		words: raw.words.trim().slice(0, MAX_NOTE_LENGTH),
		path: raw.path.slice(0, 2048),
		width: Math.round(raw.width),
		things,
		...(raw.reply === true ? { reply: true } : {}),
	};
}

/** As many of the notes, in order, as one message can carry. */
export function fitInMessage(notes: readonly PageNote[]): PageNote[] {
	const first = notes.slice(0, MAX_NOTES);
	// The rest is for the pins that leave.
	let room = MAX_SENT_LENGTH * 0.9;
	const end = first.findIndex((note) => (room -= JSON.stringify(note).length) < 0);
	return end < 0 ? first : first.slice(0, end);
}

/** The notes a message carries, or undefined when it carries none that can be read. */
export function readSentNotes(metadata: unknown): SentNotes | undefined {
	const raw = fields(fields(metadata)?.notes);
	if (!raw || !Array.isArray(raw.items) || !raw.items.length || raw.items.length > MAX_NOTES)
		return;
	if (JSON.stringify(raw).length > MAX_SENT_LENGTH) return;
	const items = raw.items.flatMap((item) => readNote(item) ?? []);
	if (items.length !== raw.items.length) return;
	const cleared = Array.isArray(raw.cleared)
		? raw.cleared.filter((id): id is string => typeof id === "string" && id.length <= 64)
		: [];
	return { items, cleared };
}

function readRect(value: unknown): ThingRect | null {
	const raw = fields(value);
	if (!raw || ![raw.left, raw.top, raw.width, raw.height].every(finite)) return null;
	return raw as unknown as ThingRect;
}

/** A notes message from the page, which is the site's own and may say anything. */
export function readNotesEvent(data: unknown): NotesEvent | null {
	const message = fields(data);
	if (message?.source !== PREVIEW_BRIDGE_SOURCE || message.type !== "notes") return null;
	const raw = fields(message.event);
	switch (raw?.type) {
		case "pick": {
			const thing = readThing(raw.thing);
			return thing
				? { type: "pick", thing, within: readThings(raw.within), more: raw.more === true }
				: null;
		}
		case "pin":
			return typeof raw.id === "string" ? { type: "pin", id: raw.id } : null;
		case "peek": {
			const rect = readRect(raw.rect);
			return typeof raw.id === "string" && rect
				? { type: "peek", id: raw.id, rect }
				: { type: "peek", id: null };
		}
		case "place":
			return { type: "place", rect: readRect(raw.rect) };
		case "escape":
			return { type: "escape" };
		default:
			return null;
	}
}

/** What a note is about, in a few words. */
export function noteAbout(note: Pick<PageNote, "things">): string {
	return note.things.length === 1 ? note.things[0]!.name : `${note.things.length} things`;
}

/** The notes as the text of their chat message, for everything that reads only text. */
export function notesText(items: readonly PageNote[]): string {
	return items
		.map(
			(note) =>
				`${note.reply ? `Note ${note.n}, ` : `${note.n}. `}${noteAbout(note)}: ${note.words}`,
		)
		.join("\n");
}
