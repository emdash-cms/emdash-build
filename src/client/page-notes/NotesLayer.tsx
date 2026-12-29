import { useEffect, useRef, useState, type RefObject } from "react";
import {
	noteAbout,
	notesCommand,
	type NotesEvent,
	type NotesView,
	type ThingRect,
} from "../../shared/page-notes.js";
import { Floating } from "./Floating.js";
import { NoteBox } from "./NoteBox.js";
import { isUnsent, thingKey } from "./notes.js";
import { PinCard } from "./PinCard.js";
import type { PageNotes } from "./use-page-notes.js";

/** How long a box waits, unseen, for the page to say where its thing is. */
const PLACE_WAIT_MS = 150;
/** How long a glow waits for the page to reload with the change before it lights the page there is. */
const GLOW_WAIT_MS = 2000;

/** The last report of the page in the preview. A new object each time. */
export interface ReportedPage {
	/** Path and query, without the fragment. */
	path: string;
	doc?: string;
	/** The whole page is there, so its things can be found. */
	parsed: boolean;
}

/**
 * Everything the builder draws over the page for notes, laid exactly on the frame.
 * It also tells the page what to draw, and hears from it through `onEvent`.
 */
export function NotesLayer({
	notes,
	frame,
	page,
	path,
	away,
	covered,
	onEvent,
	post,
	navigate,
}: {
	notes: PageNotes;
	frame: RefObject<HTMLIFrameElement | null>;
	/** Undefined while the page loads. */
	page?: ReportedPage;
	/** The page the preview is on. */
	path: string;
	/** Another tab or the live site shows, or the layout has no room for notes. */
	away: boolean;
	/** Something other than the page is in the preview. */
	covered: boolean;
	onEvent: RefObject<((event: NotesEvent) => void) | undefined>;
	post: (command: ReturnType<typeof notesCommand>) => void;
	navigate: (path: string) => void;
}) {
	const showing = notes.on && !away;
	const box = showing && notes.box?.path === path ? notes.box : undefined;
	const open = showing && notes.open?.path === path ? notes.open : undefined;
	const about = box
		? JSON.stringify(box.things.map((thing) => thingKey(path, thing)))
		: (open?.id ?? "");
	const [placed, setPlaced] = useState<{ about: string; rect: ThingRect | null }>();
	const [peek, setPeek] = useState<{ id: string; rect: ThingRect }>();
	const settled = placed?.about === about;

	onEvent.current = (event) => {
		if (!showing) return;
		// Pressing the page, or a key in it, gives it the keyboard. Without that nobody pressed anything:
		// the site's own code can post here too.
		const isPress = event.type === "pick" || event.type === "pin" || event.type === "escape";
		if (isPress && document.activeElement !== frame.current) return;
		const width = frame.current?.clientWidth ?? 0;
		switch (event.type) {
			case "pick":
				return notes.pick(event, path, width);
			case "pin":
				return notes.openNote(event.id, width);
			case "peek":
				return setPeek(event.id === null ? undefined : event);
			case "place":
				// While it reloads, the page may not have the thing yet: stay where it was.
				return setPlaced((was) => ({
					about,
					rect: event.rect ?? (was?.about === about ? was.rect : null),
				}));
			case "escape":
				return notes.stepBack();
		}
	};

	useEffect(() => {
		if (settled) return;
		// Opened again, it may have moved.
		if (!about) return setPlaced((was) => ({ about, rect: was?.rect ?? null }));
		const timer = setTimeout(
			() => setPlaced((was) => ({ about, rect: was?.rect ?? null })),
			PLACE_WAIT_MS,
		);
		return () => clearTimeout(timer);
	}, [about, settled]);

	const { putAway } = notes;
	useEffect(() => {
		if (away) putAway();
	}, [away]);
	useEffect(() => {
		setPeek(undefined);
		if ((notes.box ?? notes.open)?.path !== path) putAway();
	}, [path]);

	const asked = useRef<PageNotes["asked"]>(undefined);
	useEffect(() => {
		if (notes.asked && notes.asked.note.path !== path) navigate(notes.asked.note.path);
	}, [notes.asked]);

	const glow = useRef<{ ids: string[]; doc?: string }>({ ids: [] });
	const [glowDue, setGlowDue] = useState<PageNotes["changed"]>();
	useEffect(() => {
		if (!notes.changed) return;
		glow.current = { ids: [...glow.current.ids, ...notes.changed.ids], doc: page?.doc };
		const timer = setTimeout(() => setGlowDue(notes.changed), GLOW_WAIT_MS);
		return () => clearTimeout(timer);
	}, [notes.changed]);

	const view: NotesView = showing
		? {
				mode: box && notes.text.trim() ? "still" : "point",
				pins: notes.all
					.filter((note) => note.path === path && (!note.gone || note === open))
					.map(({ id, n, state, things }) => ({ id, n, state, things })),
				picked: box?.things ?? [],
				...(open ? { open: open.id } : {}),
			}
		: { mode: "off", pins: [], picked: [] };
	const drawn = useRef(false);
	useEffect(() => {
		if (!page || (!showing && !drawn.current)) return;
		drawn.current = showing;
		const ready = showing && page.parsed;
		const show =
			ready && notes.asked !== asked.current && notes.asked?.note.path === page.path
				? notes.asked?.note.id
				: undefined;
		if (show) asked.current = notes.asked;
		const { ids, doc } = glow.current;
		const due = ready && ids.length && (page.doc !== doc || glowDue === notes.changed);
		if (due) glow.current = { ids: [] };
		const lit = due ? ids.filter((id) => view.pins.some((pin) => pin.id === id)) : [];
		post(notesCommand({ view, ...(show ? { show } : {}), ...(lit.length ? { glow: lit } : {}) }));
	}, [page, JSON.stringify(view), notes.asked, glowDue]);

	if (!showing || covered) return null;
	const focusPage = () => frame.current?.focus();
	const position = { rect: placed?.rect ?? null, settled };
	const peeked = notes.all.find(({ id }) => id === peek?.id);
	const { length: count } = notes.unsent;
	const failure = notes.error && !notes.error.replyTo && count ? notes.error.text : undefined;

	return (
		<div className="notes-layer">
			{count ? (
				<div className="notes-send">
					{failure ? (
						<p role="alert" className="notes-failure">
							{failure}
						</p>
					) : null}
					<button
						type="button"
						className="ink-button h-10 rounded-full px-5 text-sm"
						onClick={() => {
							notes.send();
							focusPage();
						}}
					>
						{notes.busy ? "Send next" : `Send ${count} ${count === 1 ? "note" : "notes"}`}
					</button>
				</div>
			) : !box && notes.all.every((note) => note.gone) ? (
				<p className="notes-hint">Point at anything on the page</p>
			) : null}
			{peek && peeked && peeked !== open && peeked.id !== box?.editing?.id ? (
				<Floating rect={peek.rect} className="note-peek">
					<p className="note-about">
						<b>{noteAbout(peeked)}</b>
					</p>
					<p>{peeked.words}</p>
				</Floating>
			) : null}
			{box ? <NoteBox notes={notes} box={box} onDone={focusPage} {...position} /> : null}
			{open && !isUnsent(open) ? (
				<PinCard key={open.id} notes={notes} note={open} onDone={focusPage} {...position} />
			) : null}
		</div>
	);
}
