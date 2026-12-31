// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ComponentProps } from "react";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { PreviewPanel, usePreviewTabs } from "../src/client/components/PreviewPanel.js";

type User = ReturnType<typeof userEvent.setup>;

/** The scene the preview's placeholder or overlay is drawing. */
function drawnScene() {
	return document.querySelector("[data-illustration]")?.getAttribute("data-illustration");
}

function Panel(props: Omit<ComponentProps<typeof PreviewPanel>, "tabs">) {
	const tabs = usePreviewTabs();
	return <PreviewPanel {...props} tabs={tabs} />;
}

/** The frame finished loading a document, as the browser reports it. */
function loaded(frame: HTMLIFrameElement) {
	act(() => frame.dispatchEvent(new Event("load")));
}

/**
 * The `src` each new Site frame carries as it is inserted. A frame inserted without one
 * loads a blank page first, and its load event would land as the page's.
 */
function watchSiteFrameInsertions() {
	const inserted: (string | null)[] = [];
	const record = (node: Node) => {
		if (node instanceof HTMLIFrameElement && node.title === "Site preview") {
			inserted.push(node.getAttribute("src"));
		}
	};
	const { appendChild, insertBefore } = Node.prototype;
	const append = vi.spyOn(Node.prototype, "appendChild").mockImplementation(function <
		T extends Node,
	>(this: Node, node: T) {
		record(node);
		return appendChild.call(this, node) as T;
	});
	const insert = vi.spyOn(Node.prototype, "insertBefore").mockImplementation(function <
		T extends Node,
	>(this: Node, node: T, child: Node | null) {
		record(node);
		return insertBefore.call(this, node, child) as T;
	});
	onTestFinished(() => {
		append.mockRestore();
		insert.mockRestore();
	});
	return inserted;
}

/** Open the draft preview on `path` next time, as the tab remembers it. */
function rememberPath(url: string, path: string) {
	sessionStorage.setItem(`emdash-build:preview-path:${new URL(url).origin}`, path);
}

/** The builder's URL that signs the owner in to Admin and lands on `path`. */
function adminSignIn(path: string) {
	return `${window.location.origin}/api/projects/${PROJECT_ID}/admin?path=${encodeURIComponent(path).replaceAll("%2F", "/")}`;
}

/** The builder's own page, shown in the frame instead of Admin, says what went wrong. */
function reportProblem(frame: HTMLIFrameElement, problem: string, origin = window.location.origin) {
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				origin,
				source: frame.contentWindow,
				data: { source: "emdash-build", type: "admin-problem", problem },
			}),
		);
	});
}

/** The Admin page its address bar names. */
function currentAdminPage() {
	const name = screen.getByRole("combobox", { name: /^Choose page/ }).getAttribute("aria-label");
	return name?.replace(/^Choose page, current page /, "");
}

function report(frame: HTMLIFrameElement, url: string, path: string, data: object = {}) {
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				origin: new URL(url).origin,
				source: frame.contentWindow,
				data: { source: "emdash-preview", type: "state", path, title: "", ...data },
			}),
		);
	});
}

async function chooseTarget(user: User, target: "Draft" | "Live") {
	await user.click(screen.getByRole("button", { name: /^Site version/ }));
	await user.click(await screen.findByRole("menuitemradio", { name: target }));
}

async function goTo(user: User, path: string) {
	await user.click(screen.getByRole("combobox", { name: /Choose page/ }));
	await user.type(await screen.findByPlaceholderText("Search pages or type a path"), path);
	await user.click(await screen.findByRole("option", { name: `Go to ${path}` }));
	// The closing popup ignores the pointer until it is gone; the next goTo must not reach it.
	await waitFor(() =>
		expect(screen.queryByPlaceholderText("Search pages or type a path")).toBeNull(),
	);
}

function isDisabled(element: HTMLElement) {
	return element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";
}

/** The "Edit this page" item in the More actions menu, or null; the menu is closed again. */
async function editItem(user: User) {
	const more = screen.getByRole("button", { name: "More actions" });
	if (isDisabled(more)) return null;
	await user.click(more);
	await screen.findByRole("menu");
	const item = screen.queryByRole("menuitem", { name: "Edit this page" });
	const state = item
		? { href: item.getAttribute("href"), disabled: item.getAttribute("aria-disabled") === "true" }
		: null;
	await user.keyboard("{Escape}");
	await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
	return state;
}

function editRedirect(href: string | null) {
	const login = new URL(href ?? "");
	return {
		action: `${login.origin}${login.pathname}`,
		path: login.searchParams.get("path"),
	};
}

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_PATH = `/s/${PROJECT_ID}`;
const ADMIN_ACTION = `${window.location.origin}/api/projects/${PROJECT_ID}/admin`;

beforeEach(() => window.history.replaceState(null, "", PROJECT_PATH));

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	sessionStorage.clear();
	window.history.replaceState(null, "", "/");
});

