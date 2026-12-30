import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	checkSiteDesign,
	DESIGN_SKILL_PATH,
	FONT_SHELF,
	isDesignSource,
	type DesignSource,
} from "../src/worker/design-check.js";
import { createTools, designSourcesCommand } from "../src/worker/tools.js";

const scaffold = join(import.meta.dirname, "../prototype/builder-cloudflare");

function scaffoldSources(): DesignSource[] {
	const files: DesignSource[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(join(scaffold, dir), { withFileTypes: true })) {
			const path = `${dir}/${entry.name}`;
			if (entry.isDirectory()) walk(path);
			else if (/\.(astro|css|ts|js|mjs)$/.test(entry.name)) {
				files.push({ path, text: readFileSync(join(scaffold, path), "utf8") });
			}
		}
	};
	walk("src");
	return files.filter((file) => isDesignSource(file.path));
}

const css = (body: string, head = '@import "@fontsource-variable/literata";') =>
	`@import "tailwindcss";\n${head}\n@theme inline {\n\t--font-sans: "Literata Variable", serif;\n}\n:root { --site-ink: #1c1917; }\n${body}`;

function site(page: string, styles = css("")): DesignSource[] {
	return [
		{ path: "src/styles/global.css", text: styles },
		{ path: "src/pages/index.astro", text: page },
	];
}

const check = (files: DesignSource[], requireTypeface = true) =>
	checkSiteDesign({ files, config: "" }, { requireTypeface });

