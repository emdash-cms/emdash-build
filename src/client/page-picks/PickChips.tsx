import { CursorClick } from "@phosphor-icons/react/CursorClick";
import { X } from "@phosphor-icons/react/X";
import type { PagePick } from "../../shared/page-picks.js";

/** What is picked on the page, waiting in the message box. */
export function PickChips({
	things,
	onRemove,
}: {
	things: readonly PagePick[];
	onRemove: (thing: PagePick) => void;
}) {
	return (
		<ul
			aria-label="Picked on the page"
			className="flex max-h-36 min-w-0 flex-wrap gap-1.5 overflow-y-auto px-1 pt-1 pb-0.5"
		>
			{things.map((thing, index) => (
				<li key={index} className="pick-chip">
					<CursorClick size={13} className="shrink-0" aria-hidden="true" />
					<span className="pick-name" title={thing.name}>
						{thing.name}
					</span>
					{thing.comment ? (
						<span className="pick-comment" title={thing.comment}>
							{thing.comment}
						</span>
					) : null}
					<button
						type="button"
						onClick={() => onRemove(thing)}
						aria-label={`Remove ${thing.name}`}
						title="Remove"
					>
						<X size={10} weight="bold" aria-hidden="true" />
					</button>
				</li>
			))}
		</ul>
	);
}

/** What a sent message was about, each with what was said about it. */
export function SentPicks({ things }: { things: readonly PagePick[] }) {
	return (
		<ul aria-label="Picked on the page" className="flex min-w-0 flex-col gap-2">
			{things.map(({ name, comment }, index) => (
				<li key={index} className="min-w-0">
					<span className="flex min-w-0 items-center gap-1 text-xs text-text-tertiary">
						<CursorClick size={12} className="shrink-0" aria-hidden="true" />
						<span className="truncate" title={name}>
							{name}
						</span>
					</span>
					{comment ? <span className="whitespace-pre-wrap">{comment}</span> : null}
				</li>
			))}
		</ul>
	);
}
