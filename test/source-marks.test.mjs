import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@astrojs/compiler-rs";
import { resolveConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markSource, sourceMarks } from "../preview-config/source-marks.mjs";

const mark = (code) => markSource(code, "src/a.astro", parse);

describe("marking a page's source", () => {
	it.each([
		["an element", "<p>Hi</p>", '<p data-eb="src/a.astro:1:1">Hi</p>'],
		[
			"line and column, after text of any script",
			"---\nconst a = 1;\n---\n<b>é🎉</b><i\n\tclass='x'>ok</i>",
			`---\nconst a = 1;\n---\n<b data-eb="src/a.astro:4:1">é🎉</b><i data-eb="src/a.astro:4:11"\n\tclass='x'>ok</i>`,
		],
		[
			"a component by where it is used",
			"<Card><Ui.Row /></Card>",
			'<Card data-eb-at="src/a.astro:1:1"><Ui.Row data-eb-at="src/a.astro:1:7" /></Card>',
		],
		[
			"a component after its type argument",
			"<List<string> items={x} />",
			'<List<string> data-eb-at="src/a.astro:1:1" items={x} />',
		],
		[
			"an element inside an expression",
			"{list.map((x) => <li>{x.name}</li>)}",
			'{list.map((x) => <li data-eb="src/a.astro:1:18">{x.name}</li>)}',
		],
		[
			"an svg but not its shapes",
			'<svg><path d="M0 0"/></svg>',
			'<svg data-eb="src/a.astro:1:1"><path d="M0 0"/></svg>',
		],
		[
			"nothing that is page plumbing",
			"<html><head><title>T</title></head><body><Fragment><slot /></Fragment><template></template><script>1</script><style>p{}</style>\n<p>a</p></body></html>",
			'<html><head><title>T</title></head><body><Fragment><slot /></Fragment><template></template><script>1</script><style>p{}</style>\n<p data-eb="src/a.astro:2:1">a</p></body></html>',
		],
	])("marks %s", (_name, code, marked) => {
		expect(mark(code)).toBe(marked);
	});

	it("leaves a file alone when it cannot be parsed or has nothing to mark", () => {
		expect(mark("<p>{</p>")).toBeUndefined();
		expect(mark("---\nconst a = 1;\n---\n<slot />")).toBeUndefined();
	});
});

describe("the CMS field an element shows", () => {
	const field = (code) => /data-eb-f="([^"]*)"/.exec(mark(code) ?? "")?.[1];

	it.each([
		["<p>{x.data.price}</p>", "price"],
		["<p>\n\t{x?.data.price}\n</p>", "price"],
		['<p>{x.data.price ?? "Free"}</p>', "price"],
		['<p>{x?.data.price || "Free"}</p>', "price"],
		["<p>{x.data.photo && <Image image={x.data.photo} />}</p>", "photo"],
		["---\nconst price = x.data.price;\n---\n<p>{price}</p>", "price"],
		["---\nconst data = x?.data;\n---\n<p>{data.price}</p>", "price"],
		["---\nconst { price: cost } = x.data;\n---\n<p>{cost}</p>", "price"],
	])("is named in %j", (code, name) => {
		expect(field(code)).toBe(name);
	});

	it.each([
		"<p>From {x.data.price}</p>",
		"<p>{x.data.price}{x.data.unit}</p>",
		"<p>{format(x.data.price)}</p>",
		"<p>{x.price}</p>",
		"---\nconst data = x.data;\n---\n<p>{data}</p>",
		"<Price>{x.data.price}</Price>",
	])("is not claimed in %j", (code) => {
		expect(field(code)).toBeUndefined();
	});
});

describe("the preview's config", () => {
	let root;
	const link = (path, target) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		symlinkSync(target, join(root, path));
	};
	const write = (path, content) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	};
	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "emdash-marks-")));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** The compiler where a site has it: a dependency of Astro's own Vite plugin. */
	function installCompiler() {
		const astro = "node_modules/astro";
		const plugin = `${astro}/node_modules/@astrojs/vite-plugin-astro`;
		write(`${astro}/package.json`, '{"name":"astro"}');
		write(`${plugin}/package.json`, '{"name":"@astrojs/vite-plugin-astro","main":"index.js"}');
		write(`${plugin}/index.js`, "");
		link(
			`${plugin}/node_modules/@astrojs/compiler-rs`,
			fileURLToPath(new URL("../node_modules/@astrojs/compiler-rs", import.meta.url)),
		);
	}
	async function transform(path, { environment = "ssr", code = "<p>Hi</p>" } = {}) {
		const plugin = sourceMarks();
		await plugin.configResolved({ root });
		const id = join(root, path);
		if (!plugin.transform.filter.id.test(id)) return undefined;
		return plugin.transform.handler.call({ environment: { name: environment } }, code, id)?.code;
	}

	it("marks the site's own pages with the site's own compiler", async () => {
		installCompiler();

		expect(await transform("src/pages/[slug].astro")).toBe(
			'<p data-eb="src/pages/[slug].astro:1:1">Hi</p>',
		);
	});

	it("leaves packages, other files and the browser's modules alone", async () => {
		installCompiler();

		expect(await transform("node_modules/emdash/src/Image.astro")).toBeUndefined();
		expect(await transform("src/a.astro?astro&type=style&index=0&lang.css")).toBeUndefined();
		expect(await transform("src/a.astro", { environment: "client" })).toBeUndefined();
	});

	it("does nothing on a site without that compiler", async () => {
		expect(await transform("src/pages/index.astro")).toBeUndefined();
	});

	it("marks only what a dev server serves, never a build", async () => {
		const plugins = async (command) => {
			const config = await resolveConfig(
				{ configFile: false, root, plugins: [sourceMarks()] },
				command,
			);
			return config.plugins.map((plugin) => plugin.name);
		};

		expect(await plugins("serve")).toContain("emdash-build:source-marks");
		expect(await plugins("build")).not.toContain("emdash-build:source-marks");
	});

	it("adds the marks to the site's own config, read again on each start", () => {
		const preview = new URL("../preview-config/astro.config.mjs", import.meta.url);
		// In Node itself, as Astro loads it: Vitest drops the query that loads a file again.
		write(
			"start.mjs",
			`import { writeFileSync } from "node:fs";
			import { setTimeout } from "node:timers/promises";
			const start = async (site) => {
				writeFileSync("astro.config.mjs", "export default " + site);
				await setTimeout(5);
				const { default: config } = await import("${preview.href}?t=" + Date.now());
				const seen = { base: config.base, integrations: config.integrations.map((i) => i.name) };
				config.integrations.at(-1).hooks["astro:config:setup"]({
					addWatchFile: (file) => (seen.watched = file.href),
					updateConfig: ({ vite }) => (seen.plugins = vite.plugins.map((p) => p.name)),
				});
				return seen;
			};
			console.log(JSON.stringify([
				await start('{ base: "/a", integrations: [{ name: "own" }] }'),
				await start('{ base: "/b" }'),
			]));`,
		);

		const { stdout, stderr } = spawnSync("node", ["start.mjs"], { cwd: root, encoding: "utf8" });

		const added = {
			watched: pathToFileURL(join(root, "astro.config.mjs")).href,
			plugins: ["emdash-build:source-marks"],
		};
		expect(stderr).toBe("");
		expect(JSON.parse(stdout)).toEqual([
			{ base: "/a", integrations: ["own", "emdash-build"], ...added },
			{ base: "/b", integrations: ["emdash-build"], ...added },
		]);
	});
});
