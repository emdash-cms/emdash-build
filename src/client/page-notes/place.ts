import type { ThingRect } from "../../shared/page-notes.js";

const EDGE = 12;

/** Where a box goes: under its thing, else above it, else beside it, and always inside the preview. */
export function place(
	rect: ThingRect,
	box: { width: number; height: number },
	view: { width: number; height: number },
	/** The box belongs to a pin, which sits at the thing's right-hand corner. */
	atPin = false,
): { left: number; top: number } {
	const right = rect.left + rect.width;
	const clamp = (value: number, max: number) => Math.max(EDGE, Math.min(value, max - EDGE));
	const across = atPin ? right - box.width + (rect.width > box.width ? -12 : 40) : rect.left - 4;
	const left = clamp(across, view.width - box.width);
	const below = rect.top + rect.height + 14;
	const above = rect.top - box.height - 40;
	if (below + box.height <= view.height - EDGE) return { left, top: Math.max(EDGE, below) };
	if (above >= EDGE) return { left, top: clamp(above, view.height - box.height) };
	const top = clamp(rect.top, view.height - box.height);
	if (right + 14 + box.width <= view.width - EDGE) return { left: right + 14, top };
	if (rect.left - 14 - box.width >= EDGE) return { left: rect.left - 14 - box.width, top };
	return { left, top: clamp(rect.top + 48, view.height - box.height) };
}
