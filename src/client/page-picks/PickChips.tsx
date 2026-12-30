import { Cursor } from "@phosphor-icons/react/Cursor";
import { X } from "@phosphor-icons/react/X";
import type { PagePick } from "../../shared/page-picks.js";

/** What is picked on the page, waiting in the message box. */
export function PickChips({
	things,
	onOpen,
	onRemove,
}: {
	things: readonly PagePick[];
	/** Left out where the page is not beside the chat. */
	onOpen?: (thing: PagePick) => void;
	onRemove: (thing: PagePick) => void;
}) {
	return (
		<ul
			aria-label="Picked on the page"
			className="flex max-h-36 min-w-0 flex-wrap gap-1.5 overflow-y-auto px-1 pt-1 pb-0.5"
		>
			{things.map((thing, index) => (
				<li key={index} className="pick-chip">
					<button
						type="button"
						className="pick-open"
						disabled={!onOpen}
						onClick={() => onOpen?.(thing)}
						aria-label={`Change your comment on ${thing.name}`}
						title={[thing.name, thing.comment].filter(Boolean).join("\n")}
					>
						<Cursor size={13} weight="fill" className="shrink-0" aria-hidden="true" />
						<span className="pick-name">{thing.name}</span>
						{thing.comment ? <span className="pick-comment">{thing.comment}</span> : null}
					</button>
					<button
						type="button"
						className="pick-remove"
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
						<Cursor size={12} className="shrink-0" aria-hidden="true" />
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
