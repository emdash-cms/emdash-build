import { Check } from "@phosphor-icons/react/Check";
import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { MAX_COMMENT_LENGTH, type ThingRect } from "../../shared/page-picks.js";
import type { OpenComment, PageSelection } from "./use-page-picks.js";

const EDGE = 10;
const GAP = 8;

/** Under its thing, else above it, else over its lower edge, and always inside the preview. */
export function placeBox(
	rect: ThingRect,
	box: { width: number; height: number },
	view: { width: number; height: number },
): { left: number; top: number } {
	const keep = (value: number, max: number) => Math.max(EDGE, Math.min(value, max - EDGE));
	const below = rect.top + rect.height + GAP;
	const above = rect.top - box.height - GAP;
	const isBelow = below + box.height <= view.height - EDGE;
	return {
		left: keep(rect.left, view.width - box.width),
		top: keep(isBelow || above < EDGE ? below : above, view.height - box.height),
	};
}

/** A small box beside what was pressed, to say what should change about it. */
export function CommentBox({
	comment,
	selection,
	onCancel,
}: {
	comment: OpenComment;
	selection: PageSelection;
	/** The page takes the keyboard back. */
	onCancel: () => void;
}) {
	const box = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const { pick, text, rect, asked } = comment;

	// Pressing the page, or a chip, takes the keyboard there.
	useLayoutEffect(() => {
		input.current?.focus({ preventScroll: true });
		input.current?.setSelectionRange(text.length, text.length);
	}, [pick, asked]);
	const settle = useRef(() => {});
	settle.current = () => {
		const card = box.current;
		const view = card?.offsetParent;
		if (!card || !view) return;
		const size = { width: view.clientWidth, height: view.clientHeight };
		const nowhere = { left: (size.width - card.offsetWidth) / 2, top: size.height };
		const at = placeBox(
			rect ?? { ...nowhere, width: 0, height: 0 },
			{ width: card.offsetWidth, height: card.offsetHeight },
			size,
		);
		card.style.translate = `${at.left}px ${at.top}px`;
	};
	useLayoutEffect(() => {
		const area = input.current;
		if (area) {
			area.style.height = "auto";
			area.style.height = `${Math.min(area.scrollHeight, 120)}px`;
		}
		settle.current();
	});
	useLayoutEffect(() => {
		const view = box.current?.offsetParent;
		if (!view) return;
		const observer = new ResizeObserver(() => settle.current());
		observer.observe(view);
		return () => observer.disconnect();
	}, []);

	const onKeyDown = (event: KeyboardEvent) => {
		// Safari ends the composition before the Enter that ended it arrives.
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.key === "Escape") {
			event.stopPropagation();
			selection.cancel();
			onCancel();
		} else if (event.key === "Enter" && !event.shiftKey && event.target === input.current) {
			event.preventDefault();
			selection.attach();
		}
	};

	return (
		<div
			ref={box}
			role="dialog"
			aria-label={`Comment on ${pick.name}`}
			className="comment-box"
			data-placed={Boolean(rect)}
			onKeyDown={onKeyDown}
		>
			<textarea
				ref={input}
				rows={1}
				value={text}
				maxLength={MAX_COMMENT_LENGTH}
				placeholder="Describe the change…"
				aria-label={`Comment on ${pick.name}`}
				onChange={(event) => selection.write(event.target.value)}
			/>
			<button
				type="button"
				className="comment-done"
				data-ready={Boolean(text.trim())}
				onClick={selection.attach}
				aria-label="Add to chat"
				title="Add to chat"
			>
				<Check size={17} weight="bold" aria-hidden="true" />
			</button>
		</div>
	);
}