beforeAll(() => {
	HTMLElement.prototype.getAnimations = () => [];
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterAll(() => {
	vi.unstubAllGlobals();
	delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
});

describe("preview shell", () => {
	it("keeps localhost editing inside the current draft preview", async () => {
		window.history.replaceState(null, "", PROJECT_PATH);
		const user = userEvent.setup();
		const url = "http://4321-11111111-1111-4111-8111-111111111111-token.localhost:5175/";
		render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		report(frame, url, "/work", { title: "Work" });
		const edit = await editItem(user);
		expect(edit?.disabled).toBe(false);
		expect(editRedirect(edit?.href ?? null)).toEqual({
			action: ADMIN_ACTION,
			path: `/work?__emdash_build_return=${encodeURIComponent(PROJECT_PATH)}`,
		});
		expect(frame.src).toBe(url);
	});

	it("enters EmDash editing on the current draft route only after setup", async () => {
		window.history.replaceState(null, "", PROJECT_PATH);
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const onPreviewPathChange = vi.fn();
		const { rerender } = render(<Panel url={url} onPreviewPathChange={onPreviewPathChange} />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const more = screen.getByRole("button", { name: "More actions" });
		expect(isDisabled(more)).toBe(true);

		rerender(<Panel url={url} cmsReady onPreviewPathChange={onPreviewPathChange} />);
		expect(isDisabled(more)).toBe(true);
		rerender(<Panel url={url} cmsReady buildComplete onPreviewPathChange={onPreviewPathChange} />);
		expect((await editItem(user))?.disabled).toBe(true);
		report(frame, url, "/previous", { title: "Previous" });
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: new URL(url).origin,
					source: frame.contentWindow,
					data: { source: "emdash-preview", type: "navigating" },
				}),
			);
		});
		expect((await editItem(user))?.disabled).toBe(true);
		act(() => frame.dispatchEvent(new Event("load")));
		expect((await editItem(user))?.disabled).toBe(true);
		report(frame, url, "/work?sort=new#featured", { title: "Work" });
		const edit = await editItem(user);
		expect(edit?.disabled).toBe(false);
		expect(editRedirect(edit?.href ?? null)).toEqual({
			action: ADMIN_ACTION,
			path: `/work?sort=new&__emdash_build_return=${encodeURIComponent(PROJECT_PATH)}#featured`,
		});
		expect(frame.src).toBe(url);

		await user.click(screen.getByRole("tab", { name: "Admin" }));
		expect(await editItem(user)).toBeNull();
		await user.click(screen.getByRole("tab", { name: "Site" }));
		rerender(<Panel url={url} cmsReady buildComplete liveUrl="https://live.example.test/" />);
		await chooseTarget(user, "Live");
		expect(await editItem(user)).toBeNull();
	});

	it("puts workspace tabs above one browser row and a full-bleed frame", () => {
		render(<Panel onToggleExpanded={vi.fn()} />);
		const tabRow = screen.getByRole("tablist").parentElement!;
		expect(tabRow.classList.contains("border-b")).toBe(true);
		expect(
			within(screen.getByRole("tablist"))
				.getAllByRole("tab")
				.map((tab) => tab.textContent),
		).toEqual(["Site", "Admin", "Logs"]);
		expect(within(tabRow).getByRole("button", { name: "Open a tab" })).toBeTruthy();
		expect(within(tabRow).getByRole("button", { name: "Expand preview" })).toBeTruthy();

		const browserRow = screen.getByRole("button", { name: "Back" }).parentElement!;
		expect(browserRow.classList.contains("border-b")).toBe(true);
		expect(tabRow.compareDocumentPosition(browserRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
		for (const name of ["Forward", "Reload preview", "More actions"]) {
			expect(within(browserRow).getByRole("button", { name })).toBeTruthy();
		}
		expect(within(browserRow).getByRole("combobox", { name: /Choose page/ })).toBeTruthy();
		expect(within(browserRow).getByRole("button", { name: /Preview size/ })).toBeTruthy();
		const frameArea = browserRow.nextElementSibling!;
		expect(frameArea.contains(screen.getByText("Preparing your site"))).toBe(true);
		expect(frameArea.classList.contains("p-3")).toBe(false);
	});

	it("says when a new or saved site waits for a free build slot", () => {
		const { rerender } = render(<Panel slotWait={{ ahead: 2 }} />);
		expect(screen.getByText("Waiting for a free build slot")).toBeTruthy();
		expect(screen.getByText(/2 sites ahead of yours/)).toBeTruthy();
		rerender(<Panel slotWait={{ ahead: 0 }} />);
		expect(screen.getByText(/Yours is next/)).toBeTruthy();
		rerender(<Panel slotWait={{}} />);
		expect(screen.getByText(/Every build slot is in use/)).toBeTruthy();
		rerender(<Panel slotWait={{ gaveUp: true }} />);
		expect(screen.getByText("Every build slot is busy")).toBeTruthy();

		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		rerender(
			<Panel url={url} cmsReady buildComplete reopenState="waking" slotWait={{ ahead: 1 }} />,
		);
		expect(screen.getByRole("status").textContent).toContain("Waiting for a free build slot");
		expect(screen.getByRole("status").textContent).toContain("1 site ahead of yours");
		rerender(<Panel url={url} cmsReady buildComplete reopenState="waking" />);
		expect(screen.getByRole("status").textContent).toContain("Opening your site");
		rerender(
			<Panel url={url} cmsReady buildComplete reopenState="failed" slotWait={{ gaveUp: true }} />,
		);
		expect(screen.getByRole("alert").textContent).toContain("Every build slot is busy");
		expect(screen.getByRole("alert").textContent).not.toContain("Couldn't restore");
	});

	it("draws the scene that matches each waiting or error heading", () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel />);
		expect(drawnScene()).toBe("preparing");
		rerender(<Panel slotWait={{ ahead: 2 }} />);
		expect(drawnScene()).toBe("queued");
		rerender(<Panel slotWait={{ gaveUp: true }} />);
		expect(drawnScene()).toBe("busy");

		rerender(<Panel url={url} cmsReady buildComplete />);
		expect(screen.getByRole("status").textContent).toContain("Opening your site");
		expect(drawnScene()).toBe("opening");
		rerender(<Panel url={url} cmsReady buildComplete reopenState="waking" />);
		expect(drawnScene()).toBe("opening");
		rerender(
			<Panel url={url} cmsReady buildComplete reopenState="waking" slotWait={{ ahead: 1 }} />,
		);
		expect(drawnScene()).toBe("queued");
		// A waking site whose slot wait gave up is still headed "Opening your site".
		rerender(
			<Panel url={url} cmsReady buildComplete reopenState="waking" slotWait={{ gaveUp: true }} />,
		);
		expect(screen.getByRole("status").textContent).toContain("Opening your site");
		expect(drawnScene()).toBe("opening");
		rerender(<Panel url={url} cmsReady buildComplete reopenState="unknown" />);
		expect(drawnScene()).toBe("reconnecting");
		rerender(
			<Panel url={url} cmsReady buildComplete reopenState="unknown" slotWait={{ gaveUp: true }} />,
		);
		expect(screen.getByRole("status").textContent).toContain("Still reconnecting");
		expect(drawnScene()).toBe("reconnecting");
		rerender(<Panel url={url} cmsReady buildComplete reopenState="failed" />);
		expect(drawnScene()).toBe("failed");
		rerender(
			<Panel url={url} cmsReady buildComplete reopenState="failed" slotWait={{ gaveUp: true }} />,
		);
		expect(drawnScene()).toBe("busy");
		rerender(<Panel url={url} cmsReady buildComplete reopenState="needsChat" />);
		expect(drawnScene()).toBe("needsChat");
		rerender(<Panel url={url} cmsReady buildComplete paused />);
		expect(drawnScene()).toBe("paused");
	});

	it("unloads a paused preview and offers to resume it", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const onRetryRecovery = vi.fn();
		const { rerender } = render(
			<Panel url={url} cmsReady buildComplete onRetryRecovery={onRetryRecovery} />,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(frame.src).toBe(url);

		rerender(<Panel url={url} cmsReady buildComplete paused onRetryRecovery={onRetryRecovery} />);
		// No dev server answers a paused preview, so its HMR client must stop polling.
		expect(frame.src).toBe("about:blank");
		expect(screen.getByRole("status").textContent).toContain("Preview paused");
		await user.click(screen.getByRole("button", { name: "Resume" }));
		expect(onRetryRecovery).toHaveBeenCalledOnce();

		rerender(<Panel url={url} cmsReady buildComplete reopenState="waking" />);
		expect(frame.src).toBe(url);
		expect(screen.queryByText("Preview paused")).toBeNull();
	});

	it("keeps the live site while the editor is paused, and pauses Admin with the draft", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const liveUrl = "https://site.example.test/";
		const { rerender } = render(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete />);
		await chooseTarget(user, "Live");
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(frame.src).toBe(liveUrl);

		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete paused />);
		expect(frame.src).toBe(liveUrl);
		expect(screen.queryByText("Preview paused")).toBeNull();

		// Admin needs the editor even while the site toggle shows Live.
		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete paused />);
		expect((screen.getByTitle("Admin") as HTMLIFrameElement).src).toBe("about:blank");
		expect(screen.getByRole("status").textContent).toContain("Preview paused");

		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete />);
		await user.click(screen.getByRole("tab", { name: "Site" }));
		await chooseTarget(user, "Draft");
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		expect(screen.getByTitle("Admin")).toBeTruthy();
		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete paused />);
		expect((screen.getByTitle("Admin") as HTMLIFrameElement).src).toBe("about:blank");
		expect(screen.getByRole("status").textContent).toContain("Preview paused");
	});

	it("signs in to Admin on resume when Admin was first opened while paused", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const liveUrl = "https://site.example.test/";
		const { rerender } = render(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete />);
		await chooseTarget(user, "Live");
		// The live site needs no editor, so Admin can be chosen while the editor is paused.
		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete paused />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));

		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete />);
		// The cross-origin frame has no editor session yet, so Admin alone shows a login.
		expect((screen.getByTitle("Admin") as HTMLIFrameElement).src).toBe(
			adminSignIn("/_emdash/admin"),
		);
	});

	it("keeps the saved preview visible while its editor wakes", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(
			<Panel url={url} cmsReady buildComplete previewRestarting reopenState="waking" />,
		);

		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(frame.src).toBe(url);
		expect(screen.getByText("Waking editor…")).toBeTruthy();
		expect(screen.getByRole("status").textContent).toContain("Opening your site");
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: new URL(url).origin,
					source: frame.contentWindow,
					data: { source: "emdash-preview", type: "state", path: "/", title: "Site" },
				}),
			);
		});
		expect(screen.queryByText("Opening your site")).toBeNull();
		expect(screen.getByRole("status").textContent).toBe("Waking editor");
		const admin = screen.getByRole("tab", { name: "Admin" });
		expect(admin.getAttribute("aria-disabled")).toBe("true");
		await user.click(admin);
		expect(screen.getByRole("tab", { name: "Site" }).getAttribute("aria-selected")).toBe("true");

		rerender(<Panel url={url} cmsReady buildComplete reopenState="ready" />);
		expect(screen.getByTitle("Site preview")).toBe(frame);
		expect(screen.getByText("/")).toBeTruthy();
		expect(admin.getAttribute("aria-disabled")).toBeNull();
	});

	it("fills the saved site's frame while it wakes, then reveals a validated cached page", () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		render(<Panel url={url} cmsReady buildComplete reopenState="waking" />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(screen.getByRole("status").textContent).toContain("Opening your site");
		act(() => frame.dispatchEvent(new Event("load")));
		expect(screen.getByText("Opening your site")).toBeTruthy();

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: new URL(url).origin,
					source: frame.contentWindow,
					data: { source: "emdash-preview", type: "state", path: "/work", title: "Work" },
				}),
			);
		});
		expect(screen.queryByText("Opening your site")).toBeNull();
		expect(screen.queryByText("Saved preview")).toBeNull();
		// Its links and forms would fail while the editor is down.
		expect(frame.closest("[inert]")).toBeTruthy();
	});

	it("shows an in-frame recovery failure with a working retry", async () => {
		const user = userEvent.setup();
		const retry = vi.fn();
		const { rerender } = render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-token.example.test/"
				cmsReady
				buildComplete
				reopenState="failed"
				onRetryRecovery={retry}
			/>,
		);
		expect(screen.getByRole("alert").textContent).toContain("Couldn't restore this saved site");
		expect(screen.queryByRole("link", { name: "Open in a new tab" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Retry" }));
		expect(retry).toHaveBeenCalledOnce();
		rerender(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-token.example.test/"
				liveUrl="https://live.example.test/"
				cmsReady
				buildComplete
				reopenState="failed"
				onRetryRecovery={retry}
			/>,
		);
		await chooseTarget(user, "Live");
		expect(screen.getByRole("tab", { name: "Admin" }).getAttribute("aria-disabled")).toBe("true");
		expect(screen.getByTitle("Site preview")).toBeTruthy();
	});

	it("replaces an unbridged draft load with an error screen and reload action", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		act(() => frame.dispatchEvent(new Event("load")));
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(screen.getByRole("alert").textContent).toContain("Preview couldn't load");
		expect(drawnScene()).toBe("error");
		act(() =>
			within(screen.getByRole("alert")).getByRole("button", { name: "Reload preview" }).click(),
		);
		expect(screen.getByText("Opening your site")).toBeTruthy();
		vi.useRealTimers();
	});

	it("loads a failed page with a fragment again in a new frame, keeping its route", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		rememberPath(url, "/#contact");
		const inserted = watchSiteFrameInsertions();
		render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(frame.src).toBe(`${url}#contact`);
		// The editor answered while it was starting: a plain page, no bridge.
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(screen.getByRole("alert").textContent).toContain("Preview couldn't load");

		// Setting the URL the failed page already has would only scroll it.
		const setSrc = vi.spyOn(frame, "src", "set");
		act(() =>
			within(screen.getByRole("alert")).getByRole("button", { name: "Reload preview" }).click(),
		);
		const next = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(next).not.toBe(frame);
		expect(frame.isConnected).toBe(false);
		expect(setSrc).not.toHaveBeenCalled();
		// The first load kept the first frame; the new frame carries the route as it is inserted.
		expect(inserted).toEqual([null, `${url}#contact`]);
		expect(screen.getByText("Opening your site")).toBeTruthy();

		loaded(next);
		report(next, url, "/#contact");
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByRole("status")).toBeNull();
		expect(
			screen.getByRole("combobox", { name: "Choose page, current page /#contact" }),
		).toBeTruthy();
		expect(isDisabled(screen.getByRole("button", { name: "Back" }))).toBe(true);
		vi.useRealTimers();
	});

	it("loads a failed page with a fragment again when the agent reloads the draft", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		rememberPath(url, "/#contact");
		const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(screen.getByRole("alert")).toBeTruthy();
		const setSrc = vi.spyOn(frame, "src", "set");

		rerender(<Panel url={url} cmsReady buildComplete reloadKey={1} />);
		await act(async () => vi.advanceTimersByTimeAsync(250));
		const next = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(next).not.toBe(frame);
		expect(setSrc).not.toHaveBeenCalled();
		expect(next.getAttribute("src")).toBe(`${url}#contact`);
		expect(screen.getByText("Opening your site")).toBeTruthy();
		vi.useRealTimers();
	});

	it("ignores what the frame being replaced does before the new frame is in", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		rememberPath(url, "/#contact");
		const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		rerender(<Panel url={url} cmsReady buildComplete reloadKey={1} />);

		// The agent's reload runs from a timer, so React swaps the frame in a later task.
		const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
		const actEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
		environment.IS_REACT_ACT_ENVIRONMENT = false;
		try {
			vi.advanceTimersToNextTimer();
			expect(screen.getByTitle("Site preview")).toBe(frame);
			frame.dispatchEvent(new Event("load"));
			report(frame, url, "/#contact");
		} finally {
			environment.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
		}
		await act(async () => vi.advanceTimersByTimeAsync(0));
		const next = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(next).not.toBe(frame);
		// Still waiting for the new frame's page, not ready on the old frame's word or failed on its load.
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		expect(screen.getByText("Opening your site")).toBeTruthy();
		loaded(next);
		report(next, url, "/#contact");
		expect(screen.queryByText("Opening your site")).toBeNull();
		vi.useRealTimers();
	});

	it("starts a frame that comes back blank, not on a page a replaced frame opened", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		rememberPath(url, "/#contact");
		const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
		loaded(screen.getByTitle("Site preview") as HTMLIFrameElement);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		act(() =>
			within(screen.getByRole("alert")).getByRole("button", { name: "Reload preview" }).click(),
		);
		expect(screen.getByTitle("Site preview").getAttribute("src")).toBe(`${url}#contact`);

		rerender(<Panel cmsReady buildComplete />);
		expect(screen.queryByTitle("Site preview")).toBeNull();
		// Paused, the frame that comes back must load nothing until the editor resumes.
		rerender(<Panel url={url} cmsReady buildComplete paused />);
		expect(screen.getByTitle("Site preview").getAttribute("src")).toBeNull();
		vi.useRealTimers();
	});

	it.each([
		["a new fragment", "/#about", "#about"],
		["a page without one", "/", ""],
	])(
		"sends a step back to %s, asked for while a new frame is on its way, to the new frame",
		async (_, previous, hash) => {
			vi.useFakeTimers();
			const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
			rememberPath(url, previous);
			const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
			const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
			loaded(frame);
			report(frame, url, previous);
			report(frame, url, "/#contact");
			// The page is leaving and has not loaded its successor, so the agent's reload loads it again.
			report(frame, url, "/#contact", { type: "navigating" });
			rerender(<Panel url={url} cmsReady buildComplete reloadKey={1} />);

			const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
			const actEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
			environment.IS_REACT_ACT_ENVIRONMENT = false;
			try {
				vi.advanceTimersToNextTimer();
				expect(screen.getByTitle("Site preview")).toBe(frame);
				screen.getByRole("button", { name: "Back" }).click();
			} finally {
				environment.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
			}
			await act(async () => vi.advanceTimersByTimeAsync(0));
			const next = screen.getByTitle("Site preview") as HTMLIFrameElement;
			expect(next).not.toBe(frame);
			expect(next.getAttribute("src")).toBe(`${url}${hash}`);
			expect(
				screen.getByRole("combobox", { name: `Choose page, current page ${previous}` }),
			).toBeTruthy();
			vi.useRealTimers();
		},
	);

	it("opens a remembered route with a fragment in its first frame, and again on resume", async () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		rememberPath(url, "/#contact");
		const inserted = watchSiteFrameInsertions();
		const { rerender } = render(<Panel url={url} cmsReady buildComplete paused />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady buildComplete />);
		// A frame unloaded for a pause shows no page of the site, so setting its src loads.
		expect(screen.getByTitle("Site preview")).toBe(frame);
		expect(frame.src).toBe(`${url}#contact`);
		loaded(frame);
		report(frame, url, "/#contact");
		rerender(<Panel url={url} cmsReady buildComplete paused />);
		expect(frame.src).toBe("about:blank");
		rerender(<Panel url={url} cmsReady buildComplete />);
		expect(screen.getByTitle("Site preview")).toBe(frame);
		expect(frame.src).toBe(`${url}#contact`);
		expect(inserted).toEqual([null]);
	});

	it("says the editor is waking, not that the preview failed, while it restarts", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		// The preview's "starting" answer carries no bridge, and a load can hang past its timeout.
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(25_000));

		expect(screen.queryByRole("alert")).toBeNull();
		const status = screen.getByRole("status");
		expect(status.textContent).toContain("Waking the editor");
		expect(status.textContent).toContain("Your site opens as soon as the editor is ready.");
		// Reloading cannot help until the editor is back.
		expect(within(status).queryByRole("button")).toBeNull();
		expect(drawnScene()).toBe("opening");
		expect(screen.getByText("Waking editor…")).toBeTruthy();
		vi.useRealTimers();
	});

	it("covers a draft page that fails while the editor restarts during the first build", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady previewRestarting />);
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(screen.getByRole("status").textContent).toContain("Waking the editor");
		vi.useRealTimers();
	});

	it("keeps a shown page on screen, holding still, while the editor restarts", () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/work", { title: "Work" });

		rerender(<Panel url={url} cmsReady buildComplete previewRestarting />);
		// The address bar says the editor is waking; nothing covers the site itself.
		expect(screen.getByText("Waking editor…")).toBeTruthy();
		expect(screen.queryByText("Waking the editor")).toBeNull();
		expect(screen.queryByText("Saved preview")).toBeNull();
		expect(frame.closest("[inert]")).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();

		rerender(<Panel url={url} cmsReady buildComplete />);
		expect(frame.closest("[inert]")).toBeNull();
	});

	it("keeps a page shown during the first build on screen while the editor restarts", () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/", { title: "Home" });
		rerender(<Panel url={url} cmsReady previewRestarting />);
		expect(screen.queryByText("Waking the editor")).toBeNull();
		expect(frame.closest("[inert]")).toBeTruthy();
	});

	it("leaves the live site alone while the editor restarts", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const liveUrl = "https://site.workers.dev/";
		const { rerender } = render(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete />);
		await chooseTarget(user, "Live");
		rerender(<Panel url={url} liveUrl={liveUrl} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		expect(screen.queryByText("Waking the editor")).toBeNull();
		expect(screen.queryByText("Waking editor…")).toBeNull();
		expect(frame.closest("[inert]")).toBeNull();
	});

	it("shows a full build queue rather than a waking editor on the Site", () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		render(<Panel url={url} cmsReady buildComplete previewRestarting slotWait={{ ahead: 1 }} />);
		const status = screen.getByRole("status");
		expect(status.textContent).toContain("Waiting for a free build slot");
		expect(status.textContent).toContain("1 site ahead of yours.");
		expect(drawnScene()).toBe("queued");
	});

	it("loads a draft page that failed while the editor restarted once it is back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		const setSrc = vi.spyOn(frame, "src", "set");

		// The editor is back, but its reload broadcast was lost (a dropped socket, say).
		rerender(<Panel url={url} cmsReady buildComplete />);
		// Not the failed page's error screen, even before the retry starts.
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("status").textContent).toContain("Opening your site");
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(url);
		expect(screen.queryByRole("alert")).toBeNull();
		vi.useRealTimers();
	});

	it("loads a page with a fragment that failed while the editor restarted once it is back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		rememberPath(url, "/#contact");
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		const setSrc = vi.spyOn(frame, "src", "set");

		rerender(<Panel url={url} cmsReady buildComplete />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		const next = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(next).not.toBe(frame);
		expect(setSrc).not.toHaveBeenCalled();
		expect(next.getAttribute("src")).toBe(`${url}#contact`);
		expect(screen.getByRole("status").textContent).toContain("Opening your site");

		loaded(next);
		report(next, url, "/#contact");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(
			screen.getByRole("combobox", { name: "Choose page, current page /#contact" }),
		).toBeTruthy();
		vi.useRealTimers();
	});

	it("retries a draft page still checking for its bridge when the editor comes back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		const setSrc = vi.spyOn(frame, "src", "set");
		rerender(<Panel url={url} cmsReady buildComplete />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(url);
		vi.useRealTimers();
	});

	it("shows no error when the editor comes back late in a draft page's bridge grace", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(400));
		const setSrc = vi.spyOn(frame, "src", "set");
		rerender(<Panel url={url} cmsReady buildComplete />);
		await act(async () => vi.advanceTimersByTimeAsync(220));
		expect(screen.queryByRole("alert")).toBeNull();
		await act(async () => vi.advanceTimersByTimeAsync(100));
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(url);
		vi.useRealTimers();
	});

	it("tries once more when a page asked for while the editor was down fails after it is back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(
			<Panel url={url} cmsReady buildComplete previewRestarting paused />,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const setSrc = vi.spyOn(frame, "src", "set");
		// Resuming loads the page at once, while the editor is still starting.
		rerender(<Panel url={url} cmsReady buildComplete previewRestarting />);
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(url);
		rerender(<Panel url={url} cmsReady buildComplete />);
		// Its "starting" answer arrives after the editor is back.
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(700));
		expect(screen.queryByRole("alert")).toBeNull();
		await act(async () => vi.advanceTimersByTimeAsync(300));
		expect(setSrc).toHaveBeenCalledTimes(2);

		// Once only: a page that fails again with the editor up is an error.
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(screen.getByRole("alert").textContent).toContain("Preview couldn't load");
		expect(setSrc).toHaveBeenCalledTimes(2);
		vi.useRealTimers();
	});

	it("retries an Admin page still in its bridge grace when the editor comes back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady previewRestarting />);
		loaded(admin);
		await act(async () => vi.advanceTimersByTimeAsync(400));
		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady />);
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(adminSignIn("/_emdash/admin"));
		await act(async () => vi.advanceTimersByTimeAsync(300));
		expect(screen.queryByRole("alert")).toBeNull();
		vi.useRealTimers();
	});

	it("retries once a page asked for while the editor was down that never answers before the timeout", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(
			<Panel url={url} cmsReady buildComplete previewRestarting paused />,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady buildComplete previewRestarting />);
		rerender(<Panel url={url} cmsReady buildComplete />);
		const setSrc = vi.spyOn(frame, "src", "set");
		await act(async () => vi.advanceTimersByTimeAsync(20_000));
		await act(async () => vi.advanceTimersByTimeAsync(300));
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(url);
		expect(screen.queryByRole("alert")).toBeNull();
		vi.useRealTimers();
	});

	it("does not reload a draft page a navigation started while the editor was down kept", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/", { title: "Home", doc: "home" });
		// A download link, or a "Leave site?" prompt the user cancels: the page stays.
		report(frame, url, "/", { type: "navigating", doc: "home" });
		rerender(<Panel url={url} cmsReady buildComplete />);
		const setSrc = vi.spyOn(frame, "src", "set");
		await act(async () => vi.advanceTimersByTimeAsync(20_000));
		await act(async () => vi.advanceTimersByTimeAsync(300));
		expect(setSrc).not.toHaveBeenCalled();
		vi.useRealTimers();
	});

	it("does not retry a page asked for during a restore that then failed", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(
			<Panel url={url} cmsReady buildComplete reopenState="waking" paused />,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady buildComplete reopenState="waking" />);
		rerender(<Panel url={url} cmsReady buildComplete reopenState="failed" />);
		const setSrc = vi.spyOn(frame, "src", "set");
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(700));
		await act(async () => vi.advanceTimersByTimeAsync(300));
		expect(setSrc).not.toHaveBeenCalled();
		vi.useRealTimers();
	});

	it("retries a saved page whose reload went out while the editor was down", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/", { title: "Home" });
		rerender(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
		rerender(<Panel url={url} cmsReady buildComplete previewRestarting reloadKey={1} />);
		await act(async () => vi.advanceTimersByTimeAsync(300));
		expect(postMessage).toHaveBeenCalledOnce();

		rerender(<Panel url={url} cmsReady buildComplete reloadKey={1} />);
		const setSrc = vi.spyOn(frame, "src", "set");
		// The reload's "starting" answer lands after the editor is back.
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(700));
		await act(async () => vi.advanceTimersByTimeAsync(300));
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(url);
		expect(screen.queryByRole("alert")).toBeNull();
		vi.useRealTimers();
	});

	it("leaves a working Admin page a cancelled navigation kept when the editor restarts", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin/settings/backups", { doc: "app" });
		// A "Leave site?" prompt the user cancels: the page, and its unsaved edits, stay.
		report(admin, url, "/_emdash/admin/settings/backups", { type: "navigating", doc: "app" });
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady previewRestarting />);
		rerender(<Panel url={url} cmsReady />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc).not.toHaveBeenCalled();
		vi.useRealTimers();
	});

	it("does not sign a paused Admin in again when an answer from before the pause fails", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady previewRestarting paused />);
		rerender(<Panel url={url} cmsReady previewRestarting />);
		rerender(<Panel url={url} cmsReady />);
		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady paused />);
		loaded(admin);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc.mock.calls).toEqual([["about:blank"]]);
		vi.useRealTimers();
	});

	it("retries Admin when the page it replaced reports leaving after the editor is back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin", { doc: "home" });
		rerender(<Panel url={url} cmsReady previewRestarting paused />);
		rerender(<Panel url={url} cmsReady previewRestarting />);
		rerender(<Panel url={url} cmsReady />);
		report(admin, url, "/_emdash/admin", { type: "navigating", doc: "home" });
		const setSrc = vi.spyOn(admin, "src", "set");
		loaded(admin);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(adminSignIn("/_emdash/admin"));
		expect(screen.queryByRole("alert")).toBeNull();
		vi.useRealTimers();
	});

	it("loads a failed draft page once when the editor's reload broadcast follows its return", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		const setSrc = vi.spyOn(frame, "src", "set");

		rerender(<Panel url={url} cmsReady buildComplete />);
		await act(async () => vi.advanceTimersByTimeAsync(50));
		rerender(<Panel url={url} cmsReady buildComplete reloadKey={1} />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(url);
		vi.useRealTimers();
	});

	it("does not load a reopened page again that the editor's reload is already refreshing", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete reopenState="waking" />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/", { title: "Home" });
		const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
		const setSrc = vi.spyOn(frame, "src", "set");

		// The restore broadcasts its reload, then finishes connecting the CMS before it returns.
		rerender(<Panel url={url} cmsReady buildComplete reopenState="waking" reloadKey={1} />);
		await act(async () => vi.advanceTimersByTimeAsync(400));
		expect(postMessage).toHaveBeenCalledOnce();
		rerender(<Panel url={url} cmsReady buildComplete reopenState="ready" reloadKey={1} />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(postMessage).toHaveBeenCalledOnce();
		expect(setSrc).not.toHaveBeenCalled();
		vi.useRealTimers();
	});

	it("does not load a draft page the editor paused just after coming back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		const setSrc = vi.spyOn(frame, "src", "set");
		rerender(<Panel url={url} cmsReady buildComplete />);
		rerender(<Panel url={url} cmsReady buildComplete paused />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc.mock.calls).toEqual([["about:blank"]]);
		vi.useRealTimers();
	});

	it("leaves a shown draft page alone when the editor comes back", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete previewRestarting />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/", { title: "Home" });
		const setSrc = vi.spyOn(frame, "src", "set");
		rerender(<Panel url={url} cmsReady buildComplete />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc).not.toHaveBeenCalled();
		vi.useRealTimers();
	});

	it("does not retry the draft when waking ends in a failed restore", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete reopenState="waking" />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		const setSrc = vi.spyOn(frame, "src", "set");
		rerender(<Panel url={url} cmsReady buildComplete reopenState="failed" />);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		expect(setSrc).not.toHaveBeenCalled();
		expect(screen.getByRole("alert").textContent).toContain("Couldn't restore this saved site");
		vi.useRealTimers();
	});

	it("replaces an Admin page without the bridge with an error screen and a retry", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		// The browser's own error page, or a response that is not an Admin page.
		loaded(admin);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("Admin couldn't load");
		expect(alert.textContent).toContain("Something stopped it from opening.");
		expect(drawnScene()).toBe("error");
		expect(screen.getByRole("combobox", { name: /Admin unavailable/ })).toBeTruthy();

		const setSrc = vi.spyOn(admin, "src", "set");
		act(() => within(alert).getByRole("button", { name: "Try again" }).click());
		expect(setSrc).toHaveBeenCalledWith(adminSignIn("/_emdash/admin"));
		expect(screen.queryByRole("alert")).toBeNull();
		vi.useRealTimers();
	});

	it("covers a failed Admin page while the editor restarts, then tries again once", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady previewRestarting />);
		loaded(admin);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		// Not the browser's error page, and not an error either: the editor is coming back.
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("status").textContent).toContain("Waking the editor");
		expect(drawnScene()).toBe("opening");

		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady />);
		expect(setSrc).toHaveBeenCalledOnce();
		expect(setSrc).toHaveBeenCalledWith(adminSignIn("/_emdash/admin"));
		rerender(<Panel url={url} cmsReady previewRestarting={false} />);
		expect(setSrc).toHaveBeenCalledOnce();
		vi.useRealTimers();
	});

	it("retries a failed sign-in once the editor wakes, but not a failed restore", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady reopenState="waking" />);
		loaded(admin);
		report(admin, url, "/_emdash/admin/login", { doc: "login" });
		loaded(admin);
		report(admin, url, "/_emdash/admin/login", { doc: "login-2" });
		expect(screen.getByRole("status").textContent).toContain("Waking the editor");

		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady reopenState="failed" />);
		expect(setSrc).not.toHaveBeenCalled();
		rerender(<Panel url={url} cmsReady reopenState="waking" />);
		rerender(<Panel url={url} cmsReady reopenState="ready" />);
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(adminSignIn("/_emdash/admin"));
		vi.useRealTimers();
	});

	it("shows a full build queue rather than a waking editor on Admin", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		rerender(<Panel url={url} cmsReady reopenState="waking" slotWait={{ ahead: 2 }} />);
		const status = screen.getByRole("status");
		expect(status.textContent).toContain("Waiting for a free build slot");
		expect(status.textContent).toContain("2 sites ahead of yours.");
		expect(drawnScene()).toBe("queued");
		vi.useRealTimers();
	});

	it("leaves a working Admin alone while and after its editor restarts", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin", { doc: "home" });
		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady previewRestarting />);
		const adminPanel = admin.closest<HTMLElement>('[role="tabpanel"]')!;
		expect(within(adminPanel).queryByText("Waking the editor")).toBeNull();
		rerender(<Panel url={url} cmsReady />);
		expect(setSrc).not.toHaveBeenCalled();
	});

	it("does not retry a paused Admin when its editor stops waking", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady previewRestarting />);
		loaded(admin);
		await act(async () => vi.advanceTimersByTimeAsync(1000));
		rerender(<Panel url={url} cmsReady previewRestarting paused />);
		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady paused />);
		expect(setSrc).not.toHaveBeenCalled();
		expect(admin.src).toBe("about:blank");
		vi.useRealTimers();
	});

	it("leaves a working Admin usable when a navigation keeps its page", async () => {
		vi.useFakeTimers();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin/settings/backups", { doc: "app" });
		// A download link, or a "Leave site?" prompt the user cancels: the page stays.
		report(admin, url, "/_emdash/admin/settings/backups", { type: "navigating", doc: "app" });
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		expect(screen.queryByRole("alert")).toBeNull();
		vi.useRealTimers();
	});

	it("offers the restore's retry on an open Admin when the saved site can't be restored", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const retry = vi.fn();
		const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		rerender(
			<Panel url={url} cmsReady buildComplete reopenState="failed" onRetryRecovery={retry} />,
		);
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("Couldn't restore this saved site");
		await user.click(within(alert).getByRole("button", { name: "Retry" }));
		expect(retry).toHaveBeenCalledOnce();
	});

	it("keeps Admin disabled until CMS setup, then switches between their frames", async () => {
		const user = userEvent.setup();
		const { rerender } = render(<Panel url="https://example.test/" />);
		const admin = screen.getByRole("tab", { name: "Admin" });
		expect(admin.hasAttribute("disabled")).toBe(false);
		expect(admin.getAttribute("aria-disabled")).toBe("true");
		expect(admin.getAttribute("aria-selected")).toBe("false");
		await user.click(admin);
		expect(screen.getByRole("tab", { name: "Site" }).getAttribute("aria-selected")).toBe("true");

		rerender(<Panel url="https://example.test/" cmsReady />);
		expect(admin.getAttribute("aria-disabled")).toBeNull();
		await user.click(admin);
		expect(admin.getAttribute("aria-selected")).toBe("true");
		expect(screen.getByTitle("Admin")).toBeTruthy();

		await user.click(screen.getByRole("tab", { name: "Site" }));
		expect(screen.getByTitle("Site preview")).toBeTruthy();
	});

	it("carries the validated Builder return marker on the editor login request", async () => {
		window.history.replaceState(null, "", "/s/11111111-1111-4111-8111-111111111111");
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-token.build.emdashcms.com/";
		render(<Panel url={url} cmsReady buildComplete />);
		report(screen.getByTitle("Site preview") as HTMLIFrameElement, url, "/");
		const { action, path } = editRedirect((await editItem(user))?.href ?? null);
		expect(action).toBe(ADMIN_ACTION);
		expect(new URL(path!, url).searchParams.get("__emdash_build_return")).toBe(PROJECT_PATH);
	});

	it("opens quick-tunnel Admin in a top-level tab", async () => {
		const user = userEvent.setup();
		const open = vi.spyOn(window, "open").mockImplementation(() => null);
		const url = "https://branch-preview.trycloudflare.com/";
		render(<Panel url={url} cmsReady />);

		await user.click(screen.getByRole("tab", { name: "Admin" }));

		expect(open).toHaveBeenCalledWith(
			`${url}_emdash/api/auth/dev-bypass?redirect=/_emdash/admin`,
			"_blank",
			"noopener,noreferrer",
		);
		expect(screen.getByRole("tab", { name: "Site" }).getAttribute("aria-selected")).toBe("true");
		open.mockRestore();
	});

	it("keeps unavailable Admin reachable by arrow keys without selecting it", async () => {
		const user = userEvent.setup();
		render(<Panel url="https://example.test/" />);
		const site = screen.getByRole("tab", { name: "Site" });
		const admin = screen.getByRole("tab", { name: "Admin" });

		site.focus();
		await user.keyboard("{ArrowRight}");
		expect(document.activeElement).toBe(admin);
		expect(admin.getAttribute("aria-disabled")).toBe("true");
		await user.keyboard("{Enter}");
		expect(site.getAttribute("aria-selected")).toBe("true");
	});

	it("keeps one focused view action while its compact meaning changes", async () => {
		const user = userEvent.setup();
		const onToggleExpanded = vi.fn();
		const onCollapse = vi.fn();
		const { rerender } = render(
			<Panel onToggleExpanded={onToggleExpanded} onCollapse={onCollapse} />,
		);
		const action = screen.getByRole("button", { name: "Expand preview" });

		rerender(<Panel compact onToggleExpanded={onToggleExpanded} onCollapse={onCollapse} />);
		expect(screen.getByRole("button", { name: "Close preview" })).toBe(action);
		await user.click(action);
		expect(onCollapse).toHaveBeenCalledTimes(1);

		rerender(<Panel onToggleExpanded={onToggleExpanded} onCollapse={onCollapse} />);
		expect(screen.getByRole("button", { name: "Expand preview" })).toBe(action);
		await user.click(action);
		expect(onToggleExpanded).toHaveBeenCalledTimes(1);
	});

	it("follows in-page navigation, keeps the route on reload, and lists page links", async () => {
		const user = userEvent.setup();
		const onPreviewPathChange = vi.fn();
		const { rerender } = render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				onPreviewPathChange={onPreviewPathChange}
			/>,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(frame.src).toBe("https://4321-11111111-1111-4111-8111-111111111111-t.example.test/");

		// Messages from other windows or origins are ignored.
		window.dispatchEvent(
			new MessageEvent("message", {
				origin: "https://evil.test",
				source: frame.contentWindow,
				data: { source: "emdash-preview", type: "state", path: "/evil", title: "" },
			}),
		);
		expect(screen.queryByText("/evil")).toBeNull();

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: "https://4321-11111111-1111-4111-8111-111111111111-t.example.test",
					source: frame.contentWindow,
					data: {
						source: "emdash-preview",
						type: "state",
						path: "/about#team",
						title: "About",
						snapshot: "cached",
						links: [
							{ path: "/", label: "Home" },
							{ path: "/contact", label: "Contact" },
						],
					},
				}),
			);
		});
		expect(screen.getByText("/about#team")).toBeTruthy();
		expect(onPreviewPathChange).toHaveBeenLastCalledWith("/about");
		expect(screen.queryByRole("link", { name: "Open in a new tab" })).toBeNull();

		// An agent reload goes through the bridge and keeps the current route.
		const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
		rerender(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				reloadKey={1}
				onPreviewPathChange={onPreviewPathChange}
			/>,
		);
		await waitFor(() =>
			expect(postMessage).toHaveBeenCalledWith(
				{ source: "emdash-build", type: "command", command: "reload" },
				"https://4321-11111111-1111-4111-8111-111111111111-t.example.test",
			),
		);
		expect(frame.src).toBe("https://4321-11111111-1111-4111-8111-111111111111-t.example.test/");

		await user.click(screen.getByRole("combobox", { name: /Choose page/ }));
		const options = await screen.findAllByRole("option");
		expect(options.map((option) => option.textContent)).toEqual([
			"/Home",
			"/aboutAbout",
			"/contactContact",
		]);
		await user.click(screen.getByRole("option", { name: /contact/ }));
		expect(frame.src).toBe(
			"https://4321-11111111-1111-4111-8111-111111111111-t.example.test/contact",
		);
		expect(
			screen.getByRole("combobox", { name: "Choose page, current page /contact" }),
		).toBeTruthy();
	});

	it("single-flights manual refresh and stops spinning on a bridge report", async () => {
		const user = userEvent.setup();
		let finish: (value: { refreshed: boolean }) => void = () => {};
		const onRefreshRoute = vi.fn(
			() => new Promise<{ refreshed: boolean }>((resolve) => (finish = resolve)),
		);
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				onRefreshRoute={onRefreshRoute}
			/>,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const report = (path: string) =>
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", {
						origin: "https://4321-11111111-1111-4111-8111-111111111111-t.example.test",
						source: frame.contentWindow,
						data: { source: "emdash-preview", type: "state", path, title: "", snapshot: "live" },
					}),
				);
			});
		report("/work");
		const reload = screen.getByRole("button", { name: "Reload preview" });
		expect(reload.querySelector(".animate-spin")).toBeNull();

		const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
		await user.click(reload);
		await user.click(reload);
		expect(onRefreshRoute).toHaveBeenCalledTimes(1);
		expect(onRefreshRoute).toHaveBeenCalledWith("/work");
		expect(reload.querySelector(".animate-spin")).not.toBeNull();

		await act(async () => finish({ refreshed: true }));
		await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
		report("/work");
		expect(reload.querySelector(".animate-spin")).toBeNull();
	});

	it("retries a stale snapshot, then polls freshness and reloads once it lands", async () => {
		vi.useFakeTimers();
		try {
			const states: ("current" | "stale" | "missing")[] = ["stale", "current"];
			const onCheckRouteSnapshot = vi.fn(async () => states.shift() ?? "current");
			render(
				<Panel
					url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
					onCheckRouteSnapshot={onCheckRouteSnapshot}
				/>,
			);
			const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
			const report = (snapshot: string) =>
				act(() => {
					window.dispatchEvent(
						new MessageEvent("message", {
							origin: "https://4321-11111111-1111-4111-8111-111111111111-t.example.test",
							source: frame.contentWindow,
							data: { source: "emdash-preview", type: "state", path: "/work", title: "", snapshot },
						}),
					);
				});
			const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
			for (let attempt = 1; attempt <= 6; attempt++) {
				report("stale");
				act(() => vi.advanceTimersByTime(2500));
			}
			expect(postMessage).toHaveBeenCalledTimes(6);
			expect(onCheckRouteSnapshot).not.toHaveBeenCalled();

			// Retries exhausted: no more blind reloads, only cheap freshness polls.
			report("stale");
			await act(() => vi.advanceTimersByTimeAsync(3000));
			expect(onCheckRouteSnapshot).toHaveBeenCalledWith("/work");
			expect(postMessage).toHaveBeenCalledTimes(6);
			await act(() => vi.advanceTimersByTimeAsync(6000));
			expect(onCheckRouteSnapshot).toHaveBeenCalledTimes(2);
			expect(postMessage).toHaveBeenCalledTimes(7);

			// A fresh report stops everything.
			report("cached");
			await act(() => vi.advanceTimersByTimeAsync(30000));
			expect(postMessage).toHaveBeenCalledTimes(7);
			expect(onCheckRouteSnapshot).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves a saved page still while the editor wakes, then retries it once it is back", async () => {
		vi.useFakeTimers();
		try {
			const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
			const onCheckRouteSnapshot = vi.fn(async () => "stale" as const);
			const props = { url, cmsReady: true, buildComplete: true, onCheckRouteSnapshot };
			const { rerender } = render(<Panel {...props} previewRestarting />);
			const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
			loaded(frame);
			report(frame, url, "/work", { snapshot: "stale" });
			const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");

			// Reloading cannot freshen it while the editor is down; it would only flicker.
			await act(() => vi.advanceTimersByTimeAsync(60_000));
			expect(postMessage).not.toHaveBeenCalled();
			expect(onCheckRouteSnapshot).not.toHaveBeenCalled();
			expect(screen.queryByText("Waking the editor")).toBeNull();

			rerender(<Panel {...props} />);
			await act(() => vi.advanceTimersByTimeAsync(2500));
			expect(postMessage).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not retry a saved page into a frame unloaded for a pause", async () => {
		vi.useFakeTimers();
		try {
			const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
			const onCheckRouteSnapshot = vi.fn(async () => "current" as const);
			const props = { url, cmsReady: true, buildComplete: true, onCheckRouteSnapshot };
			const { rerender } = render(<Panel {...props} />);
			const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
			loaded(frame);
			report(frame, url, "/work", { snapshot: "stale" });
			const setSrc = vi.spyOn(frame, "src", "set");
			rerender(<Panel {...props} paused />);
			// The blank document the pause loaded.
			const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
			await act(() => vi.advanceTimersByTimeAsync(60_000));
			expect(setSrc.mock.calls).toEqual([["about:blank"]]);
			expect(postMessage).not.toHaveBeenCalled();
			expect(onCheckRouteSnapshot).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not retry a saved page while its restore has failed", async () => {
		vi.useFakeTimers();
		try {
			const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
			const onCheckRouteSnapshot = vi.fn(async () => "stale" as const);
			const props = { url, cmsReady: true, buildComplete: true, onCheckRouteSnapshot };
			const { rerender } = render(<Panel {...props} reopenState="waking" />);
			const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
			loaded(frame);
			report(frame, url, "/work", { snapshot: "stale" });
			const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
			rerender(<Panel {...props} reopenState="failed" />);
			await act(() => vi.advanceTimersByTimeAsync(60_000));
			expect(postMessage).not.toHaveBeenCalled();
			expect(onCheckRouteSnapshot).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not claim a route after unfollowable navigation on the live site", async () => {
		const user = userEvent.setup();
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				liveUrl="https://site.workers.dev/"
			/>,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		await chooseTarget(user, "Live");
		expect(frame.src).toBe("https://site.workers.dev/");
		act(() => frame.dispatchEvent(new Event("load")));
		expect(screen.getByRole("combobox", { name: "Choose page, current page /" })).toBeTruthy();

		// A second load the app did not start is in-page navigation it cannot see.
		act(() => frame.dispatchEvent(new Event("load")));
		expect(
			screen.getByRole("combobox", { name: "Choose page, current page Live site" }),
		).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Open in a new tab" })).toBeNull();
		expect(screen.getByRole("button", { name: "Reload preview" }).hasAttribute("disabled")).toBe(
			true,
		);
	});

	it("opens an address with a fragment in a new frame once the live site's page is unknown", async () => {
		const user = userEvent.setup();
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				liveUrl="https://site.workers.dev/"
			/>,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		await chooseTarget(user, "Live");
		act(() => frame.dispatchEvent(new Event("load")));
		// A link clicked inside the site: the frame may already show /menu, where #hours only scrolls.
		act(() => frame.dispatchEvent(new Event("load")));
		const setSrc = vi.spyOn(frame, "src", "set");
		await goTo(user, "/menu#hours");
		const next = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(next).not.toBe(frame);
		expect(setSrc).not.toHaveBeenCalled();
		expect(next.getAttribute("src")).toBe("https://site.workers.dev/menu#hours");
		act(() => next.dispatchEvent(new Event("load")));
		expect(
			screen.getByRole("combobox", { name: "Choose page, current page /menu#hours" }),
		).toBeTruthy();
	});

	it("leaves a live-site view alone when the agent reloads the draft", async () => {
		const user = userEvent.setup();
		const { rerender } = render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				liveUrl="https://site.workers.dev/"
			/>,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		await chooseTarget(user, "Live");
		const setSrc = vi.spyOn(frame, "src", "set");
		rerender(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				liveUrl="https://site.workers.dev/"
				reloadKey={1}
			/>,
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(setSrc).not.toHaveBeenCalled();
	});

	it("leaves Admin alone when the agent reloads the draft", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);

		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const frame = screen.getByTitle("Admin") as HTMLIFrameElement;
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					origin: new URL(url).origin,
					source: frame.contentWindow,
					data: {
						source: "emdash-preview",
						type: "state",
						path: "/_emdash/admin",
						title: "Admin",
					},
				}),
			);
		});
		const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");

		rerender(<Panel url={url} cmsReady reloadKey={1} />);
		await new Promise((resolve) => setTimeout(resolve, 300));

		expect(postMessage).not.toHaveBeenCalled();
	});

	it("does not impose a white background on the embedded site frame", () => {
		render(<Panel url="https://example.test/" />);
		const frame = screen.getByTitle("Site preview").parentElement;
		expect(frame?.classList.contains("bg-surface-raised")).toBe(true);
		expect(frame?.classList.contains("bg-white")).toBe(false);
	});

	it("steps back and forward through in-page and address navigation", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const back = screen.getByRole("button", { name: "Back" }) as HTMLButtonElement;
		const forward = screen.getByRole("button", { name: "Forward" }) as HTMLButtonElement;
		const address = () => screen.getByRole("combobox", { name: /Choose page/ });
		expect(back.disabled).toBe(true);
		expect(forward.disabled).toBe(true);

		report(frame, url, "/");
		report(frame, url, "/about");
		expect(back.disabled).toBe(false);
		await user.click(back);
		expect(frame.src).toBe(url);
		expect(address().getAttribute("aria-label")).toBe("Choose page, current page /");
		report(frame, url, "/");
		expect(forward.disabled).toBe(false);
		await user.click(forward);
		expect(frame.src).toBe(`${url}about`);
		report(frame, url, "/about");
		expect(forward.disabled).toBe(true);

		// An address navigation after going back drops the page ahead.
		await user.click(back);
		report(frame, url, "/");
		await user.click(address());
		await user.type(await screen.findByPlaceholderText("Search pages or type a path"), "/contact");
		await user.click(await screen.findByRole("option", { name: /Go to \/contact/ }));
		expect(frame.src).toBe(`${url}contact`);
		report(frame, url, "/contact");
		expect(forward.disabled).toBe(true);
		await user.click(back);
		expect(frame.src).toBe(url);
		report(frame, url, "/");
		await user.click(back);
		expect(frame.src).toBe(url);
		expect(back.disabled).toBe(true);
	});

	it("ignores late reports from the page being left and records replaceState in place", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const back = screen.getByRole("button", { name: "Back" }) as HTMLButtonElement;
		const forward = screen.getByRole("button", { name: "Forward" }) as HTMLButtonElement;
		const address = () => screen.getByRole("combobox", { name: /Choose page/ });

		report(frame, url, "/", { doc: "one" });
		report(frame, url, "/menu", { doc: "one" });
		report(frame, url, "/menu?sort=new", { doc: "one", replace: true });
		await user.click(back);
		expect(frame.src).toBe(url);
		report(frame, url, "/menu?sort=old", { doc: "one" });
		expect(address().getAttribute("aria-label")).toBe("Choose page, current page /");
		report(frame, url, "/", { doc: "two" });
		expect(back.disabled).toBe(true);
		await user.click(forward);
		expect(frame.src).toBe(`${url}menu?sort=new`);
	});

	it("ignores the page being left even after a load event", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const address = () => screen.getByRole("combobox", { name: /Choose page/ });
		report(frame, url, "/", { doc: "one" });
		report(frame, url, "/menu", { doc: "one" });
		await goTo(user, "/about");
		// The page being left can finish loading, and report, after the app navigates away.
		act(() => frame.dispatchEvent(new Event("load")));
		report(frame, url, "/menu", { doc: "one" });
		expect(address().getAttribute("aria-label")).toBe("Choose page, current page /about");
		report(frame, url, "/about", { doc: "two" });
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(frame.src).toBe(`${url}menu`);
	});

	it("treats a fragment change on the live site as the same page", async () => {
		const user = userEvent.setup();
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				liveUrl="https://site.example.workers.dev/"
			/>,
		);
		await chooseTarget(user, "Live");
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const address = () => screen.getByRole("combobox", { name: /Choose page/ });
		act(() => frame.dispatchEvent(new Event("load")));
		await goTo(user, "/menu");
		act(() => frame.dispatchEvent(new Event("load")));
		await goTo(user, "/menu#hours");
		expect(frame.src).toBe("https://site.example.workers.dev/menu#hours");
		expect(address().getAttribute("aria-label")).toBe("Choose page, current page /menu#hours");
		// No load follows a fragment change, so the next load is a link clicked inside the site.
		act(() => frame.dispatchEvent(new Event("load")));
		expect(address().getAttribute("aria-label")).toBe("Choose page, current page Live site");
	});

	it("reloads the page it shows when asked for the same address with a fragment", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/");

		// A new fragment only scrolls the page it shows.
		await goTo(user, "/#contact");
		expect(screen.getByTitle("Site preview")).toBe(frame);
		expect(frame.src).toBe(`${url}#contact`);
		report(frame, url, "/#contact");

		// The same address again would only scroll too, so a new frame loads it.
		await goTo(user, "/#contact");
		const next = screen.getByTitle("Site preview") as HTMLIFrameElement;
		expect(next).not.toBe(frame);
		expect(next.getAttribute("src")).toBe(`${url}#contact`);
		loaded(next);
		report(next, url, "/#contact");
		expect(
			screen.getByRole("combobox", { name: "Choose page, current page /#contact" }),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(next.src).toBe(url);
	});

	it("shows non-ASCII addresses decoded and finds them by their decoded name", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		report(frame, url, "/men%C3%BC/fr%C3%BChst%C3%BCck", { title: "Frühstück" });
		const address = screen.getByRole("combobox", { name: /Choose page/ });
		expect(address.getAttribute("aria-label")).toBe("Choose page, current page /menü/frühstück");
		await user.click(address);
		await user.type(await screen.findByPlaceholderText("Search pages or type a path"), "früh");
		expect(await screen.findByRole("option", { name: /^\/menü\/frühstück/ })).toBeTruthy();
	});

	it("offers Open in new tab only where a top-level visit works", async () => {
		window.history.replaceState(null, "", PROJECT_PATH);
		const user = userEvent.setup();
		const actions = async () => {
			await user.click(screen.getByRole("button", { name: "More actions" }));
			const menu = await screen.findByRole("menu");
			const names = within(menu)
				.getAllByRole("menuitem")
				.map((item) => item.textContent);
			await user.keyboard("{Escape}");
			await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
			return names;
		};
		const { unmount } = render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				liveUrl="https://site.example.workers.dev/"
				cmsReady
				buildComplete
			/>,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		report(frame, "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/", "/");
		expect(await actions()).toEqual(["Edit this page"]);
		await chooseTarget(user, "Live");
		expect(await actions()).toEqual(["Open in new tab"]);
		unmount();

		render(<Panel url="https://quiet-river.trycloudflare.com/" />);
		expect(await actions()).toEqual(["Open in new tab"]);
	});

	it("keeps Admin's frame and page while switching between Site and Admin", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		const site = screen.getByTitle("Site preview") as HTMLIFrameElement;

		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
		report(admin, url, "/_emdash/admin");
		report(admin, url, "/_emdash/admin/content/posts");
		expect(
			screen.getByRole("combobox", {
				name: "Choose page, current page /_emdash/admin/content/posts",
			}),
		).toBeTruthy();

		const setAdminSrc = vi.spyOn(admin, "src", "set");
		await user.click(screen.getByRole("tab", { name: "Site" }));
		expect(admin.closest("[hidden]")).toBeTruthy();
		expect(site.closest("[hidden]")).toBeNull();
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		expect(screen.getByTitle("Admin")).toBe(admin);
		expect(screen.getByTitle("Site preview")).toBe(site);
		expect(setAdminSrc).not.toHaveBeenCalled();
		expect(
			screen.getByRole("combobox", {
				name: "Choose page, current page /_emdash/admin/content/posts",
			}),
		).toBeTruthy();

		// Stepping back signs in again, so a lapsed session cannot strand it on a login.
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
	});

	it("signs Admin in again on every reload, including after the editor resumes", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		report(admin, url, "/_emdash/admin");
		report(admin, url, "/_emdash/admin/content/posts?status=draft");
		const postMessage = vi.spyOn(admin.contentWindow!, "postMessage");
		const signedIn = adminSignIn("/_emdash/admin/content/posts?status=draft");

		await user.click(screen.getByRole("button", { name: "Reload preview" }));
		// Not an in-page reload, which would keep a lapsed session.
		expect(postMessage).not.toHaveBeenCalled();
		expect(admin.src).toBe(signedIn);

		report(admin, url, "/_emdash/admin/content/posts?status=draft");
		rerender(<Panel url={url} cmsReady paused />);
		expect(admin.src).toBe("about:blank");
		rerender(<Panel url={url} cmsReady />);
		expect(admin.src).toBe(signedIn);
	});

	it("signs in again by itself when Admin lands on EmDash's login page", async () => {
		vi.useFakeTimers({ toFake: ["performance"] });
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin/media", { doc: "media" });

		// The session lapsed: EmDash sent the frame to its login page.
		report(admin, url, "/_emdash/admin/login?redirect=%2F_emdash%2Fadmin%2Fmedia", {
			doc: "login",
		});
		expect(admin.src).toBe(adminSignIn("/_emdash/admin/media"));
		const setSrc = vi.spyOn(admin, "src", "set");
		// The same login page reports again before it is replaced; that is not a second failure.
		report(admin, url, "/_emdash/admin/login?redirect=%2F_emdash%2Fadmin%2Fmedia", {
			doc: "login",
		});
		expect(setSrc).not.toHaveBeenCalled();
		loaded(admin);
		report(admin, url, "/_emdash/admin/media", { doc: "media-2" });
		expect(currentAdminPage()).toBe("/_emdash/admin/media");

		// Back on the login page straight after: signing in did not hold, and another try would loop.
		report(admin, url, "/_emdash/admin/login?redirect=%2F_emdash%2Fadmin%2Fmedia", {
			doc: "login-2",
		});
		expect(setSrc).not.toHaveBeenCalled();

		// After a while it tries again.
		vi.advanceTimersByTime(15_000);
		report(admin, url, "/_emdash/admin/login/", { doc: "login-3" });
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
		expect(setSrc).toHaveBeenCalledOnce();
	});

	it("says when signing in to Admin does not hold, and signs in again on request", async () => {
		vi.useFakeTimers({ toFake: ["performance"] });
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin/media", { doc: "media" });
		report(admin, url, "/_emdash/admin/login?redirect=%2F_emdash%2Fadmin%2Fmedia", {
			doc: "login",
		});
		loaded(admin);
		expect(screen.queryByRole("alert")).toBeNull();
		report(admin, url, "/_emdash/admin/login?redirect=%2F_emdash%2Fadmin%2Fmedia", {
			doc: "login-2",
		});

		// Not EmDash's passkey login, which the builder cannot use.
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("Couldn't sign in to Admin");
		expect(drawnScene()).toBe("error");
		expect(screen.getByRole("combobox", { name: /Admin unavailable/ })).toBeTruthy();
		expect(isDisabled(screen.getByRole("button", { name: "Reload preview" }))).toBe(true);

		await user.click(within(alert).getByRole("button", { name: "Try again" }));
		// The page it was meant to reach, not the login page.
		expect(admin.src).toBe(adminSignIn("/_emdash/admin/media"));
		expect(screen.queryByRole("alert")).toBeNull();
		loaded(admin);
		// Signing in again on request may also sign in by itself straight away.
		report(admin, url, "/_emdash/admin/login?redirect=%2F_emdash%2Fadmin%2Fusers", {
			doc: "login-3",
		});
		expect(admin.src).toBe(adminSignIn("/_emdash/admin/users"));
		loaded(admin);
		report(admin, url, "/_emdash/admin/users", { doc: "users" });
		expect(currentAdminPage()).toBe("/_emdash/admin/users");
		// The retry confirmed its entry instead of adding one.
		expect(isDisabled(screen.getByRole("button", { name: "Back" }))).toBe(true);
	});

	it.each([
		["not-owner", "This browser can't open Admin", "Reload page"],
		["starting", "Admin isn't ready yet", "Try again"],
		["failed", "We couldn't open Admin", "Try again"],
	])("says why the builder could not open Admin: %s", async (problem, title, action) => {
		const user = userEvent.setup();
		render(
			<Panel url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/" cmsReady />,
		);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;

		reportProblem(admin, problem);
		loaded(admin);
		const alert = screen.getByRole("alert");
		expect(within(alert).getByRole("heading").textContent).toBe(title);
		// Its own load is not mistaken for a page that never answered.
		await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
		expect(within(screen.getByRole("alert")).getByRole("heading").textContent).toBe(title);

		const button = within(screen.getByRole("alert")).getByRole("button", { name: action });
		if (action === "Reload page") return;
		const setSrc = vi.spyOn(admin, "src", "set");
		await user.click(button);
		expect(setSrc).toHaveBeenCalledWith(adminSignIn("/_emdash/admin"));
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("opens the Admin of the site it shows while the address already names another", async () => {
		const user = userEvent.setup();
		const { rerender } = render(
			<Panel url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/" cmsReady />,
		);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		window.history.replaceState(null, "", "/s/22222222-2222-4222-8222-222222222222");
		rerender(
			<Panel url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/" cmsReady />,
		);
		await user.click(screen.getByRole("button", { name: "Reload preview" }));
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
	});

	it("says so when Admin never answers", async () => {
		vi.useFakeTimers();
		render(
			<Panel url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/" cmsReady />,
		);
		act(() => screen.getByRole("tab", { name: "Admin" }).click());
		await act(async () => vi.advanceTimersByTimeAsync(40_000));
		expect(screen.queryByRole("alert")).toBeNull();
		await act(async () => vi.advanceTimersByTimeAsync(10_000));
		expect(screen.getByRole("alert").textContent).toContain("Admin couldn't load");
	});

	// Chromium delivers the page's word before its load, WebKit after it.
	it.each([
		["starting", ["problem", "load"]],
		["failed", ["problem", "load"]],
		["failed", ["load", "problem"]],
	])(
		"tries once more when a sign-in sent while the editor was down fails after it is back: %s, %j",
		async (problem, order) => {
			const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
			const user = userEvent.setup();
			const { rerender } = render(<Panel url={url} cmsReady />);
			await user.click(screen.getByRole("tab", { name: "Admin" }));
			const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
			rerender(<Panel url={url} cmsReady paused />);
			rerender(<Panel url={url} cmsReady reopenState="waking" />);
			rerender(<Panel url={url} cmsReady reopenState="ready" />);
			const setSrc = vi.spyOn(admin, "src", "set");
			const answer = () => {
				for (const step of order) {
					if (step === "load") loaded(admin);
					else reportProblem(admin, problem);
				}
			};
			answer();
			expect(setSrc).toHaveBeenCalledExactlyOnceWith(adminSignIn("/_emdash/admin"));
			// The retry may take a while; the page it replaces says nothing about it.
			await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
			expect(screen.queryByRole("alert")).toBeNull();
			answer();
			expect(setSrc).toHaveBeenCalledOnce();
			expect(screen.getByRole("alert")).toBeTruthy();
		},
	);

	it("takes no word about Admin from the Site tab's frame", () => {
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				cmsReady
				buildComplete
			/>,
		);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/", "/");
		reportProblem(frame, "failed");
		expect(screen.queryByText("Opening your site")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("opens an Admin page the owner presses on the site in the Admin tab", () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady buildComplete />);
		const frame = screen.getByTitle("Site preview") as HTMLIFrameElement;
		loaded(frame);
		report(frame, url, "/");
		const ask = (path: string) => report(frame, url, path, { type: "open-admin" });
		const adminSelected = () =>
			screen.getByRole("tab", { name: "Admin" }).getAttribute("aria-selected");

		// The site's own code asks, with nobody pressing anything.
		ask("/_emdash/admin/content/menu/1");
		expect(adminSelected()).toBe("false");

		frame.focus();
		ask("/_emdash/admin/content/menu/1?field=price");
		expect(adminSelected()).toBe("true");
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		expect(admin.src).toBe(adminSignIn("/_emdash/admin/content/menu/1?field=price"));

		// Again, now that the Admin tab exists; and once more for the same page.
		for (const path of ["/_emdash/admin/content/menu/2", "/_emdash/admin/content/menu/2"]) {
			act(() => screen.getByRole("tab", { name: "Site" }).click());
			frame.focus();
			const setSrc = vi.spyOn(admin, "src", "set");
			ask(path);
			expect(adminSelected()).toBe("true");
			expect(setSrc).toHaveBeenCalledExactlyOnceWith(adminSignIn(path));
			expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Admin" }));
			setSrc.mockRestore();
		}

		// The hidden site page can still hold the keyboard, but nobody can press anything on it.
		frame.focus();
		const setSrc = vi.spyOn(admin, "src", "set");
		ask("/_emdash/admin/content/menu/3");
		act(() => screen.getByRole("tab", { name: /^Logs/ }).click());
		frame.focus();
		ask("/_emdash/admin/content/menu/3");
		expect(setSrc).not.toHaveBeenCalled();
		expect(adminSelected()).toBe("false");
	});

	it("opens no Admin page for the published site", async () => {
		const user = userEvent.setup();
		const liveUrl = "https://published.example.test/";
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				liveUrl={liveUrl}
				cmsReady
				buildComplete
			/>,
		);
		await chooseTarget(user, "Live");
		const frame = screen.getByTitle(/Site preview|Live site/) as HTMLIFrameElement;
		loaded(frame);
		frame.focus();
		report(frame, liveUrl, "/_emdash/admin", { type: "open-admin" });
		expect(screen.getByRole("tab", { name: "Admin" }).getAttribute("aria-selected")).toBe("false");
	});

	it("takes no word from the site about signing in", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		reportProblem(screen.getByTitle("Admin") as HTMLIFrameElement, "failed", new URL(url).origin);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("opens Admin by itself once an editor that was still starting is back", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		rerender(<Panel url={url} cmsReady previewRestarting />);
		reportProblem(admin, "starting");
		loaded(admin);
		expect(screen.queryByRole("alert")).toBeNull();
		const setSrc = vi.spyOn(admin, "src", "set");
		rerender(<Panel url={url} cmsReady />);
		expect(setSrc).toHaveBeenCalledExactlyOnceWith(adminSignIn("/_emdash/admin"));
	});

	it("lets Admin's reload settle on its entry through a redirect", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin", { doc: "home" });
		report(admin, url, "/_emdash/admin/old-page", { doc: "home" });
		await user.click(screen.getByRole("button", { name: "Reload preview" }));
		expect(admin.src).toBe(adminSignIn("/_emdash/admin/old-page"));
		loaded(admin);
		report(admin, url, "/_emdash/admin/new-page", { doc: "new" });
		expect(currentAdminPage()).toBe("/_emdash/admin/new-page");
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
	});

	it("keeps Admin's history when it signs in again after signing out", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin", { doc: "app" });
		report(admin, url, "/_emdash/admin/settings", { doc: "app" });

		// Signing out loads the login page, which reports as it parses and again
		// once loaded; its own load can land before the sign-in page's.
		report(admin, url, "/_emdash/admin/login", { doc: "login" });
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
		loaded(admin);
		report(admin, url, "/_emdash/admin/login", { doc: "login", replace: true });
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
		loaded(admin);
		report(admin, url, "/_emdash/admin", { doc: "home" });
		expect(currentAdminPage()).toBe("/_emdash/admin");

		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(admin.src).toBe(adminSignIn("/_emdash/admin/settings"));
		// The user's own step may sign in by itself again, however recent the last time.
		loaded(admin);
		report(admin, url, "/_emdash/admin/login", { doc: "login-2" });
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
	});

	it("follows the user's Back over a login page that was still reporting", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		report(admin, url, "/_emdash/admin", { doc: "app" });
		report(admin, url, "/_emdash/admin/media", { doc: "app" });
		report(admin, url, "/_emdash/admin/settings", { doc: "app" });

		await user.click(screen.getByRole("button", { name: "Back" }));
		const back = adminSignIn("/_emdash/admin/media");
		expect(admin.src).toBe(back);
		// A sign-out's login page reports late, after the user's Back began, and
		// finishes loading (and reports again) before the Back's page arrives.
		report(admin, url, "/_emdash/admin/login", { doc: "login" });
		expect(admin.src).toBe(back);
		loaded(admin);
		report(admin, url, "/_emdash/admin/login", { doc: "login", replace: true });
		expect(admin.src).toBe(back);
		loaded(admin);
		report(admin, url, "/_emdash/admin/media", { doc: "media" });
		expect(currentAdminPage()).toBe("/_emdash/admin/media");
		await user.click(screen.getByRole("button", { name: "Forward" }));
		expect(admin.src).toBe(adminSignIn("/_emdash/admin/settings"));
	});

	it("returns to the Admin only from the login page's redirect", async () => {
		vi.useFakeTimers({ toFake: ["performance"] });
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		loaded(admin);
		const home = adminSignIn("/_emdash/admin");
		let doc = 0;
		for (const redirect of [
			"https://elsewhere.test/_emdash/admin",
			"//elsewhere.test/_emdash/admin",
			"/work",
			"/_emdash/api/content",
			"/_emdash/admin/../api/content",
			"/_emdash/administrator",
			"/_emdash/admin/login",
			"/_emdash/admin/login/?redirect=/_emdash/admin/media",
		]) {
			vi.advanceTimersByTime(15_000);
			report(admin, url, `/_emdash/admin/login?redirect=${encodeURIComponent(redirect)}`, {
				doc: `login-${doc++}`,
			});
			expect(admin.src, redirect).toBe(home);
			loaded(admin);
		}
		// Admin pages that only start like the login page are not it.
		vi.advanceTimersByTime(15_000);
		const setSrc = vi.spyOn(admin, "src", "set");
		report(admin, url, "/_emdash/admin/login-settings", { doc: "settings" });
		report(admin, url, "/_emdash/admin/content/login", { doc: "settings" });
		expect(setSrc).not.toHaveBeenCalled();
	});

	it("keeps Admin in front while the editor restarts, and falls back to Site without the CMS", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;

		rerender(<Panel url={url} cmsReady previewRestarting />);
		expect(screen.getByRole("tab", { name: "Admin" }).getAttribute("aria-selected")).toBe("true");
		expect(admin.closest("[hidden]")).toBeNull();

		rerender(<Panel url={url} />);
		expect(screen.getByRole("tab", { name: "Site" }).getAttribute("aria-selected")).toBe("true");
		expect(admin.closest("[hidden]")).toBeTruthy();
	});

	it("unloads every mounted frame while paused", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady buildComplete />);
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		await user.click(screen.getByRole("tab", { name: "Site" }));
		const site = screen.getByTitle("Site preview") as HTMLIFrameElement;
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;

		rerender(<Panel url={url} cmsReady buildComplete paused />);
		expect(site.src).toBe("about:blank");
		expect(admin.src).toBe("about:blank");

		rerender(<Panel url={url} cmsReady buildComplete />);
		expect(site.src).toBe(url);
		// The editor restarted, so Admin signs in again on its way back.
		expect(admin.src).toBe(adminSignIn("/_emdash/admin"));
	});

	it("reloads the draft for the agent without touching a mounted Admin", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} cmsReady />);
		const site = screen.getByTitle("Site preview") as HTMLIFrameElement;
		report(site, url, "/");
		await user.click(screen.getByRole("tab", { name: "Admin" }));
		const admin = screen.getByTitle("Admin") as HTMLIFrameElement;
		report(admin, url, "/_emdash/admin");
		const adminMessage = vi.spyOn(admin.contentWindow!, "postMessage");
		const setAdminSrc = vi.spyOn(admin, "src", "set");
		const siteMessage = vi.spyOn(site.contentWindow!, "postMessage");

		rerender(<Panel url={url} cmsReady reloadKey={1} />);
		await waitFor(() =>
			expect(siteMessage).toHaveBeenCalledWith(
				{ source: "emdash-build", type: "command", command: "reload" },
				new URL(url).origin,
			),
		);
		expect(adminMessage).not.toHaveBeenCalled();
		expect(setAdminSrc).not.toHaveBeenCalled();
	});

	it("badges new problem lines on Logs until Logs is viewed", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const lines = ["$ astro dev"];
		const { rerender } = render(<Panel url={url} logLines={lines} />);
		expect(screen.getByRole("tab", { name: "Logs" })).toBeTruthy();

		rerender(
			<Panel
				url={url}
				logLines={[...lines, "\x1b[31m[ERROR]\x1b[0m Could not resolve", "Warning: slow", "ready"]}
			/>,
		);
		const logs = screen.getByRole("tab", { name: "Logs 2 new problems" });
		await user.click(logs);
		expect(logs.getAttribute("aria-selected")).toBe("true");
		expect(screen.getByRole("tab", { name: "Logs" })).toBe(logs);
		expect(screen.getByRole("tabpanel").textContent).toContain("Could not resolve");

		await user.click(screen.getByRole("tab", { name: "Site" }));
		expect(screen.getByRole("tab", { name: "Logs" })).toBe(logs);
		rerender(
			<Panel
				url={url}
				logLines={[
					...lines,
					"\x1b[31m[ERROR]\x1b[0m Could not resolve",
					"Warning: slow",
					"ready",
					"Build failed",
					"errors: 0 is fine to mention as a word",
				]}
			/>,
		);
		expect(screen.getByRole("tab", { name: "Logs 1 new problem" })).toBe(logs);
	});

	it("does not badge problems that arrive while Logs is shown", async () => {
		const user = userEvent.setup();
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} logLines={["ready"]} />);
		await user.click(screen.getByRole("tab", { name: "Logs" }));
		rerender(<Panel url={url} logLines={["ready", "Build failed"]} />);
		await user.click(screen.getByRole("tab", { name: "Site" }));
		expect(screen.getByRole("tab", { name: "Logs" })).toBeTruthy();
		rerender(<Panel url={url} logLines={["ready", "Build failed", "ERROR: again", "ok"]} />);
		expect(screen.getByRole("tab", { name: "Logs 1 new problem" })).toBeTruthy();
	});

	it("does not badge the saved backlog that arrives all at once", () => {
		const url = "https://4321-11111111-1111-4111-8111-111111111111-t.example.test/";
		const { rerender } = render(<Panel url={url} logLines={[]} />);
		const backlog = Array.from({ length: 40 }, (_, i) =>
			i % 5 ? `[vite] hmr update ${i}` : `ERROR: old failure ${i}`,
		);
		rerender(<Panel url={url} logLines={backlog} />);
		expect(screen.getByRole("tab", { name: "Logs" })).toBeTruthy();
		rerender(<Panel url={url} logLines={[...backlog, "Build failed"]} />);
		expect(screen.getByRole("tab", { name: "Logs 1 new problem" })).toBeTruthy();
	});

	it("returns to the last browser tab when the shown Logs or Activity tab closes", async () => {
		const user = userEvent.setup();
		function WithActivity() {
			const tabs = usePreviewTabs();
			const [open, setOpen] = useState(false);
			return (
				<PreviewPanel
					tabs={tabs}
					url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
					cmsReady
					details={
						open
							? {
									content: <p>Activity body</p>,
									onClose: () => {
										setOpen(false);
										tabs.close("build");
									},
								}
							: undefined
					}
					onOpenActivity={() => {
						setOpen(true);
						tabs.select("build");
					}}
				/>
			);
		}
		render(<WithActivity />);
		const admin = screen.getByRole("tab", { name: "Admin" });
		await user.click(admin);
		await user.click(screen.getByRole("tab", { name: "Logs" }));
		await user.click(screen.getByTitle("Close Logs"));
		expect(screen.queryByRole("tab", { name: "Logs" })).toBeNull();
		expect(admin.getAttribute("aria-selected")).toBe("true");

		await user.click(screen.getByRole("button", { name: "Open a tab" }));
		await user.click(await screen.findByRole("menuitem", { name: "Activity" }));
		const activity = screen.getByRole("tab", { name: "Activity" });
		expect(activity.getAttribute("aria-selected")).toBe("true");
		expect(screen.getByRole("tabpanel").textContent).toBe("Activity body");
		await user.click(screen.getByTitle("Close Activity"));
		expect(screen.queryByRole("tab", { name: "Activity" })).toBeNull();
		expect(admin.getAttribute("aria-selected")).toBe("true");
		expect(screen.queryByText("Activity body")).toBeNull();
	});

	it("closes Logs from the keyboard or the mouse and keeps focus on the tab row", async () => {
		const user = userEvent.setup();
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				logLines={["ready"]}
			/>,
		);
		const close = screen.getByTitle("Close Logs");
		expect(close.tabIndex).toBe(-1);
		expect(close.getAttribute("aria-hidden")).toBe("true");
		const logs = screen.getByRole("tab", { name: "Logs" });
		expect(logs.getAttribute("aria-keyshortcuts")).toBe("Delete");

		await user.click(logs);
		await user.keyboard("{Delete}");
		expect(screen.queryByRole("tab", { name: "Logs" })).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Site" }));

		await user.click(screen.getByRole("button", { name: "Open a tab" }));
		await user.click(await screen.findByRole("menuitem", { name: "Logs" }));
		await user.click(screen.getByTitle("Close Logs"));
		expect(screen.queryByRole("tab", { name: "Logs" })).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Site" }));
	});

	it("reopens a closed Logs tab from the + menu", async () => {
		const user = userEvent.setup();
		render(
			<Panel
				url="https://4321-11111111-1111-4111-8111-111111111111-t.example.test/"
				logLines={["ready"]}
			/>,
		);
		await user.click(screen.getByTitle("Close Logs"));
		expect(screen.queryByRole("tab", { name: "Logs" })).toBeNull();
		expect(screen.getByRole("tab", { name: "Site" }).getAttribute("aria-selected")).toBe("true");

		await user.click(screen.getByRole("button", { name: "Open a tab" }));
		const item = await screen.findByRole("menuitem", { name: "Logs" });
		expect(screen.getByRole("menuitem", { name: "Activity" }).getAttribute("aria-disabled")).toBe(
			"true",
		);
		await user.click(item);
		const logs = screen.getByRole("tab", { name: "Logs" });
		expect(logs.getAttribute("aria-selected")).toBe("true");
		expect(screen.getByRole("tabpanel").textContent).toContain("ready");

		// An open tab is marked in the menu, and choosing it switches to it.
		await user.click(screen.getByRole("tab", { name: "Site" }));
		await user.click(screen.getByRole("button", { name: "Open a tab" }));
		await user.click(await screen.findByRole("menuitem", { name: "Logs, open" }));
		expect(screen.getByRole("tab", { name: "Logs" })).toBe(logs);
		expect(logs.getAttribute("aria-selected")).toBe("true");
	});
});
