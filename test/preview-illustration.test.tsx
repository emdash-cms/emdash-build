// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	PreviewIllustration,
	type PreviewIllustrationState,
} from "../src/client/components/PreviewIllustration.js";

/** The loop's step length in PreviewIllustration. */
const STEP_MS = 280;
const PARTS = 6;
const BUILD_STEPS = PARTS + 12;

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function draw(state: PreviewIllustrationState, ahead?: number) {
	const { container, rerender } = render(<PreviewIllustration state={state} ahead={ahead} />);
	const svg = () => container.querySelector("svg.iso") as SVGSVGElement;
	return { svg, rerender };
}

/** The page parts of the build scene, by where each one is. */
function buildParts(svg: SVGSVGElement) {
	return [...svg.querySelectorAll<SVGGElement>("g.iso-move[data-at]")].map(
		(part) => part.dataset.at,
	);
}

function count(values: (string | undefined)[], value: string) {
	return values.filter((item) => item === value).length;
}

/** The y of an element's inline translate, in px. jsdom writes translate(0px, 0px) as translate(0px). */
function offsetY(element: Element) {
	const match = /translate\(([-\d.]+)px(?:, ([-\d.]+)px)?\)/.exec(
		(element as SVGGElement).style.transform,
	);
	return match ? Number(match[2] ?? 0) : Number.NaN;
}

function steps(n: number) {
	act(() => {
		vi.advanceTimersByTime(n * STEP_MS);
	});
}