describe("site design check", () => {
	it("passes the blank scaffold apart from its unchosen typeface", () => {
		const problems = check(scaffoldSources());
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("No chosen typeface");
		expect(check(scaffoldSources(), false)).toEqual([]);
	});

	it("accepts a shelf font named in the theme", () => {
		expect(check(site('<h1 class="text-display font-display">Crumb &amp; Crust</h1>'))).toEqual([]);
	});

	it("names a shelf font the theme never uses", () => {
		const styles = css("").replace('"Literata Variable", serif', "ui-serif, serif");
		expect(check(site("<h1>Hi</h1>", styles)).join("\n")).toMatch(
			/loads Literata Variable, but no font token uses it/,
		);
	});

	it("rejects a font that is not installed", () => {
		const styles = css("", '@import "@fontsource/inter";');
		expect(check(site("<h1>Hi</h1>", styles)).join("\n")).toMatch(
			/src\/styles\/global\.css:2 imports @fontsource\/inter, which is not installed/,
		);
	});

	it("accepts a brief-named family through Astro's font config", () => {
		const files = [
			{
				path: "src/styles/global.css",
				text: "@theme inline { --font-sans: var(--font-body-face); }",
			},
			{
				path: "src/layouts/SiteLayout.astro",
				text: '<Font cssVariable="--font-body-face" preload />',
			},
		];
		expect(
			checkSiteDesign({ files, config: "fonts: [{ name: 'Inter' }]" }, { requireTypeface: true }),
		).toEqual([]);
	});

	it("lists every tracked label above a heading, with lines", () => {
		const labels = Array.from(
			{ length: 6 },
			(_, i) => `<p class="kicker">Section ${i}</p>\n<h2>Heading ${i}</h2>`,
		).join("\n");
		const [problem] = check(site(labels, css(".kicker { letter-spacing: .12em; }")));
		expect(problem).toContain("6 small tracked labels above headings");
		for (let line = 1; line <= 11; line += 2) {
			expect(problem).toContain(`src/pages/index.astro:${line}`);
		}
	});

	it("does not count tracked text that labels no heading", () => {
		const nav = Array.from(
			{ length: 6 },
			(_, i) => `<a class="tracking-wider uppercase">L${i}</a>`,
		);
		expect(check(site(nav.join("\n")))).toEqual([]);
	});

	it.each([
		[
			"entities, fragments and numbers in copy",
			'<p>&#169; 2026 &#8212; &#8217; &#8212;</p><a href="/menu#beef">Beef</a> <a class="x" href="/y#face">Face</a> Room #204',
		],
		[
			"a responsive image's sizes",
			'<img sizes="(min-width: 768px) 50vw, 100vw" src="/a.jpg" alt="" />',
		],
		["slips named in comments", "<!-- min-h-svh rather than h-screen -->\n<h1>Home</h1>"],
		["an in-between weight", '<h1 class="font-[560]">Home</h1>'],
		["a Japanese note mark", "<p>※価格は税込</p>"],
	])("accepts %s", (_, page) => {
		expect(check(site(page))).toEqual([]);
	});

	it.each([
		[
			"a dark theme block",
			'[data-theme="dark"] { --site-ink: #eee; --site-muted: #ccc; --site-canvas: #111; --site-line: #333; }',
		],
		[
			"@theme with keyframes",
			"@theme { --color-a: #123; --color-b: #234; --color-c: #345; --color-d: #456; @keyframes glow { from { color: #fff; } } }",
		],
		[
			"photo outlines and gradient scrims",
			".photo { outline: 1px solid oklch(0 0 0 / 0.1); } .scrim { background: linear-gradient(to top, rgb(0 0 0 / 0.6), transparent); } .a { color: #123; } .b { color: #234; }",
		],
		[
			"the font token in a shorthand",
			".lead { font: 600 1.5rem/1.2 var(--font-sans); } /* never transition-all */",
		],
	])("accepts %s in CSS", (_, styles) => {
		expect(check(site("<h1>Home</h1>", css(styles)))).toEqual([]);
	});

	it("checks colour in frontmatter class maps and other src folders", () => {
		const page =
			'---\nconst tones = { a: "bg-[#111]", b: "bg-[#222]", c: "text-[#333]", d: "border-[#444]" };\n---\n<h1>Home</h1>';
		expect(check(site(page)).join("\n")).toContain("[colour] 4 colour literals");
		const section = { path: "src/sections/Hero.astro", text: "<p>✳</p>" };
		expect(check([...site("<h1>Home</h1>"), section]).join("\n")).toContain(
			"src/sections/Hero.astro:1",
		);
	});

	it("stays fast on large source", () => {
		const big = `<div>${'<svg><path d="M0 0 L10 10"/></svg> word '.repeat(7000)}</div>`;
		const components = Array.from({ length: 60 }, (_, i) => ({
			path: `src/components/C${i}.astro`,
			text: `<section class="py-8"><h2 class="text-heading">T</h2><p>${"text ".repeat(1600)}</p></section>`,
		}));
		const started = performance.now();
		check([...site(big), ...components]);
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it("reports ornaments, colour literals and slips", () => {
		const page =
			'<p>✳ Fresh</p><div style="color:#111;background:#222;border-color:#333;caret-color:#444" class="h-screen transition-all"></div>';
		const report = check(site(page)).join("\n");
		expect(report).toContain("[decoration] 1 ornament glyph");
		expect(report).toContain("[colour] 4 colour literals");
		expect(report).toContain("use min-h-svh");
		expect(report).toContain("transition only the properties that change");
	});
});

describe("font shelf", () => {
	it("matches the fonts installed in the scaffold", () => {
		const pkg = JSON.parse(readFileSync(join(scaffold, "package.json"), "utf8")) as {
			dependencies: Record<string, string>;
		};
		const installed = Object.keys(pkg.dependencies)
			.filter((name) => name.startsWith("@fontsource"))
			.sort();
		expect(installed).toEqual(FONT_SHELF.map((font) => `@fontsource-variable/${font.id}`).sort());
	});

	it("is listed in the skill's tokens reference", () => {
		const tokens = readFileSync(
			join(scaffold, ".agents/skills/site-design/references/tokens.md"),
			"utf8",
		);
		for (const font of FONT_SHELF) expect(tokens).toContain(`\`${font.id}\``);
	});
});

describe("design sources command", () => {
	function run(root: string) {
		const result = spawnSync("bash", ["-c", designSourcesCommand()], {
			cwd: root,
			encoding: "utf8",
		});
		expect(result.status).toBe(0);
		return JSON.parse(result.stdout) as {
			skill: boolean;
			files?: DesignSource[];
			skipped?: string[];
			config?: string;
		};
	}

	it("skips a site without the skill and reads one that has it", () => {
		const root = mkdtempSync(join(tmpdir(), "emdash-design-"));
		try {
			const write = (path: string, text: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), text);
			};
			write("src/pages/index.astro", "<h1>Home</h1>");
			write("src/styles/global.css", "body{}");
			write("src/pages/photo.png", "binary");
			write("src/sections/Hero.astro", "<h2>Hero</h2>");
			write("src/worker.ts", "export default {}");
			write("src/env.d.ts", "declare const x: 1;");
			write("src/components/Huge.astro", "x".repeat(300_000));
			write("astro.config.mjs", "export default {}");
			expect(run(root)).toEqual({ skill: false });

			write(DESIGN_SKILL_PATH, "# Site design");
			const read = run(root);
			expect(read.skill).toBe(true);
			expect(read.config).toBe("export default {}");
			expect(read.files?.map((file) => file.path).sort()).toEqual([
				"src/pages/index.astro",
				"src/sections/Hero.astro",
				"src/styles/global.css",
			]);
			expect(read.skipped).toEqual(["src/components/Huge.astro"]);
			expect(relative(root, join(root, read.files![0]!.path))).not.toMatch(/^\.\./);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("design check in the tools", () => {
	const page = '<p class="h-screen">✳</p>';
	function sandbox(
		files: DesignSource[],
		validate = { success: true, exitCode: 0, stdout: "typed", stderr: "" },
	) {
		const exec = vi.fn(async (command: string) =>
			command.includes("DESIGN_SOURCES")
				? {
						success: true,
						exitCode: 0,
						stdout: JSON.stringify({ skill: true, files, config: "" }),
						stderr: "",
					}
				: validate,
		);
		return {
			exec,
			readFile: vi.fn(async () => ({ success: true, content: "before" })),
			writeFile: vi.fn(async () => ({ success: true })),
			fetchPort: vi.fn(
				async () =>
					new Response("<!doctype html><html><body><h1>Finished site</h1></body></html>", {
						status: 200,
						headers: { "Content-Type": "text/html; charset=utf-8" },
					}),
			),
		};
	}
	const callbacks = {
		reloadPreview: async () => {},
		checkpointSite: async () => {},
		restartDevServer: async () => ({ success: true }),
		offerClone: () => ({ success: true }),
		capturePreview: vi.fn(),
	};

	it("fails validation with the design problems and the typecheck errors together", async () => {
		const box = sandbox(site(page), {
			success: false,
			exitCode: 1,
			stdout: "",
			stderr: "src/pages/index.astro:3 Type error",
		});
		const tools = createTools(box as never, callbacks as never);
		const result = await (
			tools.validate_site.execute as unknown as () => Promise<Record<string, string>>
		)();
		expect(result.success).toBe(false);
		expect(result.stderr).toContain("Design check failed");
		expect(result.stderr).toContain("ornament glyph");
		expect(result.stderr).toContain("Type error");
	});

	it("fails an otherwise passing validation on design problems", async () => {
		const tools = createTools(sandbox(site(page)) as never, callbacks as never);
		const result = await (
			tools.validate_site.execute as unknown as () => Promise<Record<string, unknown>>
		)();
		expect(result).toMatchObject({ success: false, exitCode: 1 });
		expect(String(result.stderr)).toContain("use min-h-svh");
	});

	it("passes a site whose design check passes", async () => {
		const tools = createTools(sandbox(site("<h1>Home</h1>")) as never, callbacks as never);
		const result = await (
			tools.validate_site.execute as unknown as () => Promise<Record<string, unknown>>
		)();
		expect(result).toMatchObject({ success: true });
		expect(String(result.stdout)).toContain("Design check passed");
	});

	it("returns design notes from a write to the public source without failing it", async () => {
		const tools = createTools(sandbox(site(page)) as never, callbacks as never);
		const write = tools.write_file.execute as unknown as (input: {
			path: string;
			content: string;
		}) => Promise<Record<string, unknown>>;
		const result = await write({ path: "src/pages/index.astro", content: page });
		expect(result).toMatchObject({ success: true, changed: true });
		expect(String(result.designNotes)).toContain("ornament glyph");
		expect(String(result.designNotes)).not.toContain("typeface");
	});

	it("limits write notes to problems in the files written", async () => {
		const files = [...site("<h1>Home</h1>"), { path: "src/components/Old.astro", text: page }];
		const tools = createTools(sandbox(files) as never, callbacks as never);
		const write = tools.write_file.execute as unknown as (input: {
			path: string;
			content: string;
		}) => Promise<Record<string, unknown>>;
		expect(
			await write({ path: "src/pages/index.astro", content: "<h1>Home</h1>" }),
		).not.toHaveProperty("designNotes");
	});

	it("says when the design check could not run instead of passing silently", async () => {
		const box = sandbox(site("<h1>Home</h1>"));
		box.exec.mockImplementation(async (command: string) =>
			command.includes("DESIGN_SOURCES")
				? { success: true, exitCode: 0, stdout: '{"skill":true,"files":[{"path"', stderr: "" }
				: { success: true, exitCode: 0, stdout: "typed", stderr: "" },
		);
		const tools = createTools(box as never, callbacks as never);
		const result = await (
			tools.validate_site.execute as unknown as () => Promise<Record<string, unknown>>
		)();
		expect(String(result.stdout)).toContain("Design check could not run");
	});

	it("refuses to write the skill file that turns the check on", async () => {
		const tools = createTools(sandbox(site("<h1>Home</h1>")) as never, callbacks as never);
		const write = tools.write_file.execute as unknown as (input: {
			path: string;
			content: string;
		}) => Promise<Record<string, unknown>>;
		await expect(write({ path: DESIGN_SKILL_PATH, content: "" })).resolves.toMatchObject({
			success: false,
			error: expect.stringContaining("protected"),
		});
	});

	it("adds no notes when the source is clean or the write is elsewhere", async () => {
		const clean = createTools(sandbox(site("<h1>Home</h1>")) as never, callbacks as never);
		const write = clean.write_file.execute as unknown as (input: {
			path: string;
			content: string;
		}) => Promise<Record<string, unknown>>;
		expect(
			await write({ path: "src/pages/index.astro", content: "<h1>Home</h1>" }),
		).not.toHaveProperty("designNotes");
		const box = sandbox(site(page));
		const other = createTools(box as never, callbacks as never);
		const writeOther = other.write_file.execute as unknown as (input: {
			path: string;
			content: string;
		}) => Promise<Record<string, unknown>>;
		const elsewhere = await writeOther({ path: "public/robots.txt", content: "User-agent: *" });
		expect(elsewhere).toMatchObject({ success: true, changed: true });
		expect(elsewhere).not.toHaveProperty("designNotes");
		expect(
			box.exec.mock.calls.some(([command]) => String(command).includes("DESIGN_SOURCES")),
		).toBe(false);
	});
});
