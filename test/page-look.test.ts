import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	checkPageLook,
	pageLookCommand,
	parsePageLook,
	type PageLook,
} from "../src/worker/page-look.js";
import type { Direction } from "../src/worker/directions.js";
import { createTools } from "../src/worker/tools.js";

const section = (name: string, layout: string, y = 0) => ({
	name,
	layout,
	photos: 0,
	photoShare: 0,
	x: 0,
	y,
	w: 1440,
	h: 600,
});
const photo = (key: string, at: number, w = 600, h = 400) => ({
	key,
	section: at,
	soft: false,
	x: 0,
	y: 0,
	w,
	h,
});

/** A page that passes: a photo edge to edge over its headline, four layouts, its own section, a painted band. */
function goodLook(change: Partial<PageLook> = {}): PageLook {
	return {
		width: 1440,
		height: 3000,
		direction: "",
		opening: {
			h1: { x: 144, y: 720, w: 700, h: 90, size: 80 },
			lead: { kind: "photo", x: 0, y: 80, w: 1440, h: 640 },
			beside: false,
			photos: 1,
			photoSizes: 1,
			rows: 0,
			drawing: null,
		},
		sections: [
			section("Good bread", "photo"),
			section("The bake board", "heading / 4 × text"),
			section("Story", "photo / text"),
			section("Visit", "heading | text"),
		],
		photos: [photo("/a.jpg", 0, 1440, 640), photo("/b.jpg", 2), photo("/c.jpg", 2, 400, 500)],
		onPhoto: [],
		cardRow: 0,
		figures: 0,
		signature: [
			{
				label: "the day's bake board",
				section: 1,
				text: 56,
				drawing: false,
				cells: 0,
				x: 0,
				y: 0,
				w: 1440,
				h: 500,
			},
		],
		craft: { labels: ["Bakery in Bristol"], tight: [], edge: 144, offEdge: [], holes: [] },
		colour: {
			strong: 0.2,
			photo: 0.2,
			deep: 0.2,
			grounds: [
				{ hex: "#f7f6f0", l: 0.97, c: 0.01, h: 95, share: 0.6 },
				{ hex: "#b5572a", l: 0.56, c: 0.13, h: 44, share: 0.2 },
			],
			ground: "#f7f6f0",
			brand: { hex: "#b5572a", l: 0.56, c: 0.13, h: 44 },
			photos: ["#a26449", "#9d7d54"],
			photoGreen: 0.02,
		},
		...change,
	};
}
const check = (
	change: Partial<PageLook> = {},
	brief = "A bakery in Bristol",
	photosAvailable = true,
	directions: readonly Direction[] = [],
) => checkPageLook(goodLook(change), { brief, photosAvailable, directions }).join("\n");

