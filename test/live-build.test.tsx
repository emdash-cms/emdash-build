// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { deriveBuildProgress } from "../src/client/build-progress.js";
import { LiveBuild, type FrameBox } from "../src/client/components/LiveBuild.js";
import type { PreviewBuild } from "../src/client/components/PreviewBrowser.js";
import { PreviewPanel, usePreviewTabs } from "../src/client/components/PreviewPanel.js";
import { FIRST_BUILD_BRIEF, firstBuildFrames } from "./fixtures/first-build.js";

const frames = firstBuildFrames();
const finished = frames[frames.length - 1]!;
const URL_BASE = "https://4321-project-token.example.test/";

function Panel(props: Omit<ComponentProps<typeof PreviewPanel>, "tabs">) {
	const tabs = usePreviewTabs();
	return <PreviewPanel {...props} tabs={tabs} />;
}

function build(status: PreviewBuild["status"], extra: Partial<PreviewBuild> = {}): PreviewBuild {
	return { status, parts: finished.parts, brief: FIRST_BUILD_BRIEF, ...extra };
}

function report(title: string) {
	const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				origin: new URL(URL_BASE).origin,
				source: frame.contentWindow,
				data: { source: "emdash-preview", type: "state", path: "/", title },
			}),
		);
	});
}

function holder() {
	return (screen.getByTitle("Site preview") as HTMLIFrameElement).parentElement!;
}

function liveBuild() {
	return document.querySelector<HTMLElement>(".live-build");
}

function stubReducedMotion(reduce: boolean) {
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: reduce && query.includes("reduce"),
		media: query,
		addEventListener() {},
		removeEventListener() {},
	}));
}

beforeAll(() => {
	HTMLElement.prototype.getAnimations = () => [];
	HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	sessionStorage.clear();
});

afterAll(() => {
	delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
});

