/**
 * The site-design skill's mechanical rules
 * (`prototype/builder-cloudflare/.agents/skills/site-design`), checked in the
 * Worker so the model cannot read or edit the check from the sandbox.
 * `validate_site` fails on these problems; the write tools report them as notes.
 *
 * Every pass is linear in the size of the source: the check runs inside the
 * BuilderAgent after each write.
 */

/** Variable fonts installed in the scaffold image. Keep in step with its package.json. */
export const FONT_SHELF = [
	{ id: "bodoni-moda", family: "Bodoni Moda Variable" },
	{ id: "crimson-pro", family: "Crimson Pro Variable" },
	{ id: "eb-garamond", family: "EB Garamond Variable" },
	{ id: "literata", family: "Literata Variable" },
	{ id: "newsreader", family: "Newsreader Variable" },
	{ id: "source-serif-4", family: "Source Serif 4 Variable" },
	{ id: "albert-sans", family: "Albert Sans Variable" },
	{ id: "archivo", family: "Archivo Variable" },
	{ id: "atkinson-hyperlegible-next", family: "Atkinson Hyperlegible Next Variable" },
	{ id: "dm-sans", family: "DM Sans Variable" },
	{ id: "hanken-grotesk", family: "Hanken Grotesk Variable" },
	{ id: "instrument-sans", family: "Instrument Sans Variable" },
	{ id: "jost", family: "Jost Variable" },
	{ id: "onest", family: "Onest Variable" },
	{ id: "public-sans", family: "Public Sans Variable" },
	{ id: "red-hat-text", family: "Red Hat Text Variable" },
	{ id: "schibsted-grotesk", family: "Schibsted Grotesk Variable" },
	{ id: "source-sans-3", family: "Source Sans 3 Variable" },
	{ id: "big-shoulders-display", family: "Big Shoulders Display Variable" },
	{ id: "bricolage-grotesque", family: "Bricolage Grotesque Variable" },
	{ id: "syne", family: "Syne Variable" },
	{ id: "unbounded", family: "Unbounded Variable" },
	{ id: "jetbrains-mono", family: "JetBrains Mono Variable" },
] as const;

/** Path that marks a site built with the skill. Sites without it are not checked. */
export const DESIGN_SKILL_PATH = ".agents/skills/site-design/SKILL.md";

/** Builder-managed source under `src/` that the check skips. */
const NOT_DESIGN_SOURCE = new Set(["src/worker.ts", "src/live.config.ts"]);

/** Whether a site-relative path is public-site source the check reads. */
export function isDesignSource(path: string): boolean {
	return (
		path.startsWith("src/") &&
		/\.(astro|css|js|mjs|ts)$/.test(path) &&
		!path.endsWith(".d.ts") &&
		!NOT_DESIGN_SOURCE.has(path)
	);
}

export interface DesignSource {
	/** Site-relative path, such as `src/pages/index.astro`. */
	path: string;
	text: string;
}

export interface DesignCheckInput {
	files: DesignSource[];
	/** The site's `astro.config.mjs`, or "" when it could not be read. */
	config: string;
}

export interface DesignCheckOptions {
	/**
	 * Whether to require a loaded typeface. Off for notes after a write: the
	 * layout or stylesheet that loads the font may not be written yet.
	 */
	requireTypeface: boolean;
}

const SHELF_BY_ID = new Map<string, (typeof FONT_SHELF)[number]>(FONT_SHELF.map((f) => [f.id, f]));
const SHELF_LIST = FONT_SHELF.map((f) => f.id).join(", ");

/** Line starts of a text, for mapping offsets to line numbers without rescanning. */
function lineIndex(text: string): (index: number) => number {
	const starts = [0];
	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
	return (index) => {
		let low = 0;
		let high = starts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (starts[mid]! <= index) low = mid;
			else high = mid - 1;
		}
		return low + 1;
	};
}

const lines = new WeakMap<DesignSource, (index: number) => number>();
function where(file: DesignSource, index: number): string {
	let line = lines.get(file);
	if (!line) lines.set(file, (line = lineIndex(file.text)));
	return `${file.path}:${line(index)}`;
}
const list = (hits: string[], max = 6) =>
	hits.slice(0, max).join(", ") + (hits.length > max ? ` and ${hits.length - max} more` : "");