describe("page look", () => {
	it("passes a page with pictures, changing layouts, its own section and colour", () => {
		expect(check()).toBe("");
	});

	it("asks for more photos, in more than one section", () => {
		expect(check({ photos: [photo("/a.jpg", 0, 1440, 640)] })).toContain(
			"shows 1 different photo(s) in 1 section(s)",
		);
		const together = ["/a.jpg", "/b.jpg", "/c.jpg"].map((key) => photo(key, 0, 1440, 640));
		expect(check({ photos: together })).toContain("shows 3 different photo(s) in 1 section(s)");
	});

	it("asks for one large photo, and accepts one half the page wide", () => {
		const small = ["/a.jpg", "/b.jpg", "/c.jpg"].map((key, index) => photo(key, index));
		expect(check({ photos: small })).toContain("No photo is large");
		expect(check({ photos: [photo("/a.jpg", 0, 720, 480), ...small.slice(1)] })).toBe("");
	});

	it("names repeated and soft photos, text on a photo, and dead-end photo cards", () => {
		const { photos } = goodLook();
		expect(check({ photos: [...photos, photo("/a.jpg", 2)] })).toContain(
			'1 photo(s) appear twice on the home page ("Good bread" and "Story")',
		);
		expect(check({ photos: [{ ...photos[0]!, soft: true }, ...photos.slice(1)] })).toContain(
			'look soft ("Good bread")',
		);
		expect(check({ onPhoto: ["Good bread"] })).toContain('straight on a photo ("Good bread")');
		expect(check({ cardRow: 3 })).toContain("3 matching photo cards");
	});

	it("does not ask for photos the brief or the session rules out", () => {
		expect(check({ photos: [] }, "A poetry site. No photos please.")).toBe("");
		expect(check({ photos: [] }, "A bakery", false)).toBe("");
	});

	it("asks software to show the product instead of photos", () => {
		const brief = "Tallyhand, an invoicing app for translators";
		expect(check({ photos: [], figures: 1 }, brief)).toContain("shows the product 1 time(s)");
		expect(check({ photos: [], figures: 2 }, brief)).toBe("");
	});

	it("names the sections that share a layout", () => {
		const sections = ["Menu", "Story", "Visit"].map((name) => section(name, "3 × text"));
		expect(check({ sections: [...goodLook().sections.slice(0, 2), ...sections] })).toContain(
			'3 of 5 sections share one layout, 3 × text ("Menu", "Story", "Visit")',
		);
		// Plain stacked text is not a layout to vary.
		const plain = ["A", "B", "C"].map((name) => section(name, "heading"));
		expect(check({ sections: [...goodLook().sections, ...plain] })).toBe("");
	});

	it("wants one marked section, laid out like no other", () => {
		expect(check({ signature: [] })).toContain("No section is this site's own");
		const [mark] = goodLook().signature;
		expect(check({ signature: [{ ...mark!, h: 200 }] })).toContain("No section is this site's own");
		const drawn = { ...mark!, text: 18, drawing: true };
		expect(check({ signature: [{ ...drawn, section: 3 }] })).toContain(
			"laid out like an ordinary one (heading | text)",
		);
		// Opening times set at 56px stand apart in any layout.
		expect(check({ signature: [{ ...mark!, section: 3 }] })).toBe("");
	});

	it("wants scale or a drawing to carry the marked section", () => {
		const [mark] = goodLook().signature;
		expect(check({ signature: [{ ...mark!, text: 18 }] })).toContain(
			"largest text besides the heading is 18px, and it has no drawing or full table",
		);
		expect(check({ signature: [{ ...mark!, text: 18, drawing: true }] })).toBe("");
	});

	it("lets a full table carry the marked section", () => {
		const [mark] = goodLook().signature;
		expect(check({ signature: [{ ...mark!, text: 18, cells: 20 }] })).toBe("");
		expect(check({ signature: [{ ...mark!, text: 18, cells: 6 }] })).toContain("full table");
	});

	it("keeps headings beside things to two sections, whatever stands beside them", () => {
		const sections = [
			section("Good bread", "photo"),
			section("Menu", "heading | photo"),
			section("Story", "heading | text / 3 × text"),
			section("Visit", "heading | figure"),
		];
		expect(check({ sections })).toContain(
			'3 of 4 sections put their heading beside something ("Menu", "Story", "Visit")',
		);
		expect(check({ sections: sections.slice(0, 3) })).toBe("");
	});

	it("rejects an opening with its headline beside a picture", () => {
		const opening = { ...goodLook().opening, beside: true };
		expect(check({ opening })).toContain("The headline stands beside a picture");
	});

	it("accepts four photos in one section, as a portfolio shows them", () => {
		const photos = ["/a.jpg", "/b.jpg", "/c.jpg", "/d.jpg"].map((key) => photo(key, 0, 900, 600));
		expect(check({ photos })).toBe("");
	});

	it("names labels over headings, tight text, broken edges and holes", () => {
		const { craft } = goodLook();
		expect(check({ craft: { ...craft, labels: ["Our story", "Come on in"] } })).toContain(
			'2 headings have a small label above them ("Our story", "Come on in")',
		);
		expect(check({ craft: { ...craft, tight: ["Visit"] } })).toContain('above it ("Visit")');
		expect(check({ craft: { ...craft, offEdge: [{ section: 0, start: 48 }] } })).toContain(
			'"Good bread" starts at 48px, but the other sections start at 144px',
		);
		expect(check({ craft: { ...craft, holes: [{ section: 2, empty: 620 }] } })).toContain(
			'A row in "Story" stops 620px short',
		);
	});

	it("names what makes the page scroll sideways, on a phone or a desktop", () => {
		expect(check({ desktop: { width: 1440, page: 1469, wide: ["A dog at the vet"] } })).toContain(
			'At 1440px wide the page is 1469px and scrolls sideways ("A dog at the vet")',
		);
		expect(check({ phone: { width: 390, page: 474, wide: ["10am–1pm"] } })).toContain(
			'At 390px wide the page is 474px and scrolls sideways ("10am–1pm")',
		);
		expect(check({ phone: { width: 390, page: 390, wide: [] } })).toBe("");
	});

	it("asks a pale page for colour, unless photos fill it", () => {
		const { colour } = goodLook();
		expect(check({ colour: { ...colour, strong: 0.01, deep: 0.01 } })).toContain(
			"Strong colour covers 1% of the page and photos 20%",
		);
		expect(check({ colour: { ...colour, strong: 0, deep: 0, photo: 0.4 } })).toBe("");
	});

	it("says when a painted brand colour is too muted to count", () => {
		const colour = {
			...goodLook().colour,
			strong: 0,
			deep: 0,
			photo: 0.2,
			brand: { hex: "#3e5c7b", l: 0.47, c: 0.063, h: 250 },
			photos: ["#1f5c94"],
		};
		expect(check({ colour })).toContain("--site-brand (#3e5c7b) is too muted to count");
		expect(check({ colour })).toContain("use one of #1f5c94 as it is");
	});

	it("rejects the default green only when nothing asks for it", () => {
		const colour = { ...goodLook().colour, brand: { hex: "#2f5a48", l: 0.43, c: 0.06, h: 165 } };
		expect(check({ colour })).toContain("#a26449, #9d7d54");
		expect(check({ colour }, "A bakery. Our colour is sage green.")).toBe("");
		expect(check({ colour: { ...colour, photoGreen: 0.6 } })).toBe("");
	});

	it("reads the browser tool's output, and says when there is no measurement", () => {
		const look = goodLook();
		expect(parsePageLook(`✓ Done\n${JSON.stringify(JSON.stringify(look))}\n`)).toEqual(look);
		const phone = { width: 390, page: 390, wide: [] };
		const both = [look, { phone }].map((run) => JSON.stringify(JSON.stringify(run))).join("\n");
		expect(parsePageLook(both)).toEqual({ ...look, phone });
		expect(parsePageLook(JSON.stringify(JSON.stringify({ error: "build error" })))).toEqual({
			error: "build error",
		});
		expect(parsePageLook("✗ timeout")).toEqual({ error: "✗ timeout" });
		expect(parsePageLook("")).toEqual({ error: "the browser returned nothing" });
	});

	it("builds a command bash can parse", () => {
		const command = pageLookCommand("look-1");
		expect(spawnSync("bash", ["-n", "-c", command]).status).toBe(0);
		expect(command.match(/^PAGE_LOOK$/gm)).toHaveLength(1);
	});

	describe("run against a stand-in browser", () => {
		/** Runs the real command. The first `stuck` page loads fail, as a load that times out does. */
		function run(stuck: number) {
			const bin = mkdtempSync(join(tmpdir(), "page-look-"));
			const script = (name: string, body: string) => {
				writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
				chmodSync(join(bin, name), 0o755);
			};
			script("timeout", 'shift; exec "$@"');
			script(
				"agent-browser",
				`session=$2; shift 2
echo "$session $AGENT_BROWSER_DEFAULT_TIMEOUT $*" | head -1 >> ${bin}/calls
case "$*" in
	*open*) [ "$(grep -c "open http" ${bin}/calls)" -gt ${stuck} ] ;;
	eval*) cat >/dev/null; echo '"{\\"ok\\":true}"' ;;
esac`,
			);
			try {
				const result = spawnSync("bash", ["-c", pageLookCommand("look-1")], {
					encoding: "utf8",
					env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
				});
				const calls = readFileSync(join(bin, "calls"), "utf8").trim().split("\n");
				return { ...result, calls };
			} finally {
				rmSync(bin, { recursive: true, force: true });
			}
		}
		const opened = (calls: string[]) =>
			calls.filter((call) => call.includes("open http")).map((call) => call.split(" ").slice(0, 2));

		it("measures both widths in one session when the page loads", () => {
			const { status, stdout, calls } = run(0);
			expect(status).toBe(0);
			expect(stdout.match(/ok/g)).toHaveLength(2);
			expect(opened(calls)).toEqual([["look-1", "15000"]]);
			expect(calls.at(-1)).toBe("look-1 15000 close");
		});

		it("drops a stuck page load and measures in a new session", () => {
			const { status, stdout, calls } = run(1);
			expect(status).toBe(0);
			expect(stdout.match(/ok/g)).toHaveLength(2);
			expect(opened(calls)).toEqual([
				["look-1", "15000"],
				["look-1-again", "25000"],
			]);
			expect(calls.filter((call) => call.endsWith(" close"))).toEqual([
				"look-1 15000 close",
				"look-1-again 25000 close",
			]);
		});

		it("fails when the second load is stuck too", () => {
			const { status, stdout, calls } = run(9);
			expect(status).not.toBe(0);
			expect(stdout).toBe("");
			expect(opened(calls)).toHaveLength(2);
		});
	});
});