describe("live build view", () => {
	function view(
		status: PreviewBuild["status"],
		extra: Partial<ComponentProps<typeof LiveBuild>> = {},
	) {
		const progress = deriveBuildProgress(extra.progress ? [] : finished.parts, { building: true });
		return render(
			<LiveBuild
				status={status}
				progress={progress}
				brief={FIRST_BUILD_BRIEF}
				siteVisible={false}
				{...extra}
			/>,
		);
	}

	it("draws what the build has made, section by section", () => {
		view("building");
		const region = screen.getByRole("region", { name: "Building Lark & Loaf" });
		const model = within(region)
			.getByRole("heading", { name: "Content model" })
			.closest("section")!;
		expect(within(model).getByText("3 collections")).toBeTruthy();
		expect(within(model).getByText("Breads")).toBeTruthy();
		expect(within(model).getByText("+1 more")).toBeTruthy();
		const design = within(region).getByRole("heading", { name: "Design" }).closest("section")!;
		expect(within(design).getByRole("list", { name: "Colours" }).children.length).toBeGreaterThan(
			4,
		);
		expect(within(design).getByText("Fraunces")).toBeTruthy();
		const content = within(region).getByRole("heading", { name: "Content" }).closest("section")!;
		expect(within(content).getByText("12 entries · 6 photos")).toBeTruthy();
		expect(within(content).getAllByRole("img")).toHaveLength(6);
		const pages = within(region).getByRole("heading", { name: "Pages" }).closest("section")!;
		expect(within(pages).getByText("Home")).toBeTruthy();
		expect(within(pages).getByText("/journal/[slug]")).toBeTruthy();
	});

	it("titles each state of the build", async () => {
		const user = userEvent.setup();
		const titles: [PreviewBuild["status"], string, string][] = [
			["preparing", "Getting ready to build", "Setting up the editor"],
			[
				"awaiting_answers",
				"Waiting for your answers",
				"Answer the questions in chat, or skip them, to start building.",
			],
			["checking", "Checking Lark & Loaf", "Checking pages and taking a screenshot"],
			["stopping", "Stopping the build", "Working out the next step"],
			["stopped", "Build stopped", "Send a message in chat to pick up where it left off."],
			["failed", "The build didn't finish", "Send a message in chat to pick up where it left off."],
		];
		for (const [status, title, activity] of titles) {
			view(status);
			expect(screen.getByRole("heading", { level: 2 }).textContent, status).toBe(title);
			expect(screen.getByText(activity), status).toBeTruthy();
			cleanup();
		}
		const onShowSite = vi.fn();
		view("stopped", { onShowSite });
		await user.click(screen.getByRole("button", { name: "Show the site" }));
		expect(onShowSite).toHaveBeenCalledOnce();
		cleanup();
		view("building", { onShowSite });
		expect(screen.queryByRole("button", { name: "Show the site" })).toBeNull();
	});

	it("prefers the agent's own progress line, and shows the brief until the plan arrives", () => {
		render(
			<LiveBuild
				status="building"
				progress={deriveBuildProgress([], { building: true })}
				statusLine="Breads (1/3): field 3 of 6…"
				brief={FIRST_BUILD_BRIEF}
				siteVisible={false}
			/>,
		);
		expect(screen.getByText("Breads (1/3): field 3 of 6…").classList.contains("shimmer-text")).toBe(
			true,
		);
		expect(screen.getByRole("heading", { name: "Brief" })).toBeTruthy();
		expect(screen.getByText(FIRST_BUILD_BRIEF)).toBeTruthy();
		// The plan is where the build is up to, and the rest wait with skeletons.
		const plan = screen.getByRole("heading", { name: "Brief" }).closest("section")!;
		expect(plan.dataset.state).toBe("active");
		const pages = screen.getByRole("heading", { name: "Pages" }).closest("section")!;
		expect(pages.dataset.state).toBe("empty");
		expect(pages.querySelector(".live-build-skeleton")).toBeTruthy();
	});

	it("says a section has nothing once the build is past it", () => {
		const parts = finished.parts.filter(
			(part) => (part as { toolName?: string }).toolName !== "upload_media",
		);
		render(
			<LiveBuild
				status="checking"
				progress={deriveBuildProgress(
					parts.filter(
						(part) =>
							!/create_entries_batch|run_cms_script/.test(
								String((part as { toolName?: string }).toolName),
							),
					),
					{ building: true },
				)}
				siteVisible={false}
			/>,
		);
		const content = screen.getByRole("heading", { name: "Content" }).closest("section")!;
		expect(within(content).getByText("Nothing here")).toBeTruthy();
		expect(content.querySelector(".live-build-skeleton")).toBeNull();
	});

	it("counts the time since the build turn started", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
		view("building", { startedAt: Date.now() - 75_000 });
		expect(screen.getByText("1:15")).toBeTruthy();
		act(() => {
			vi.advanceTimersByTime(2_000);
		});
		expect(screen.getByText("1:17")).toBeTruthy();
		cleanup();
		view("preparing", { startedAt: Date.now() - 75_000 });
		expect(screen.queryByText(/^\d+:\d\d$/)).toBeNull();
	});

	it("scales a miniature of the panel across the top of the stage", () => {
		const rects = new Map<string, Partial<DOMRect>>([
			["live-build", { left: 100, top: 50, width: 900, height: 600 }],
			["live-build-stage", { left: 124, top: 120, width: 500, height: 500 }],
		]);
		const original = HTMLElement.prototype.getBoundingClientRect;
		HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
			for (const [name, rect] of rects) {
				if (this.classList.contains(name))
					return { right: 0, bottom: 0, x: 0, y: 0, toJSON() {}, ...rect } as DOMRect;
			}
			return original.call(this);
		};
		try {
			const onFrameBox = vi.fn<(box: FrameBox | undefined) => void>();
			view("building", { onFrameBox });
			const box = onFrameBox.mock.calls.at(-1)?.[0];
			expect(box).toMatchObject({ x: 24, y: 70, width: 500, crop: 0 });
			expect(box?.height).toBeCloseTo(500 / 1.5);
			expect(box?.scale).toBeCloseTo(500 / 900);
			const frame = document.querySelector<HTMLElement>(".live-build-frame")!;
			expect(frame.style.left).toBe("24px");
			expect(frame.style.top).toBe("70px");
			cleanup();
			// A stage too short for the whole miniature shows the top of the site.
			rects.set("live-build", { left: 0, top: 0, width: 390, height: 700 });
			rects.set("live-build-stage", { left: 20, top: 80, width: 350, height: 200 });
			view("building", { onFrameBox });
			const narrow = onFrameBox.mock.calls.at(-1)?.[0];
			expect(narrow?.height).toBe(200);
			expect(narrow?.scale).toBeCloseTo(350 / 390);
			expect(narrow?.crop).toBeCloseTo(700 - 200 / (350 / 390));
		} finally {
			HTMLElement.prototype.getBoundingClientRect = original;
		}
	});
});

