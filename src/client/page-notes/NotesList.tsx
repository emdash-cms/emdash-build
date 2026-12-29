import { noteAbout, type NoteState, type SentNotes } from "../../shared/page-notes.js";
import type { Note } from "./notes.js";
import type { PageNotes } from "./use-page-notes.js";

const SAID: Record<NoteState, string> = {
	unsent: "not sent",
	next: "up next",
	working: "being worked on",
	done: "done",
	failed: "didn’t work",
};

function Mark({ note }: { note: Note }) {
	return (
		<span className="note-mark" data-state={note.state} aria-hidden="true">
			{note.state === "done" ? "✓" : note.state === "failed" ? "!" : note.n}
		</span>
	);
}

/** A chat message that was sent from the page: its notes and how each is going. */
export function NotesList({
	messageId,
	sent,
	notes,
	waiting = false,
	onShow,
}: {
	messageId: string;
	sent: SentNotes;
	notes?: PageNotes;
	/** It goes when the running turn is done. */
	waiting?: boolean;
	/** Goes to a note's pin. Left out where the page is not beside the chat. */
	onShow?: (note: Note) => void;
}) {
	const rows = sent.items.flatMap((item) => {
		const note = notes?.all.find(({ id }) => id === item.id);
		// A note that came back and was sent again is listed where it was last sent.
		if (!item.reply && note && note.listedIn !== messageId) return [];
		const row = (
			<>
				{note ? <Mark note={note} /> : null}
				<span className="min-w-0">
					<b>{noteAbout(item)}</b>
					{item.words}
					{note ? <span className="sr-only">, {SAID[note.state]}</span> : null}
				</span>
			</>
		);
		const deleted = note?.state === "unsent" && note.gone;
		return [
			<li key={item.id}>
				{note && !deleted && onShow ? (
					<button type="button" title="Show it on the page" onClick={() => onShow(note)}>
						{row}
					</button>
				) : (
					<div>{row}</div>
				)}
			</li>,
		];
	});
	if (!rows.length) return null;
	return (
		<div className={`mb-3 flex justify-end ${waiting ? "opacity-60" : ""}`}>
			<div className="max-w-[92%] rounded-2xl rounded-br-sm border border-border bg-surface-raised px-3.5 py-2 text-sm leading-relaxed">
				<ol aria-label="Notes on the page" className="notes-list">
					{rows}
				</ol>
				{waiting ? (
					<p className="mt-1.5 text-[13px] text-text-tertiary">Goes next, when these are done</p>
				) : null}
			</div>
		</div>
	);
}