describe("page look in validate_site", () => {
	const pale = goodLook({ photos: [], signature: [] });
	const shown = (look: unknown) =>
		typeof look === "string" ? look : JSON.stringify(JSON.stringify(look));
	function tools(look: unknown, firstBuild?: { brief: string; directions: readonly Direction[] }) {
		let source = 0;
		const typechecks: (AbortSignal | undefined)[] = [];
		const exec = vi.fn(async (command: string, run?: { signal?: AbortSignal }) => {
			if (command === "pnpm validate") typechecks.push(run?.signal);
			return answer(command);
		});
		const answer = (command: string) => ({
			success: true,
			exitCode: 0,
			stdout: command.includes("DESIGN_SOURCES")
				? JSON.stringify({
						skill: true,
						config: "",
						files: [
							{
								path: "src/styles/global.css",
								text: '@import "@fontsource-variable/literata"; @theme { --font-sans: "Literata Variable", serif; }',
							},
						],
					})
				: command.includes("PAGE_LOOK")
					? shown(typeof look === "function" ? look() : look)
					: command.includes("sha256sum")
						? String(source).padStart(64, "0")
						: "typed",
			stderr: "",
		});
		const sandbox = {
			exec,
			readFile: vi.fn(async () => ({ success: true, content: "before" })),
			writeFile: vi.fn(async () => ({ success: true })),
			fetchPort: vi.fn(
				async () =>
					new Response("<!doctype html><html><body><h1>Finished site</h1></body></html>", {
						headers: { "Content-Type": "text/html" },
					}),
			),
		};
		const callbacks = {
			reloadPreview: async () => {},
			waitForRender: vi.fn(async () => {}),
			checkpointSite: async () => {},
			restartDevServer: async () => ({ success: true }),
			offerClone: () => ({ success: true }),
			capturePreview: vi.fn(),
			typecheckCache: { lastPassed: () => undefined, recordPassed: () => {} },
		};
		const set = createTools(sandbox as never, callbacks as never, {
			unsplashAccessKey: "key",
			...(firstBuild ? { firstBuild } : {}),
		});
		let edits = 0;
		const write = async (path: string): Promise<Record<string, unknown>> => {
			source++;
			return (set.write_file.execute as unknown as (input: object) => Promise<never>)({
				path,
				content: `<h1>${edits++}</h1>`,
			});
		};
		return {
			exec,
			sandbox,
			callbacks,
			typechecks,
			validate: set.validate_site.execute as unknown as () => Promise<Record<string, unknown>>,
			write,
			change: () => write("src/pages/index.astro"),
			/** The source changes without a write: a shell command, or the owner in Admin. */
			edit: () => source++,
		};
	}

	it("fails a first build on its look, then only reports it", async () => {
		const { validate, change } = tools(pale, { brief: "A bakery", directions: [] });
		for (let round = 0; round < 3; round++) {
			const result = await validate();
			expect(result).toMatchObject({ success: false, exitCode: 1 });
			expect(String(result.stderr)).toContain(
				"[pictures] The home page shows 0 different photo(s)",
			);
			await change();
		}
		const last = await validate();
		expect(last).toMatchObject({ success: true });
		expect(String(last.stdout)).toContain("They no longer fail validation");
	});

	it("passes a first build that looks right", async () => {
		const { validate } = tools(goodLook(), { brief: "A bakery", directions: [] });
		await expect(validate()).resolves.toMatchObject({ success: true });
	});

	it("does not measure a later edit", async () => {
		const { validate, exec } = tools(pale);
		await expect(validate()).resolves.toMatchObject({ success: true });
		expect(exec.mock.calls.some(([command]) => command.includes("PAGE_LOOK"))).toBe(false);
	});

	it("reports the look with the write, and validates without measuring it again", async () => {
		const looks = [pale, goodLook()];
		let page: unknown = pale;
		const { change, validate, exec, sandbox } = tools(() => page, {
			brief: "A bakery",
			directions: [],
		});
		sandbox.writeFile.mockImplementation(async () => {
			page = looks.shift();
			return { success: true };
		});
		const count = (part: string) =>
			exec.mock.calls.filter(([command]) => command.includes(part)).length;

		const first = await change();
		expect(String(first.designNotes)).toContain("[pictures] The home page shows 0 different");
		expect(String(first.designNotes)).toContain("don't call validate_site before that");
		const second = await change();
		expect(second.designNotes).toBe(
			"The home page passes the look check. Call validate_site next.",
		);
		await expect(validate()).resolves.toMatchObject({ success: true });
		expect(count("PAGE_LOOK")).toBe(2);
		// Each write started one typecheck; validation joined the last.
		expect(count("pnpm validate")).toBe(2);
	});

	it("opens the page only once the preview render a write started is done", async () => {
		const { change, exec, callbacks } = tools(goodLook(), { brief: "A bakery", directions: [] });
		let rendered!: () => void;
		callbacks.waitForRender.mockReturnValue(new Promise<void>((resolve) => (rendered = resolve)));
		const ran = (part: string) => exec.mock.calls.some(([command]) => command.includes(part));

		const changed = change();
		await vi.waitFor(() => expect(callbacks.waitForRender).toHaveBeenCalledTimes(2));
		expect([ran("PAGE_LOOK"), ran("pnpm validate")]).toEqual([false, false]);
		rendered();
		await changed;
		await vi.waitFor(() => expect([ran("PAGE_LOOK"), ran("pnpm validate")]).toEqual([true, true]));
	});

	it("stops a typecheck whose source a later write replaced", async () => {
		const { change, validate, typechecks } = tools(goodLook(), {
			brief: "A bakery",
			directions: [],
		});
		await change();
		await change();
		await validate();
		expect(typechecks.map((signal) => signal?.aborted)).toEqual([true, false]);
	});

	it("runs the typecheck again when the source is not what the write left", async () => {
		const { change, validate, exec, edit } = tools(goodLook(), {
			brief: "A bakery",
			directions: [],
		});
		await change();
		edit();
		await expect(validate()).resolves.toMatchObject({ success: true });
		expect(exec.mock.calls.filter(([command]) => command === "pnpm validate")).toHaveLength(2);
	});

	it("says nothing about the look until the home page is written", async () => {
		const { write, exec } = tools(pale, { brief: "A bakery", directions: [] });
		const result = await write("src/components/Hero.astro");
		expect(result.designNotes).toBeUndefined();
		expect(exec.mock.calls.some(([command]) => command.includes("PAGE_LOOK"))).toBe(false);
	});

	it("measures again when the page did not load at the write", async () => {
		let page: unknown = "✗ timeout";
		const { change, validate } = tools(() => page, { brief: "A bakery", directions: [] });
		expect((await change()).designNotes).toBeUndefined();
		page = pale;
		await expect(validate()).resolves.toMatchObject({
			success: false,
			stderr: expect.stringContaining("[pictures]"),
		});
	});

	it("answers at once when the last write already reported the look", async () => {
		const { change, validate, exec, sandbox } = tools(pale, { brief: "A bakery", directions: [] });
		await change();
		await vi.waitFor(() =>
			expect(exec.mock.calls.some(([command]) => command === "pnpm validate")).toBe(true),
		);
		const before = exec.mock.calls.length;
		await expect(validate()).resolves.toMatchObject({
			success: false,
			stderr: expect.stringMatching(/\[pictures\][^]*nothing has changed since/),
		});
		expect(exec.mock.calls.length).toBe(before);
		expect(sandbox.fetchPort).not.toHaveBeenCalled();
	});

	it("counts a look reported by a write and by validation once", async () => {
		const { change, validate } = tools(pale, { brief: "A bakery", directions: [] });
		for (let round = 0; round < 3; round++) {
			expect(String((await change()).designNotes)).toContain("[pictures]");
			await expect(validate()).resolves.toMatchObject({ success: false });
		}
		expect((await change()).designNotes).toBeUndefined();
		await expect(validate()).resolves.toMatchObject({ success: true });
	});

	it("says when the page could not be measured", async () => {
		const { validate } = tools("✗ timeout", { brief: "A bakery", directions: [] });
		const result = await validate();
		expect(result).toMatchObject({ success: true });
		expect(String(result.stdout)).toContain("look could not be measured: ✗ timeout");
	});
});
