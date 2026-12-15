import { describe, expect, it } from "vitest";
import {
	canGoBack,
	canGoForward,
	createPreviewHistory,
	currentPreviewEntry,
	pushPreviewEntry,
	recordPreviewReport,
	stepPreviewHistory,
	type PreviewHistory,
} from "../src/client/preview-history.js";

function view(history: PreviewHistory) {
	return {
		entries: [...history.entries],
		current: currentPreviewEntry(history),
		back: canGoBack(history),
		forward: canGoForward(history),
	};
}

/** A frame that has loaded and confirmed `path`, with in-page visits to `then`. */
function visited(path: string, ...then: string[]): PreviewHistory {
	let history = recordPreviewReport(createPreviewHistory(path), path);
	for (const next of then) history = recordPreviewReport(history, next);
	return history;
}

describe("preview history", () => {
	it("starts on one entry with nowhere to go", () => {
		expect(view(createPreviewHistory("/"))).toEqual({
			entries: ["/"],
			current: "/",
			back: false,
			forward: false,
		});
	});

	it("adds in-page navigation reported by the frame", () => {
		const history = visited("/", "/about", "/contact");
		expect(view(history)).toEqual({
			entries: ["/", "/about", "/contact"],
			current: "/contact",
			back: true,
			forward: false,
		});
	});

	it("replaces the entry when the first load redirects", () => {
		const history = recordPreviewReport(createPreviewHistory("/old"), "/new");
		expect(view(history).entries).toEqual(["/new"]);
		expect(view(recordPreviewReport(history, "/next")).entries).toEqual(["/new", "/next"]);
	});

	it("replaces the pushed entry when an address navigation redirects", () => {
		let history = pushPreviewEntry(visited("/", "/about"), "/blog");
		expect(view(history).current).toBe("/blog");
		history = recordPreviewReport(history, "/blog/");
		expect(view(history)).toEqual({
			entries: ["/", "/about", "/blog/"],
			current: "/blog/",
			back: true,
			forward: false,
		});
	});

	it("drops forward entries when the address navigates after going back", () => {
		let history = stepPreviewHistory(visited("/", "/about", "/contact"), -1);
		history = recordPreviewReport(history, "/about");
		history = recordPreviewReport(pushPreviewEntry(history, "/work"), "/work");
		expect(view(history)).toEqual({
			entries: ["/", "/about", "/work"],
			current: "/work",
			back: true,
			forward: false,
		});
	});

	it("only settles when the address names the current page", () => {
		const history = visited("/", "/about");
		const again = pushPreviewEntry(history, "/about");
		expect(view(again).entries).toEqual(["/", "/about"]);
		expect(view(recordPreviewReport(again, "/about/")).entries).toEqual(["/", "/about/"]);
	});

	it("steps back and forward and confirms the frame's report without adding", () => {
		let history = visited("/", "/about", "/contact");
		history = stepPreviewHistory(history, -1);
		history = recordPreviewReport(history, "/about");
		expect(view(history)).toEqual({
			entries: ["/", "/about", "/contact"],
			current: "/about",
			back: true,
			forward: true,
		});
		history = recordPreviewReport(stepPreviewHistory(history, 1), "/contact");
		expect(view(history)).toEqual({
			entries: ["/", "/about", "/contact"],
			current: "/contact",
			back: true,
			forward: false,
		});
	});

	it("replaces a redirected entry after back and keeps the forward entries", () => {
		let history = visited("/", "/moved", "/contact");
		history = stepPreviewHistory(history, -1);
		history = recordPreviewReport(history, "/new-home");
		expect(view(history)).toEqual({
			entries: ["/", "/new-home", "/contact"],
			current: "/new-home",
			back: true,
			forward: true,
		});
	});

	it("drops forward entries on in-page navigation after back", () => {
		let history = visited("/", "/about", "/contact");
		history = recordPreviewReport(stepPreviewHistory(history, -1), "/about");
		history = recordPreviewReport(history, "/work");
		expect(view(history)).toEqual({
			entries: ["/", "/about", "/work"],
			current: "/work",
			back: true,
			forward: false,
		});
	});

	it("replaces the current entry when the page replaces its own address", () => {
		const history = recordPreviewReport(visited("/", "/menu"), "/menu?sort=new", true);
		expect(view(history)).toEqual({
			entries: ["/", "/menu?sort=new"],
			current: "/menu?sort=new",
			back: true,
			forward: false,
		});
		expect(recordPreviewReport(history, "/menu?sort=new", true)).toBe(history);
	});

	it("treats repeated reports of the same path as no-ops", () => {
		const history = visited("/", "/about");
		expect(recordPreviewReport(history, "/about")).toBe(history);
		expect(recordPreviewReport(recordPreviewReport(history, "/about"), "/about")).toBe(history);
	});

	it("does not move past either end", () => {
		const history = visited("/", "/about");
		expect(stepPreviewHistory(history, 1)).toBe(history);
		const start = stepPreviewHistory(history, -1);
		expect(stepPreviewHistory(start, -1)).toBe(start);
	});

	it("keeps the newest 50 entries and the current one", () => {
		const paths = Array.from({ length: 60 }, (_, index) => `/page-${index}`);
		let history = visited("/", ...paths);
		expect(history.entries).toHaveLength(50);
		expect(history.entries[0]).toBe("/page-10");
		expect(currentPreviewEntry(history)).toBe("/page-59");
		expect(canGoForward(history)).toBe(false);

		history = recordPreviewReport(stepPreviewHistory(history, -1), "/page-58");
		history = recordPreviewReport(pushPreviewEntry(history, "/new"), "/new");
		expect(history.entries).toHaveLength(50);
		expect(currentPreviewEntry(history)).toBe("/new");
		expect(history.entries.at(-2)).toBe("/page-58");
	});
});