/** Blank each range (sorted, not overlapping) to spaces, keeping newlines so offsets still map to lines. */
function blankRanges(text: string, ranges: Array<[number, number]>): string {
	return spliceRanges(text, ranges, (start, end) => text.slice(start, end).replace(/[^\n]/g, " "));
}

/** Rebuild `base` with each range (sorted, not overlapping) replaced, in one pass. */
function spliceRanges(
	base: string,
	ranges: Array<[number, number]>,
	replace: (start: number, end: number) => string,
): string {
	const parts: string[] = [];
	let at = 0;
	for (const [start, end] of ranges) {
		if (start < at) continue;
		parts.push(base.slice(at, start), replace(start, end));
		at = end;
	}
	parts.push(base.slice(at));
	return parts.join("");
}

const blankComments = (css: string) =>
	css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));

interface CssRule {
	/** Offset where the selector starts. */
	start: number;
	/** Offset just past the closing brace. */
	end: number;
	selector: string;
	/** The block's own text, nested blocks included. */
	body: string;
	/** Whether the block holds another block (an @media or @theme with keyframes). */
	nested: boolean;
}

/** Every CSS block, outer before inner, in one pass. Comments must already be blank. */
function cssRules(css: string): CssRule[] {
	const rules: CssRule[] = [];
	const stack: Array<{ start: number; open: number; nested: boolean }> = [];
	let boundary = 0;
	for (let i = 0; i < css.length; i++) {
		const char = css[i];
		if (char === "{") {
			const parent = stack[stack.length - 1];
			if (parent) parent.nested = true;
			stack.push({ start: boundary, open: i, nested: false });
			boundary = i + 1;
		} else if (char === "}") {
			const rule = stack.pop();
			if (rule) {
				rules.push({
					start: rule.start,
					end: i + 1,
					selector: css.slice(rule.start, rule.open).trim(),
					body: css.slice(rule.open + 1, i),
					nested: rule.nested,
				});
			}
			boundary = i + 1;
		} else if (char === ";") {
			boundary = i + 1;
		}
	}
	return rules.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** A block that only sets tokens: `:root`, `@theme`, `@font-face`, or a rule of custom properties alone (a dark theme). */
function isTokenBlock(rule: CssRule): boolean {
	if (/^(?::root\b|@theme\b|@font-face\b)/.test(rule.selector)) return true;
	if (rule.nested) return false;
	const declarations = rule.body
		.split(";")
		.map((d) => d.trim())
		.filter(Boolean);
	return declarations.length > 0 && declarations.every((d) => d.startsWith("--"));
}

/** CSS with comments and token blocks blanked, plus the innermost rules outside them. */
function analyseCss(css: string): { text: string; rules: CssRule[] } {
	const text = blankComments(css);
	const tokens: Array<[number, number]> = [];
	const rules: CssRule[] = [];
	for (const rule of cssRules(text)) {
		const inside = tokens.length > 0 && rule.start < tokens[tokens.length - 1]![1];
		if (inside) continue;
		if (isTokenBlock(rule)) tokens.push([rule.start, rule.end]);
		else if (!rule.nested) rules.push(rule);
	}
	return { text: blankRanges(text, tokens), rules };
}

interface FileView {
	file: DesignSource;
	/** The file's CSS (whole .css files, or an .astro file's <style> blocks), token blocks blanked, at the original offsets. */
	css: string;
	rules: CssRule[];
	/** An .astro file's markup and frontmatter with comments blanked; "" for other files. */
	markup: string;
}

function viewOf(file: DesignSource): FileView {
	if (file.path.endsWith(".css")) {
		const { text, rules } = analyseCss(file.text);
		return { file, css: text, rules, markup: "" };
	}
	if (!file.path.endsWith(".astro")) return { file, css: "", rules: [], markup: "" };
	let css = file.text.replace(/[^\n]/g, " ");
	const rules: CssRule[] = [];
	for (const m of file.text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
		const start = m.index + m[0].indexOf(">") + 1;
		const block = analyseCss(m[1]!);
		css = css.slice(0, start) + block.text + css.slice(start + block.text.length);
		for (const rule of block.rules)
			rules.push({ ...rule, start: rule.start + start, end: rule.end + start });
	}
	let markup = file.text
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, (m) => m.replace(/[^\n]/g, " "))
		.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "))
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
		.replace(/^[\t ]*\/\/.*$/gm, (m) => m.replace(/[^\n]/g, " "));
	// Responsive image sizes say `100vw` correctly.
	markup = markup.replace(/\bsizes=(["'])[^"']*\1/g, (m) => m.replace(/[^\n]/g, " "));
	return { file, css, rules, markup };
}

/**
 * Only the parts of an .astro file where a colour could be set: its CSS, its
 * frontmatter (class maps) and its class, style and paint attributes. Copy,
 * entities and links stay out.
 */
function colourScope(view: FileView): string {
	if (!view.file.path.endsWith(".astro")) return view.css;
	const ranges: Array<[number, number]> = [];
	const frontmatter = /^---\n[\s\S]*?\n---/.exec(view.markup);
	if (frontmatter) ranges.push([0, frontmatter[0].length]);
	const attribute = /\b(?:class(?::list)?|style|fill|stroke|color|bgcolor)=\{?(["'`])/g;
	for (const m of view.markup.matchAll(attribute)) {
		const start = m.index + m[0].length;
		const end = view.markup.indexOf(m[1]!, start);
		if (end !== -1) ranges.push([start, end]);
	}
	return spliceRanges(view.css, ranges, (start, end) => view.markup.slice(start, end));
}

/** Fontsource packages a stylesheet or component imports, with where each import is. */
function fontsourceImports(files: DesignSource[]) {
	const imports: Array<{ id: string; variable: boolean; at: string }> = [];
	for (const file of files) {
		const pattern = file.path.endsWith(".css")
			? /@import\s+(?:url\()?["']@fontsource(-variable)?\/([a-z0-9-]+)/g
			: /\bimport\s+["']@fontsource(-variable)?\/([a-z0-9-]+)/g;
		for (const m of file.text.matchAll(pattern)) {
			imports.push({ id: m[2]!, variable: Boolean(m[1]), at: where(file, m.index) });
		}
	}
	return imports;
}

function checkTypeface(input: DesignCheckInput, problems: string[]) {
	const { files, config } = input;
	const astro = files.filter((f) => f.path.endsWith(".astro"));
	const imports = fontsourceImports(files);
	const missing = imports.filter((i) => !i.variable || !SHELF_BY_ID.has(i.id));
	for (const miss of missing) {
		problems.push(
			`[type] ${miss.at} imports @fontsource${miss.variable ? "-variable" : ""}/${miss.id}, which is not installed. ` +
				`Import a family from the font shelf in references/tokens.md as @fontsource-variable/<id> (${SHELF_LIST}).`,
		);
	}
	const shelf = imports.filter((i) => i.variable && SHELF_BY_ID.has(i.id));
	const styled = files.filter((f) => f.path.endsWith(".css") || f.path.endsWith(".astro"));
	for (const font of shelf) {
		const { family } = SHELF_BY_ID.get(font.id)!;
		if (!styled.some((f) => f.text.includes(family))) {
			problems.push(
				`[type] ${font.at} loads ${family}, but no font token uses it. Set --font-sans (or --font-display) in @theme to "${family}" followed by a fallback such as serif or sans-serif.`,
			);
		}
	}
	const fontEntry = /\bfonts\s*:\s*\[\s*\{/.test(config);
	const fontTag = astro.some((f) => /<Font\b[^>]*cssVariable/.test(f.text));
	const fontFace = files.some((f) => /@font-face\s*\{[^}]*src\s*:\s*url\(/.test(f.text));
	if (!shelf.length && !missing.length && !fontFace && !(fontEntry && fontTag)) {
		problems.push(
			`[type] No chosen typeface is loaded${fontEntry ? " (astro.config.mjs has a fonts entry, but no layout renders <Font cssVariable=… />)" : ""}. ` +
				'Pick a family from the font shelf in references/tokens.md, add `@import "@fontsource-variable/<id>";` under `@import "tailwindcss";` in global.css, and point --font-sans in @theme at its family name.',
		);
	}
}

const BIG_TRACKING =
	/letter-spacing\s*:\s*(?:0?\.(?:0[5-9]|[1-9])\d*em|[1-9]\d*(?:\.\d+)?px|0?\.(?:0[5-9]|[1-9])\d*rem)/;
const TRACKING_UTILITY =
	/^tracking-(?:wider|widest|\[(?:0?\.(?:0[5-9]|[1-9])\d*em|\d+(?:\.\d+)?px)\])$/;

/** Problems with the site's design source, each with what to change. Empty when it passes. */
export function checkSiteDesign(input: DesignCheckInput, options: DesignCheckOptions): string[] {
	const problems: string[] = [];
	const files = input.files.filter((f) => isDesignSource(f.path));
	const views = files.map(viewOf);
	const astro = views.filter((v) => v.file.path.endsWith(".astro"));

	// 1. A chosen, self-hosted typeface.
	if (options.requireTypeface) checkTypeface({ files, config: input.config }, problems);

	// 2. Font stacks belong in @theme, once.
	const stackHits: string[] = [];
	for (const view of views) {
		for (const m of view.css.matchAll(/font(?:-family)?\s*:\s*([^;{}]*)/g)) {
			const value = m[1]!.trim();
			if (
				!value ||
				/^(var\(|inherit|initial|unset|revert)/.test(value) ||
				value.includes("var(--font")
			)
				continue;
			if (
				/^font\s*:/.test(m[0]) &&
				!/[a-z]\s*,|serif|sans|mono|Georgia|Arial|Helvetica|Times/.test(value)
			)
				continue;
			stackHits.push(where(view.file, m.index));
		}
		for (const m of view.markup.matchAll(
			/font-\[(?!var\(|\d|family-name:var\()[^\]]+\]|style="[^"]*font-family\s*:(?!\s*var\()/g,
		)) {
			stackHits.push(where(view.file, m.index));
		}
	}
	if (stackHits.length) {
		problems.push(
			`[type] ${stackHits.length} font stack(s) set outside @theme (${list(stackHits)}). Declare the faces once in @theme (--font-sans, --font-display) and use font-sans/font-display or var(--font-…).`,
		);
	}

	// 3. Colour comes from roles in :root, not literals scattered through the source.
	const colourHits: string[] = [];
	const literal =
		/(?<![&\w/.])#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\((?![^()]*var\()[^()]*\)/g;
	for (const view of views) {
		const scan = colourScope(view);
		for (const m of scan.matchAll(literal)) {
			// Shadows, outlines and gradients may keep their own literal; judge the one declaration.
			const start = Math.max(...[";", "{", "\n", '"'].map((c) => scan.lastIndexOf(c, m.index)));
			if (/shadow|stop-color|outline|gradient\(/i.test(scan.slice(start, m.index))) continue;
			colourHits.push(where(view.file, m.index));
		}
	}
	if (colourHits.length > 3) {
		problems.push(
			`[colour] ${colourHits.length} colour literals outside the tokens (${list(colourHits)}). Set every colour once as a role in :root (--site-canvas, -surface, -line, -ink, -muted, -brand, -brand-strong, -on-brand) and use bg-canvas, text-ink, border-line… or var(--site-…).`,
		);
	}

	// 4. Template chrome: a small tracked label above a heading.
	const trackedClasses = new Set<string>();
	for (const view of views) {
		for (const rule of view.rules) {
			if (!BIG_TRACKING.test(rule.body)) continue;
			for (const c of rule.selector.matchAll(/\.([\w-]+)/g)) trackedClasses.add(c[1]!);
		}
	}
	const tracked: string[] = [];
	for (const view of astro) {
		for (const m of view.markup.matchAll(/\bclass(?::list)?=\{?["'`]([^"'`]*)["'`]/g)) {
			const classes = m[1]!.split(/\s+/);
			if (!classes.some((c) => trackedClasses.has(c) || TRACKING_UTILITY.test(c))) continue;
			// A label counts when a heading follows it closely.
			const after = view.markup.slice(m.index + m[0].length, m.index + m[0].length + 400);
			if (/<h[1-6]\b/.test(after)) tracked.push(where(view.file, m.index));
		}
	}
	if (tracked.length > 4) {
		problems.push(
			`[chrome] ${tracked.length} small tracked labels above headings (${list(tracked, 10)}). A label above every heading is the template default. Delete the ones that only name a section, keep at most four that carry information (a date, a price, a category), and let headings stand alone.`,
		);
	}

	// 5. Ornament glyphs and arrows sprinkled as decoration.
	const ornaments: string[] = [];
	const arrows: string[] = [];
	for (const view of astro) {
		const markup = view.markup.replace(/^---[\s\S]*?---/, (m) => m.replace(/[^\n]/g, " "));
		for (const m of markup.matchAll(/[✳✱✲✴✵✶✷✸✹✺❋❊❉❈⁂✦✧❖]|&#(?:1003[5-9]|1004\d|10022|10023);/g)) {
			ornaments.push(where(view.file, m.index));
		}
		for (const m of markup.matchAll(/[↗↘↙↖→⟶➝➞➔]|&(?:rarr|nearr|searr);|&#(?:8594|8599|8600);/g)) {
			arrows.push(where(view.file, m.index));
		}
	}
	if (ornaments.length) {
		problems.push(
			`[decoration] ${ornaments.length} ornament glyph(s) such as ✳ (${list(ornaments)}). Delete them; spend the boldness on type, colour or one image instead.`,
		);
	}
	if (arrows.length > 2) {
		problems.push(
			`[decoration] ${arrows.length} arrow glyphs (${list(arrows)}). An arrow after every link is template chrome. Keep words alone; use a Phosphor icon (arrow-up-right, download-simple) only where it adds meaning.`,
		);
	}

	// 6. Common slips with one fix each, in markup and CSS (comments aside).
	const slips: Array<[RegExp, string]> = [
		[/\btransition-all\b|transition\s*:\s*all\b/, "transition only the properties that change"],
		[/\bh-screen\b|[^-]height\s*:\s*100vh/, "use min-h-svh or let content set the height"],
		[/\bw-screen\b|100vw/, "use w-full; 100vw scrolls sideways when scrollbars show"],
		[/\banimate-(?:pulse|ping|bounce)\b/, "remove looping attention animations"],
		[/\bbg-clip-text\b|background-clip\s*:\s*text/, "no gradient text"],
		[
			/fonts\.googleapis|fonts\.bunny|use\.typekit/,
			"load fonts from the font shelf instead of a CDN",
		],
		[/href=["']#["']/, "link to a real route or remove the link"],
		[
			/(?:\bease-in\b(?!-out)|cubic-bezier\(\s*0?\.4\s*,\s*0\s*,\s*1\s*,\s*1\s*\))/,
			"UI motion eases out: use var(--ease-out)",
		],
		[/\bscale-0\b|scale\(0\)/, "start an entrance at scale 0.95 with opacity 0, never 0"],
		[/maximum-scale|user-scalable/, "never block zoom"],
		[/\bbreak-all\b|word-break\s*:\s*break-all/, "use overflow-wrap: anywhere (wrap-anywhere)"],
	];
	const scanned = views
		.filter((v) => v.markup || v.file.path.endsWith(".css"))
		.map((v) => ({
			file: v.file,
			text: v.file.path.endsWith(".css") ? blankComments(v.file.text) : mergeCss(v),
		}));
	for (const [pattern, fix] of slips) {
		const hits: string[] = [];
		const global = new RegExp(pattern.source, "g");
		for (const { file, text } of scanned) {
			for (const m of text.matchAll(global)) hits.push(where(file, m.index));
		}
		if (hits.length) problems.push(`[slip] ${list(hits, 3)}: ${fix}.`);
	}

	return problems;
}

/** An .astro file's markup with its <style> CSS put back (comments blanked), for the slips pass. */
function mergeCss(view: FileView): string {
	const text = view.file.text;
	let merged = view.markup;
	for (const m of text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
		const start = m.index + m[0].indexOf(">") + 1;
		const css = blankComments(m[1]!);
		merged = merged.slice(0, start) + css + merged.slice(start + css.length);
	}
	return merged;
}

/** One report for the model; the problems are cut at `limit` characters. */
export function formatDesignProblems(problems: string[], limit = 3600): string {
	return (
		"Design check failed (site-design skill). Fix each item at the lines named:\n" +
		problems
			.map((p) => `- ${p}`)
			.join("\n")
			.slice(0, limit)
	);
}

export const DESIGN_CHECK_PASSED =
	"Design check passed: chosen type, colour roles, no template chrome or common slips.";
