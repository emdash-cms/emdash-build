import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { X } from "@phosphor-icons/react/X";
import { useLayoutEffect, useRef } from "react";
import { MAX_NOTE_LENGTH, noteAbout, type ThingRect } from "../../shared/page-notes.js";
import { ShimmerText } from "../components/ShimmerText.js";
import { Floating } from "./Floating.js";
import { isFinished, type Note } from "./notes.js";
import type { PageNotes } from "./use-page-notes.js";

/** A sent pin, opened: how it is going, what the agent did, and a place to say it is not right. */
export function PinCard({
	notes,
	note,
	onDone,
	...position
}: {
	notes: PageNotes;
	note: Note;
	/** The card has closed: the page takes the keyboard back. */
	onDone: () => void;
	rect: ThingRect | null;
	settled: boolean;
}) {
	const card = useRef<HTMLDivElement>(null);
	const field = useRef<HTMLInputElement>(null);
	const finished = isFinished(note);
	const words = notes.replyText(note);
	const failure = notes.error?.replyTo === note.id && finished ? notes.error.text : undefined;
	const close = () => {
		notes.cancel();
		onDone();
	};
	useLayoutEffect(() => {
		(field.current ?? card.current?.parentElement)?.focus({ preventScroll: true });
	}, [note.id, finished]);

	return (
		<Floating
			role="dialog"
			aria-label={`Note ${note.n}, ${noteAbout(note)}`}
			atPin
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				event.stopPropagation();
				close();
			}}
			{...position}
		>
			<div ref={card} className="flex items-start justify-between gap-2.5">
				<p className="note-about">
					<b>{noteAbout(note)}</b>
				</p>
				<button
					type="button"
					className="icon-button -mt-1.5 -mr-1"
					onClick={close}
					aria-label="Close"
					title="Close"
				>
					<X size={14} />
				</button>
			</div>
			<div className="note-talk">
				<p data-who="owner">{note.words}</p>
				{note.talk.map(({ who, text }, index) => (
					<p
						key={index}
						data-who={who}
						data-state={index === note.talk.length - 1 ? note.state : undefined}
					>
						{text}
					</p>
				))}
				{note.state === "working" ? (
					<p data-who="agent">
						<ShimmerText>Working on it</ShimmerText>
					</p>
				) : note.state === "next" ? (
					<p data-who="agent">Up next</p>
				) : null}
			</div>
			{finished ? (
				<form
					className="note-reply"
					onSubmit={(event) => {
						event.preventDefault();
						notes.reply(note);
					}}
				>
					<input
						ref={field}
						value={words}
						maxLength={MAX_NOTE_LENGTH}
						placeholder="Not right? Say so"
						aria-label="Reply"
						onChange={(event) => notes.writeReply(note, event.target.value)}
					/>
					<button
						type="submit"
						className="ink-button size-8 shrink-0 rounded-full p-0"
						aria-label="Send reply"
						title="Send reply"
						disabled={!words.trim()}
					>
						<ArrowUp size={14} weight="bold" aria-hidden="true" />
					</button>
				</form>
			) : null}
			{failure ? (
				<p role="alert" className="mt-2 px-1 text-xs text-danger">
					{failure}
				</p>
			) : null}
		</Floating>
	);
}