describe("live build in the preview", () => {
	it("stands in for the site, and shows the site only once its real homepage loads", () => {
		render(<Panel url={URL_BASE} cmsReady build={build("building")} />);
		expect(screen.getByRole("region", { name: "Building Lark & Loaf" })).toBeTruthy();
		// The preview's own iframe sits in the build view, hidden and out of reach.
		expect(holder().classList.contains("live-frame-holder")).toBe(true);
		expect(holder().hasAttribute("inert")).toBe(true);
		expect(holder().style.opacity).toBe("0");
		// The scaffold's placeholder homepage never shows.
		report("New EmDash site — Lark & Loaf");
		expect(holder().hasAttribute("data-site")).toBe(false);
		report("Lark & Loaf");
		expect(holder().hasAttribute("data-site")).toBe(true);
		// Later reloads keep the site in the frame.
		report("New EmDash site");
		expect(holder().hasAttribute("data-site")).toBe(true);
	});

	it("draws the build before the preview has an address", () => {
		render(<Panel cmsReady={false} build={build("preparing", { parts: [] })} />);
		expect(screen.getByRole("region", { name: "Getting ready to build" })).toBeTruthy();
		expect(screen.queryByText("Preparing your site")).toBeNull();
		expect(screen.queryByTitle("Site preview")).toBeNull();
	});

	it("grows the frame to fill the panel when the build is ready", () => {
		vi.useFakeTimers();
		stubReducedMotion(false);
		const { rerender } = render(<Panel url={URL_BASE} cmsReady build={build("checking")} />);
		report("Lark & Loaf");
		const iframe = screen.getByTitle("Site preview");
		const view = liveBuild();
		rerender(<Panel url={URL_BASE} cmsReady buildComplete build={build("ready")} />);
		// The same view fades out: one remounted for the reveal would vanish at once.
		expect(liveBuild()).toBe(view);
		expect(liveBuild()?.hasAttribute("data-revealing")).toBe(true);
		expect(holder().hasAttribute("data-revealing")).toBe(true);
		// jsdom writes translate(0px, 0px) as translate(0px).
		expect(holder().style.transform).toMatch(/^translate\(0px(?:, 0px)?\) scale\(1\)$/);
		act(() => {
			vi.advanceTimersByTime(1_000);
		});
		expect(liveBuild()).toBeNull();
		// The same iframe, never reloaded, is now the preview.
		expect(screen.getByTitle("Site preview")).toBe(iframe);
		expect(holder().hasAttribute("inert")).toBe(false);
		expect(holder().style.transform).toBe("");
		expect(holder().classList.contains("live-frame-holder")).toBe(false);
	});

	it("shows the finished site at once with reduced motion, or when it was already built", () => {
		stubReducedMotion(true);
		const { rerender } = render(<Panel url={URL_BASE} cmsReady build={build("building")} />);
		rerender(<Panel url={URL_BASE} cmsReady buildComplete build={build("ready")} />);
		expect(liveBuild()).toBeNull();
		cleanup();
		render(<Panel url={URL_BASE} cmsReady buildComplete build={build("ready")} />);
		expect(liveBuild()).toBeNull();
	});

	it("lets a stopped build show the site, until the build runs again", async () => {
		const user = userEvent.setup();
		const { rerender } = render(<Panel url={URL_BASE} cmsReady build={build("stopped")} />);
		await user.click(screen.getByRole("button", { name: "Show the site" }));
		expect(liveBuild()).toBeNull();
		rerender(<Panel url={URL_BASE} cmsReady build={build("building")} />);
		expect(liveBuild()).toBeTruthy();
	});

	it("leaves the waiting screens to a build waiting for a slot, and Admin to itself", () => {
		render(
			<Panel cmsReady={false} slotWait={{ ahead: 2 }} build={build("preparing", { parts: [] })} />,
		);
		expect(liveBuild()).toBeNull();
		expect(screen.getByText("Waiting for a free build slot")).toBeTruthy();
	});

	it("keeps waiting and error screens above the build", () => {
		render(<Panel url={URL_BASE} cmsReady reopenState="waking" build={build("building")} />);
		expect(liveBuild()).toBeTruthy();
		const overlay = screen.getByRole("status");
		expect(within(overlay).getByText("Opening your site")).toBeTruthy();
		// The overlay covers the whole panel, not the scaled frame.
		expect(overlay.parentElement?.classList.contains("live-frame-layer")).toBe(true);
	});
});
