import type { UIMessage } from "ai";
import {
	ANSWER_NOTE_TOOL,
	readSentNotes,
	type NoteAnswer,
	type NoteState,
	type PageNote,
	type PageThing,
	type SentNotes,
} from "../../shared/page-notes.js";

/** What only this browser knows about a project's notes. */
export interface KeptNotes {
	/** Notes to send. One that came back from the chat is here only once it has been edited. */
	unsent: PageNote[];
	/** What each message carried, by its ID, until the chat has the message. */
	sent: Record<string, SentNotes>;
	/** Notes that came back from the chat and were then deleted. */
	deleted: string[];
	/** Words typed and not used yet, by what they are about. */
	typed: Record<string, string>;
}

export interface Note extends PageNote {
	state: NoteState;
	result?: NoteAnswer["result"];
	/** Everything said after the note's own words. */
	talk: { who: "owner" | "agent"; text: string }[];
	/** Its pin has left the page. */
	gone: boolean;
	/** The message whose list shows it: the last one it was sent in. */
	listedIn?: string;
}

const STOPPED = "Stopped before this was done. Say it again to try.";

export const isFinished = (note: Note) => note.state === "done" || note.state === "failed";
export const isUnsent = (note: Note) => note.state === "unsent" && !note.gone;

/** The answer a tool call gave, or undefined when it is another call or was refused. */
function readAnswer(part: UIMessage["parts"][number]): NoteAnswer | undefined {
	const { type, toolName, state, input, output } = part as {
		type: string;
		toolName?: string;
		state?: string;
		input?: Partial<NoteAnswer>;
		output?: { success?: unknown };
	};
	const name = type === "dynamic-tool" ? toolName : type.replace(/^tool-/, "");
	if (name !== ANSWER_NOTE_TOOL || state !== "output-available" || output?.success === false)
		return;
	const { note, result, say } = input ?? {};
	if (
		typeof note !== "number" ||
		typeof say !== "string" ||
		(result !== "done" && result !== "answered" && result !== "not_done")
	)
		return;
	return { note, result, say };
}

/** Every note of a project and how it is going, from the chat and what this browser keeps. */
export function workOutNotes({
	messages,
	running,
	pending,
	kept,
}: {
	messages: readonly UIMessage[];
	/** A turn is active: the last saved user message is the one being worked on. */
	running: boolean;
	/** Messages that were sent and are not saved in the chat yet. */
	pending: ReadonlySet<string>;
	kept: KeptNotes;
}): Note[] {
	const notes = new Map<string, Note>();
	const add = (
		listedIn: string,
		{ items, cleared }: SentNotes,
		turn: "waiting" | "running" | "ended",
		answers = new Map<number, NoteAnswer>(),
	) => {
		for (const id of cleared) {
			const note = notes.get(id);
			if (note) note.gone = true;
		}
		let working = turn === "running";
		for (const { reply, ...item } of items) {
			const before = reply ? notes.get(item.id) : undefined;
			const note: Note = before
				? { ...before, gone: false, talk: [...before.talk, { who: "owner", text: item.words }] }
				: { ...item, state: "unsent", talk: [], gone: false, listedIn };
			const answer = answers.get(item.n);
			note.result = answer?.result;
			if (answer) {
				note.state = answer.result === "not_done" ? "failed" : "done";
				note.talk.push({ who: "agent", text: answer.say });
			} else if (turn !== "ended") {
				note.state = working ? "working" : "next";
				working = false;
			} else if (reply) {
				note.state = "failed";
				note.talk.push({ who: "agent", text: STOPPED });
			}
			notes.set(item.id, note);
		}
	};

	const latest = messages.filter(({ id, role }) => role === "user" && !pending.has(id)).at(-1);
	const listed = new Set<string>();
	for (const [index, message] of messages.entries()) {
		const sent = message.role === "user" ? readSentNotes(message.metadata) : undefined;
		if (!sent) continue;
		listed.add(message.id);
		if (pending.has(message.id)) {
			add(message.id, sent, "waiting");
			continue;
		}
		const answers = new Map<number, NoteAnswer>();
		for (const reply of messages.slice(index + 1)) {
			if (reply.role === "user") break;
			for (const part of reply.parts) {
				const answer = readAnswer(part);
				if (answer) answers.set(answer.note, answer);
			}
		}
		add(message.id, sent, running && message === latest ? "running" : "ended", answers);
	}
	for (const [id, sent] of Object.entries(kept.sent)) {
		if (listed.has(id)) continue;
		if (pending.has(id)) add(id, sent, "waiting");
		else add(id, { ...sent, cleared: [] }, "ended");
	}
	for (const note of kept.unsent) {
		const before = notes.get(note.id);
		if (before && before.state !== "unsent") continue;
		notes.set(note.id, {
			...note,
			state: "unsent",
			talk: [],
			gone: false,
			listedIn: before?.listedIn,
		});
	}

	const all = [...notes.values()];
	for (const note of all) {
		if (note.state !== "unsent") continue;
		if (kept.deleted.includes(note.id)) note.gone = true;
		// An edit that was put away is there the next time, and goes with the note.
		note.words = kept.typed[editKey(note.id)]?.trim() || note.words;
	}
	// Each message counts from one, so the numbers stay small and none changes while others are done.
	for (const [index, note] of all.filter(isUnsent).entries()) note.n = index + 1;
	return all;
}

export function readKeptNotes(key: string): KeptNotes {
	const kept: KeptNotes = { unsent: [], sent: {}, deleted: [], typed: {} };
	try {
		const stored = JSON.parse(localStorage.getItem(key) ?? "{}") as Partial<KeptNotes>;
		for (const item of stored.unsent ?? [])
			kept.unsent.push(...(readSentNotes({ notes: { items: [item] } })?.items ?? []));
		for (const [id, notes] of Object.entries(stored.sent ?? {})) {
			const sent = readSentNotes({ notes });
			if (sent) kept.sent[id] = sent;
		}
		kept.deleted.push(...(stored.deleted ?? []).map(String));
		for (const [about, words] of Object.entries(stored.typed ?? {}))
			kept.typed[about] = String(words);
	} catch {}
	return kept;
}

export function writeKeptNotes(key: string, kept: KeptNotes) {
	try {
		localStorage.setItem(key, JSON.stringify(kept));
	} catch {}
}

export function thingKey(path: string, { mark, item, section, name, of }: PageThing): string {
	return JSON.stringify([path, mark, item, section, name, of]);
}

/** What words typed about a thing are kept under. Without its mark, which moves when code above it changes. */
export const newKey = (path: string, { item, section, name, of }: PageThing) =>
	JSON.stringify([path, item, section, name, of?.[0]]);
/** What a change to a note that is not sent is kept under. */
export const editKey = (id: string) => `note:${id}`;

/** The last word of a thing's name, when what holds it is named beside it: "Price" for "Cardamom bun, price". */
export function shortName({ name, item, section }: PageThing): string {
	const holder = [item, section].find((title) => title && name.startsWith(`${title}, `));
	const part = holder ? name.slice(holder.length + 2) : name.split(", ")[0]!;
	if (holder && part.startsWith("whole ")) return holder;
	return part.charAt(0).toUpperCase() + part.slice(1);
}
