import { useEffect, useMemo, useRef, useState } from "react";
import type { BuilderUserMessage } from "../../shared/builder-chat.js";
import { ChatRejection } from "../../shared/client-recovery.js";
import {
	MAX_THINGS,
	fitInMessage,
	notesText,
	type NotesEvent,
	type PageNote,
	type PageThing,
	type SentNotes,
} from "../../shared/page-notes.js";
import type { BuilderChat } from "../use-builder-chat.js";
import {
	editKey,
	isFinished,
	isUnsent,
	newKey,
	readKeptNotes,
	thingKey,
	workOutNotes,
	writeKeptNotes,
	type KeptNotes,
	type Note,
} from "./notes.js";

/** The box to write a note, or to change one that is not sent. */
export interface NoteBox {
	path: string;
	width: number;
	things: PageThing[];
	/** What holds the thing, the biggest first. */
	within: PageThing[];
	/** The note being changed. */
	editing?: Note;
}

export type PageNotes = ReturnType<typeof usePageNotes>;

const boxKey = (box: NoteBox) =>
	box.editing ? editKey(box.editing.id) : newKey(box.path, box.things[0]!);
/** A note as it is sent and stored. */
const bare = ({ id, n, words, path, width, things }: PageNote): PageNote => ({
	id,
	n,
	words,
	path,
	width,
	things,
});
const replyKey = (id: string) => `reply:${id}`;

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
	const { [key]: _gone, ...rest } = record;
	return rest;
}

