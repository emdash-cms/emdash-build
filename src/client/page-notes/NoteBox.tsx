import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { MAX_NOTE_LENGTH, noteAbout, type ThingRect } from "../../shared/page-notes.js";
import { Floating } from "./Floating.js";
import { shortName } from "./notes.js";
import type { NoteBox as Box, PageNotes } from "./use-page-notes.js";

const IS_MAC = /^Mac/.test(navigator.platform);

/** Write a note about something on the page, or change one that is not sent. */
export function NoteBox({
	notes,
	box,
	onDone,
	...position
}: {
	notes: PageNotes;
	box: Box;
	/** The box has closed: the page takes the keyboard back. */
	onDone: () => void;
	rect: ThingRect | null;
	settled: boolean;
}) {
	const input = useRef<HTMLTextAreaElement>(null);
	const { text } = notes;
	const empty = !text.trim();
	const [thing] = box.things;
	const single = box.things.length === 1;

	// A press on the page takes the keyboard there, so a nudge brings it back as well.
	useLayoutEffect(() => {
		input.current?.focus({ preventScroll: true });
		input.current?.setSelectionRange(text.length, text.length);
	}, [box, notes.nudges]);
	// The next thing to ⌘-press may be under the box, so it lets the pointer through while the key is down.
	const [isAside, setAside] = useState(false);
	useEffect(() => {
		const onKey = ({ type, key }: globalThis.KeyboardEvent) =>
			setAside(type === "keydown" && key === (IS_MAC ? "Meta" : "Control"));
		// Its release is not heard once another window has the keyboard.
		const onBlur = () => document.hasFocus() || setAside(false);
		window.addEventListener("keydown", onKey);
		window.addEventListener("keyup", onKey);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("keyup", onKey);
			window.removeEventListener("blur", onBlur);
		};
	}, []);
	useLayoutEffect(() => {
		const { current: area } = input;
		if (!area) return;
		area.style.height = "auto";
		area.style.height = `${Math.min(area.scrollHeight, 130)}px`;
	}, [text]);

	const close = (act: () => void) => () => {
		act();
		onDone();
	};
	const add = close(notes.add);
	const cancel = close(notes.cancel);
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			cancel();
		} else if (
			event.key === "Enter" &&
			event.target === input.current &&
			!event.shiftKey &&
			!event.nativeEvent.isComposing &&
			// Safari ends the composition before the Enter that ended it arrives.
			event.keyCode !== 229
		) {
			event.preventDefault();
			if (empty) return;
			if (event.metaKey || event.ctrlKey) close(() => notes.send({ withBox: true }))();
			else add();
		}
	};

	return (
		<Floating
			role="dialog"
			aria-label={`Note on ${noteAbout(box)}`}
			onKeyDown={onKeyDown}
			data-aside={isAside}
			nudges={notes.nudges}
			{...position}
		>
			<p className="note-about">
				{single && thing ? (
					<>
						{box.within.map((holder, index) => (
							<span key={index}>
								<button
									type="button"
									title={`Pick ${shortName(holder)} instead`}
									onClick={() => notes.reshape([holder], box.within.slice(0, index))}
								>
									{shortName(holder)}
								</button>
								<span aria-hidden="true"> › </span>
							</span>
						))}
						<b>{box.within.length ? shortName(thing) : thing.name}</b>
					</>
				) : (
					<>
						<b className="mr-2">{noteAbout(box)}</b>
						{box.things.map(({ name }) => name).join(" · ")}
					</>
				)}
			</p>
			<textarea
				ref={input}
				rows={2}
				value={text}
				maxLength={MAX_NOTE_LENGTH}
				placeholder="Say what you’d like instead"
				aria-label="Your note"
				onChange={(event) => notes.write(event.target.value)}
			/>
			<div className="mt-2.5 flex items-center gap-1.5">
				{box.editing ? (
					<button
						type="button"
						className="note-quiet"
						onClick={close(() => notes.remove(box.editing!))}
					>
						Delete
					</button>
				) : null}
				<button type="button" className="note-quiet ml-auto" onClick={cancel}>
					Cancel
				</button>
				<button
					type="button"
					className="ink-button rounded-full px-3.5 text-sm"
					disabled={empty}
					onClick={add}
				>
					{box.editing ? "Save" : "Add note"}
				</button>
			</div>
		</Floating>
	);
}
