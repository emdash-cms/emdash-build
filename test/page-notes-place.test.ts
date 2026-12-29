import { describe, expect, it } from "vitest";
import { place } from "../src/client/page-notes/place.js";

const box = { width: 320, height: 150 };
const view = { width: 1000, height: 700 };
const at = (left: number, top: number, width: number, height: number) => ({
	left,
	top,
	width,
	height,
});

describe("where a box goes", () => {
	it.each([
		["under its thing", at(100, 100, 80, 20), { left: 96, top: 134 }],
		["above it when there is no room below", at(100, 600, 80, 20), { left: 96, top: 410 }],
		["beside it when there is room neither way", at(100, 100, 80, 580), { left: 194, top: 100 }],
		["on its left when the right is full", at(600, 100, 390, 580), { left: 266, top: 100 }],
		["inside the preview at the right edge", at(950, 100, 40, 20), { left: 668, top: 134 }],
		[
			"in view when its thing has scrolled off the top",
			at(100, -300, 80, 20),
			{ left: 96, top: 12 },
		],
		[
			"in view when its thing has scrolled off the end",
			at(100, 2000, 80, 20),
			{ left: 96, top: 538 },
		],
		["over a thing that fills the preview", at(0, 0, 1000, 700), { left: 12, top: 48 }],
	])("%s", (_name, rect, expected) => {
		expect(place(rect, box, view)).toEqual(expected);
	});

	it("opens at the right-hand corner for a pin", () => {
		expect(place(at(100, 100, 600, 20), box, view, true).left).toBe(368);
	});
});