/** The notes of the open project: which there are, what is open and typed, and sending them. */
export function usePageNotes({
	projectId,
	chat,
	turnActive,
}: {
	projectId: string;
	chat: Pick<BuilderChat, "messages" | "pendingMessageIds" | "synced" | "sendMessage">;
	/** A turn is running, even before its stream reaches this tab. */
	turnActive: boolean;
}) {
	const storageKey = `emdash-build:page-notes:${projectId}`;
	const [kept, setKept] = useState(() => readKeptNotes(storageKey));
	const [on, setOn] = useState(false);
	const [box, setBox] = useState<NoteBox>();
	const [openId, setOpenId] = useState<string>();
	const [nudges, setNudges] = useState(0);
	/** Why notes, or the reply to one note, could not be sent. */
	const [error, setError] = useState<{ text: string; replyTo?: string }>();
	/** A pin to bring into view, asked for from the chat. A new object each time. */
	const [asked, setAsked] = useState<{ note: Note }>();
	const [announced, setAnnounced] = useState({ count: 0, text: "" });
	/** Pins that have just turned to done. A new object each time. */
	const [changed, setChanged] = useState<{ ids: string[] }>();
	/** The last message that may or may not have reached the server. */
	const unsure = useRef<{ message: BuilderUserMessage; sent: SentNotes } | undefined>(undefined);

	// Until the server has said what is waiting, a message the chat does not have may be.
	const [synced, setSynced] = useState(false);
	if (!synced && chat.synced) setSynced(true);

	const { messages, pendingMessageIds } = chat;
	const inChat = (messageId: string) => messages.some(({ id }) => id === messageId);
	const pending = new Set(pendingMessageIds);
	if (!synced) for (const id of Object.keys(kept.sent)) if (!inChat(id)) pending.add(id);
	const workOut = (keeping: KeptNotes) =>
		workOutNotes({ messages, running: turnActive, pending, kept: keeping });
	const all = useMemo(() => workOut(kept), [messages, pendingMessageIds, turnActive, synced, kept]);
	const unsent = all.filter(isUnsent);
	const open = all.find(({ id }) => id === openId);
	const busy = turnActive || pendingMessageIds.length > 0;
	const typed = (key: string) => kept.typed[key] ?? "";
	const text = box ? (kept.typed[boxKey(box)] ?? box.editing?.words ?? "") : "";

	useEffect(() => writeKeptNotes(storageKey, kept), [storageKey, kept]);

	// The chat keeps a message once it is saved there.
	useEffect(() => {
		const last = unsure.current?.message.id;
		if (last && (inChat(last) || pendingMessageIds.includes(last))) unsure.current = undefined;
		const saved = messages.filter(({ id }) => id in kept.sent && !pendingMessageIds.includes(id));
		if (saved.length)
			setKept((now) => ({
				...now,
				sent: saved.reduce((sent, { id }) => without(sent, id), now.sent),
			}));
	}, [messages, pendingMessageIds, kept.sent]);

	const before = useRef<Note[]>([]);
	useEffect(() => {
		if (!synced) return;
		const answered = all.filter(
			(note) =>
				isFinished(note) &&
				before.current.some(({ id, state }) => id === note.id && /next|working/.test(state)),
		);
		before.current = all;
		if (!answered.length) return;
		setAnnounced(({ count }) => ({
			count: count + 1,
			text: answered.map(({ n, talk }) => `Note ${n}. ${talk.at(-1)?.text}`).join(" "),
		}));
		const ids = answered.filter(({ result }) => result === "done").map(({ id }) => id);
		if (ids.length) setChanged({ ids });
	}, [all, synced]);

	const setTyped = (key: string, words: string) =>
		setKept((now) => ({ ...now, typed: { ...now.typed, [key]: words } }));
	const forget = (key: string) => setKept((now) => ({ ...now, typed: without(now.typed, key) }));

	/** Close what is open. What was typed is there the next time. */
	const putAway = () => {
		setBox(undefined);
		setOpenId(undefined);
	};
	const cancel = () => {
		if (box?.editing) forget(boxKey(box));
		putAway();
	};

	/** The open box is about something else now; the words stay in it. */
	const reshape = (things: PageThing[], within: PageThing[]) => {
		if (!box) return;
		const next = { ...box, things, within };
		if (boxKey(next) !== boxKey(box)) {
			setTyped(boxKey(next), text);
			forget(boxKey(box));
		}
		setBox(next);
	};

	const openNote = (note: Note, width: number) => {
		if (isUnsent(note)) {
			setBox({ path: note.path, width, things: note.things, within: [], editing: note });
			setOpenId(undefined);
		} else {
			setBox(undefined);
			setOpenId(note.id);
		}
	};

	const pick = (
		{ thing, within, more }: Extract<NotesEvent, { type: "pick" }>,
		path: string,
		width: number,
	) => {
		if (box && more) {
			const key = thingKey(path, thing);
			const others = box.things.filter((other) => thingKey(path, other) !== key);
			if (others.length === MAX_THINGS) setNudges((count) => count + 1);
			else if (others.length)
				reshape(others.length < box.things.length ? others : [...others, thing], []);
		} else if (box && text.trim()) {
			setNudges((count) => count + 1);
		} else {
			setBox({ path, width, things: [thing], within });
			setOpenId(undefined);
		}
	};

	/** The notes kept in this browser with what is in the box added to them. */
	const withBox = (): KeptNotes => {
		const words = text.trim();
		if (!box || !words) return kept;
		const { path, width, things } = box;
		// The note in the box may have arrived after all: then what was typed since is another one.
		const editing = unsent.find(({ id }) => id === box.editing?.id);
		if (box.editing && !editing && words === box.editing.words) return kept;
		const note: PageNote = editing
			? { ...bare(editing), words, things }
			: { id: crypto.randomUUID(), n: 0, words, path, width, things };
		const isNew = kept.unsent.every(({ id }) => id !== note.id);
		return {
			...kept,
			unsent: isNew
				? [...kept.unsent, note]
				: kept.unsent.map((other) => (other.id === note.id ? note : other)),
			typed: without(kept.typed, boxKey(box)),
		};
	};
	const add = () => {
		if (!text.trim()) return;
		setKept(withBox());
		setError(undefined);
		putAway();
	};
	const remove = (note: Note) => {
		setKept((now) => ({
			...now,
			unsent: now.unsent.filter(({ id }) => id !== note.id),
			deleted: [...now.deleted, note.id],
			typed: without(now.typed, editKey(note.id)),
		}));
		putAway();
	};

	const deliver = (keeping: KeptNotes, notes: SentNotes, onFailure?: () => void) => {
		// The same notes again are the same message, so the server takes them once.
		const last =
			JSON.stringify(unsure.current?.sent.items) === JSON.stringify(notes.items)
				? unsure.current
				: undefined;
		const sent = last?.sent ?? notes;
		const message: BuilderUserMessage = last?.message ?? {
			id: crypto.randomUUID(),
			role: "user",
			parts: [{ type: "text", text: notesText(sent.items) }],
			metadata: { notes: sent },
		};
		const moved = new Set([...sent.items.map(({ id }) => id), ...sent.cleared]);
		const stays = ({ id }: PageNote) => !moved.has(id);
		setError(undefined);
		setKept({
			...keeping,
			unsent: keeping.unsent.filter(stays),
			typed: sent.items.reduce((typed, { id }) => without(typed, editKey(id)), keeping.typed),
			sent: {
				...Object.fromEntries(
					Object.entries(keeping.sent)
						.map(
							([id, { items, cleared }]) => [id, { items: items.filter(stays), cleared }] as const,
						)
						.filter(([, { items }]) => items.length),
				),
				[message.id]: sent,
			},
		});
		chat.sendMessage(message).then(
			() => {
				unsure.current = undefined;
			},
			(cause: unknown) => {
				const refused = cause instanceof ChatRejection;
				unsure.current = refused ? undefined : { message, sent };
				const [first] = sent.items;
				setError({
					text: refused ? cause.message : "Couldn’t send. Try again.",
					...(first?.reply ? { replyTo: first.id } : {}),
				});
				onFailure?.();
			},
		);
	};

	/** Send every note. What is in the box goes too when asked, and when it changes one of them. */
	const send = ({ withBox: asked = false } = {}) => {
		const adding = asked || Boolean(box?.editing);
		const keeping = adding ? withBox() : kept;
		const notes = workOut(keeping);
		const items = fitInMessage(notes.filter(isUnsent).map(bare));
		if (!items.length) return;
		const finished = notes.filter((note) => !note.gone && isFinished(note)).map(({ id }) => id);
		deliver(keeping, { items, cleared: busy ? [] : finished });
		setOpenId(undefined);
		if (adding) setBox(undefined);
	};

	const reply = (note: Note) => {
		const words = typed(replyKey(note.id)).trim();
		if (!words) return;
		const { id } = note;
		deliver(
			{ ...kept, typed: without(kept.typed, replyKey(id)) },
			{ items: [{ ...bare(note), words, reply: true }], cleared: [] },
			() =>
				setKept((now) => ({
					...now,
					sent: Object.fromEntries(
						Object.entries(now.sent).filter(([, { items }]) => items[0]?.id !== id),
					),
					typed: { ...now.typed, [replyKey(id)]: words },
				})),
		);
	};

	return {
		all,
		unsent,
		/** Messages that wait behind the running turn, which the chat does not show yet. */
		queued: Object.keys(kept.sent).filter((id) => pending.has(id) && !inChat(id)),
		sentWith: (messageId: string): SentNotes | undefined => kept.sent[messageId],
		on,
		busy,
		box,
		text,
		open,
		nudges,
		error,
		asked,
		announced,
		changed,
		turnOn: () => setOn(true),
		turnOff: () => {
			putAway();
			setOn(false);
		},
		/** Escape goes back one step. */
		stepBack: () => {
			if (box || openId) cancel();
			else setOn(false);
		},
		putAway,
		cancel,
		reshape,
		pick,
		openNote: (id: string, width: number) => {
			const note = all.find((candidate) => candidate.id === id);
			if (!note) return;
			if (box && text.trim()) setNudges((count) => count + 1);
			else openNote(note, width);
		},
		/** Take the owner to a note's pin, from the chat. */
		show: (note: Note) => {
			setOn(true);
			openNote(note, note.width);
			setAsked({ note });
		},
		write: (words: string) => box && setTyped(boxKey(box), words),
		add,
		remove,
		send,
		replyText: (note: Note) => typed(replyKey(note.id)),
		writeReply: (note: Note, words: string) => setTyped(replyKey(note.id), words),
		reply,
	};
}
