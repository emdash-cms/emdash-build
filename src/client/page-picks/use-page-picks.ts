import { useEffect, useRef, useState } from "react";
import {
	MAX_PICKS,
	readPicks,
	type PagePick,
	type PagePicks,
	type PageThing,
	type ThingRect,
} from "../../shared/page-picks.js";
import { toasts } from "../toasts.js";

export type PageSelection = ReturnType<typeof usePagePicks>;

/** The comment being written on the page. */
export interface OpenComment {
	pick: PagePick;
	text: string;
	/** Where its thing is in the preview, once the page has said so. */
	rect?: ThingRect;
	/** Which press of a chip asked for it, when one did. */
	asked?: number;
	width: number;
}

/** The same thing pressed twice. Its words and its place may have changed since. */
function isSameThing(a: PagePick, b: PagePick): boolean {
	const key = ({ path, name, mark, item, section, of }: PagePick) =>
		JSON.stringify([path, name, mark, item, section, of]);
	return key(a) === key(b);
}

function attached(picks: PagePicks | undefined, { pick, text, width }: OpenComment): PagePicks {
	const comment = text.trim();
	const next: PagePick = { ...pick, comment: comment || undefined };
	const things = picks?.things ?? [];
	const isKnown = things.some((other) => isSameThing(other, pick));
	return {
		width,
		things: isKnown
			? things.map((other) => (isSameThing(other, pick) ? next : other))
			: [...things, next],
	};
}

/** What a refused message was about, beside what was picked since. Undefined when that is too much for one message. */
function together(refused: PagePicks, now?: PagePicks): PagePicks | undefined {
	const things = [...(now?.things ?? [])];
	const missing = refused.things.filter((pick) => {
		const index = things.findIndex((other) => isSameThing(other, pick));
		if (index < 0) return true;
		const comment = [pick.comment, things[index]!.comment].filter(Boolean).join("\n");
		things[index] = { ...things[index]!, comment: comment || undefined };
		return false;
	});
	if (missing.length + things.length > MAX_PICKS) return;
	return { width: now?.width ?? refused.width, things: [...missing, ...things] };
}

function readKept(key: string): PagePicks | undefined {
	try {
		return readPicks({ picks: JSON.parse(sessionStorage.getItem(key) ?? "null") });
	} catch {
		return undefined;
	}
}

/** What is picked on the page for the next message, and the comment being written. */
export function usePagePicks(projectId: string) {
	const storageKey = `emdash-build:picks:${projectId}`;
	const [on, setOn] = useState(false);
	const [picks, setPicks] = useState(() => readKept(storageKey));
	const [open, setOpen] = useState<OpenComment>();
	const asks = useRef(0);
	/** How things are now, for an answer that comes after more was picked. */
	const latest = useRef({ picks, open });
	latest.current = { picks, open };
	/** Goes up with each comment attached, to bring the owner to the message box. */
	const [attachments, setAttachments] = useState(0);

	useEffect(() => {
		try {
			if (picks) sessionStorage.setItem(storageKey, JSON.stringify(picks));
			else sessionStorage.removeItem(storageKey);
		} catch {}
	}, [storageKey, picks]);

	const isAttached = (pick: PagePick) =>
		picks?.things.some((other) => isSameThing(other, pick)) ?? false;
	// What an open box says counts though the owner moved on, and so does a comment they erased.
	const all = open && (open.text.trim() || isAttached(open.pick)) ? attached(picks, open) : picks;

	return {
		on,
		picks,
		open,
		attachments,
		/** Everything the next message carries, with what is still in the open box. */
		all,
		/** Takes back what a refused message was about; false when there is no room for it. */
		takeBack: (refused: PagePicks): boolean => {
			const now = latest.current;
			const next = together(refused, now.picks);
			// The next message also carries what is still being written.
			if (!next || (now.open && attached(next, now.open).things.length > MAX_PICKS)) return false;
			latest.current = { ...now, picks: next };
			setPicks(next);
			// An open box has the last word on its thing, so what comes back goes there too.
			setOpen((box) => {
				const back = box && refused.things.find((pick) => isSameThing(pick, box.pick))?.comment;
				return back ? { ...box, text: [back, box.text].filter(Boolean).join("\n") } : box;
			});
			return true;
		},
		turnOn: () => setOn(true),
		turnOff: () => {
			setPicks(all);
			setOpen(undefined);
			setOn(false);
		},
		/** Something was pressed: comment on it, or change what was said about it. */
		press: (thing: PageThing, rect: ThingRect, path: string, width: number) => {
			const pick: PagePick = { ...thing, path };
			if (open && isSameThing(open.pick, pick)) return setOpen({ ...open, pick, rect });
			setPicks(all);
			const known = all?.things.find((other) => isSameThing(other, pick));
			if (!known && (all?.things.length ?? 0) >= MAX_PICKS) {
				setOpen(undefined);
				toasts.add({ title: `Send these ${MAX_PICKS} first, then pick more`, variant: "error" });
				return;
			}
			setOpen({ pick, rect, width, text: known?.comment ?? "" });
		},
		/** Back to a comment from its chip in the message box. */
		reopen: (pick: PagePick) => {
			const asked = ++asks.current;
			// Already open, it stays where it is, with what was typed since.
			if (open && isSameThing(open.pick, pick)) setOpen({ ...open, asked });
			else {
				setPicks(all);
				setOpen({ pick, text: pick.comment ?? "", width: picks?.width ?? 0, asked });
			}
			setOn(true);
		},
		place: (rect: ThingRect) => setOpen((now) => now && { ...now, rect }),
		write: (text: string) => setOpen((now) => now && { ...now, text }),
		attach: () => {
			if (open) setPicks(attached(picks, open));
			setOpen(undefined);
			setAttachments((count) => count + 1);
		},
		cancel: () => setOpen(undefined),
		remove: (pick: PagePick) => {
			const things = picks?.things.filter((other) => other !== pick) ?? [];
			setPicks(picks && things.length ? { ...picks, things } : undefined);
			if (open && isSameThing(open.pick, pick)) setOpen(undefined);
		},
		/** They are on their way in a message. */
		clear: () => {
			setPicks(undefined);
			setOpen(undefined);
		},
	};
}
