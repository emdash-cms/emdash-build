import { useLayoutEffect, useRef, type ComponentProps } from "react";
import type { ThingRect } from "../../shared/page-notes.js";
import { place } from "./place.js";

/** A card laid beside something on the page. It measures itself, so it moves when it or the preview grows. */
export function Floating({
	rect,
	atPin,
	settled = true,
	nudges = 0,
	className = "",
	...props
}: ComponentProps<"div"> & {
	rect: ThingRect | null;
	atPin?: boolean;
	/** The page has said where its thing is. Until then it takes the keys but is not seen. */
	settled?: boolean;
	/** Goes up each time it should shake its head. */
	nudges?: number;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const settle = useRef(() => {});
	settle.current = () => {
		const card = ref.current;
		const view = card?.offsetParent;
		if (!card || !view) return;
		const size = { width: view.clientWidth, height: view.clientHeight };
		const corner = { left: size.width, top: size.height, width: 0, height: 0 };
		const box = { width: card.offsetWidth, height: card.offsetHeight };
		const at = place(rect ?? corner, box, size, atPin);
		card.style.left = `${at.left}px`;
		card.style.top = `${at.top}px`;
	};
	useLayoutEffect(() => settle.current());
	useLayoutEffect(() => {
		const card = ref.current;
		if (!card || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => settle.current());
		observer.observe(card);
		if (card.offsetParent) observer.observe(card.offsetParent);
		return () => observer.disconnect();
	}, []);

	const shaken = useRef(nudges);
	useLayoutEffect(() => {
		if (shaken.current === nudges) return;
		shaken.current = nudges;
		if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
		ref.current?.animate?.(
			["0", "-4px", "4px", "-2px", "0"].map((translate) => ({ translate })),
			220,
		);
	}, [nudges]);

	return (
		<div
			ref={ref}
			tabIndex={-1}
			data-settled={settled}
			className={`note-card ${className}`}
			{...props}
		/>
	);
}