describe("preview illustration", () => {
	it("draws the scene each state belongs to", () => {
		const scenes: Record<PreviewIllustrationState, string> = {
			preparing: "build",
			building: "build",
			needsChat: "build",
			error: "build",
			opening: "restore",
			reconnecting: "restore",
			failed: "restore",
			paused: "restore",
			queued: "queue",
			busy: "queue",
		};
		for (const [state, scene] of Object.entries(scenes)) {
			const { svg } = draw(state as PreviewIllustrationState);
			expect(svg().dataset.scene, state).toBe(scene);
			cleanup();
		}
	});

	it("puts one block in the lane per site ahead, up to three, and accents yours", () => {
		const lane = (ahead?: number) => {
			const { svg } = draw("queued", ahead);
			const blocks = [...svg().querySelectorAll("g.iso-move")];
			const yours = blocks[blocks.length - 1]!;
			const result = {
				ahead: blocks.length - 1,
				ghosts: blocks.slice(0, -1).filter((block) => block.classList.contains("is-ghost")).length,
				accent: yours.classList.contains("is-accent"),
				y: offsetY(yours),
			};
			cleanup();
			return result;
		};
		const none = lane(0);
		const two = lane(2);
		const three = lane(3);
		const many = lane(7);
		expect(none).toMatchObject({ ahead: 0, ghosts: 0, accent: true });
		expect(two).toMatchObject({ ahead: 2, ghosts: 0, accent: true });
		expect(three).toMatchObject({ ahead: 3, ghosts: 0, accent: true });
		expect(many).toMatchObject({ ahead: 3, ghosts: 0, accent: true });
		// Yours stands further down the lane the more sites are ahead, up to the cap.
		expect(none.y).toBeLessThan(two.y);
		expect(two.y).toBeLessThan(three.y);
		expect(many.y).toBe(three.y);
		// An unknown count shows two dashed blocks ahead.
		expect(lane(undefined)).toMatchObject({ ahead: 2, ghosts: 2, accent: true });
	});

	it("parks a dashed block of yours when every slot is busy", () => {
		const { svg } = draw("busy", 2);
		const blocks = svg().querySelectorAll("g.iso-move");
		expect(blocks).toHaveLength(1);
		expect(blocks[0]!.classList.contains("is-ghost")).toBe(true);
		expect(blocks[0]!.classList.contains("is-accent")).toBe(false);
		expect(svg().querySelectorAll(".iso-blink")).toHaveLength(0);
	});

	it("outlines the parts an unfinished or unloadable site is missing", () => {
		const unfinished = draw("needsChat").svg();
		const parts = buildParts(unfinished);
		expect(count(parts, "seat")).toBe(2);
		expect(count(parts, "hover")).toBe(1);
		expect(unfinished.querySelector('g[data-at="hover"]')!.classList.contains("is-ghost")).toBe(
			true,
		);
		expect(unfinished.querySelectorAll(".iso-dash")).toHaveLength(PARTS - 3);
		cleanup();

		const failed = draw("error").svg();
		expect(count(buildParts(failed), "gone")).toBe(PARTS);
		expect(failed.querySelectorAll(".iso-dash")).toHaveLength(PARTS);
		expect(failed.querySelector(".iso-light.is-danger")).not.toBeNull();
	});

	it("tells restore states apart by height, cable and light", () => {
		const risen = (svg: SVGSVGElement) =>
			[...svg.querySelectorAll("g.iso-move")].map((part) => offsetY(part));

		const reconnecting = draw("reconnecting").svg();
		expect(reconnecting.querySelector(".iso-line.is-dashed")).not.toBeNull();
		const half = risen(reconnecting);
		expect(half.every((y) => y > 0)).toBe(true);
		cleanup();

		const paused = draw("paused").svg();
		const flush = risen(paused);
		expect(flush.every((y, index) => y > half[index]!)).toBe(true);
		expect(paused.querySelector(".iso-light.is-on")).toBeNull();
		expect(paused.querySelector(".iso-light.is-danger")).toBeNull();
		expect(paused.querySelectorAll(".iso-pulse")).toHaveLength(0);
		cleanup();

		const failed = draw("failed").svg();
		expect(failed.querySelector(".iso-light.is-danger")).not.toBeNull();
		expect(failed.querySelectorAll("g.is-ghost")).toHaveLength(PARTS);
		expect(failed.querySelector(".iso-line.is-dashed")).toBeNull();
		cleanup();

		const opening = draw("opening").svg();
		expect(opening.querySelectorAll(".iso-pulse")).toHaveLength(3);
		expect(opening.querySelector(".iso-light.is-on")).not.toBeNull();
	});

	it("drops the parts in one at a time, then puts them all back at once", () => {
		vi.useFakeTimers();
		const { svg } = draw("preparing");
		expect(svg().hasAttribute("data-reset")).toBe(true);
		expect(count(buildParts(svg()), "up")).toBe(PARTS);

		steps(1);
		expect(svg().hasAttribute("data-reset")).toBe(false);
		expect(count(buildParts(svg()), "seat")).toBe(1);
		steps(PARTS - 1);
		expect(count(buildParts(svg()), "seat")).toBe(PARTS);

		steps(BUILD_STEPS - PARTS);
		expect(svg().hasAttribute("data-reset")).toBe(true);
		expect(count(buildParts(svg()), "up")).toBe(PARTS);
	});

	it("rests on the finished drawing with reduced motion", () => {
		vi.useFakeTimers();
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query.includes("reduce"),
			media: query,
			addEventListener() {},
			removeEventListener() {},
		}));
		const { svg } = draw("preparing");
		expect(count(buildParts(svg()), "seat")).toBe(PARTS);
		expect(vi.getTimerCount()).toBe(0);
		steps(3);
		expect(count(buildParts(svg()), "seat")).toBe(PARTS);
		cleanup();

		const opening = draw("opening").svg();
		const risen = [...opening.querySelectorAll("g.iso-move")].map((part) => offsetY(part));
		expect(risen.every((y) => y === 0)).toBe(true);
	});

	it("stops its loop off screen and starts again from the first step", () => {
		vi.useFakeTimers();
		let report: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				constructor(callback: typeof report) {
					report = callback;
				}
				observe() {}
				unobserve() {}
				disconnect() {}
				takeRecords() {
					return [];
				}
			},
		);
		const { svg } = draw("preparing");
		steps(3);
		expect(count(buildParts(svg()), "seat")).toBe(3);

		// Off screen it waits on the first step, so it never comes back showing a finished page.
		act(() => report?.([{ isIntersecting: false }]));
		expect(vi.getTimerCount()).toBe(0);
		expect(svg().hasAttribute("data-reset")).toBe(true);
		expect(count(buildParts(svg()), "up")).toBe(PARTS);
		steps(5);
		expect(count(buildParts(svg()), "up")).toBe(PARTS);

		act(() => report?.([{ isIntersecting: true }]));
		expect(svg().hasAttribute("data-reset")).toBe(true);
		expect(count(buildParts(svg()), "up")).toBe(PARTS);
		steps(1);
		expect(count(buildParts(svg()), "seat")).toBe(1);
	});
});
