/**
 * Marks each element of a site's pages with where it is written, so that what
 * the owner points at in the preview leads straight to its code:
 *
 *   data-eb="src/pages/index.astro:17:3"     an HTML element
 *   data-eb-at="src/pages/index.astro:20:5"  a component, where it is used
 *   data-eb-f="price"                        the one CMS field the element shows
 */
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Page plumbing, and tags Astro treats differently once they carry an attribute. */
const UNMARKED = new Set([
	"html",
	"head",
	"body",
	"script",
	"style",
	"slot",
	"template",
	"Fragment",
]);

/** What a name or expression stands for when it is all of an entry's fields, not one of them. */
const ALL_FIELDS = Symbol("x.data");

const WRAPPERS = new Set([
	"ChainExpression",
	"ParenthesizedExpression",
	"TSAsExpression",
	"TSNonNullExpression",
]);

/** The field an expression shows (`x.data.price`), ALL_FIELDS for `x.data`, or undefined. */
function fieldOf(node, aliases) {
	if (!node) return undefined;
	if (WRAPPERS.has(node.type)) return fieldOf(node.expression, aliases);
	if (node.type === "Identifier") return aliases.get(node.name);
	if (node.type === "LogicalExpression") {
		// A guard names what it shows too: `x.data.photo && <Image image={x.data.photo} />`.
		return fieldOf(node.left, aliases) ?? fieldOf(node.right, aliases);
	}
	if (node.type !== "MemberExpression" || node.computed) return undefined;
	if (fieldOf(node.object, aliases) === ALL_FIELDS) return node.property.name;
	return node.property.name === "data" ? ALL_FIELDS : undefined;
}

/** What the file's variables stand for: `const { price } = x.data`, `const data = x.data`. */
function aliasesIn(ast) {
	const aliases = new Map();
	walk(ast, (node) => {
		if (node.type !== "VariableDeclarator") return;
		const field = fieldOf(node.init, aliases);
		if (!field) return;
		if (node.id.type === "Identifier") aliases.set(node.id.name, field);
		if (node.id.type !== "ObjectPattern" || field !== ALL_FIELDS) return;
		for (const { type, key, value } of node.id.properties) {
			if (type !== "Property") continue;
			const variable = value.type === "AssignmentPattern" ? value.left : value;
			if (variable.type === "Identifier") aliases.set(variable.name, key.name);
		}
	});
	return aliases;
}

/** Visit every node, parents first. A visitor that returns false skips what is inside. */
function walk(node, visit) {
	if (!node || typeof node !== "object") return;
	if (typeof node.type === "string" && visit(node) === false) return;
	for (const child of Object.values(node)) walk(child, visit);
}

function shownField(element, aliases) {
	const shown = element.children.filter(
		(child) => child.type !== "JSXText" || child.value.trim() !== "",
	);
	if (shown.length !== 1 || shown[0].type !== "JSXExpressionContainer") return undefined;
	const field = fieldOf(shown[0].expression, aliases);
	return field === ALL_FIELDS ? undefined : field;
}

function lineAndColumn(code, offset) {
	const before = code.slice(0, offset);
	return `${before.split("\n").length}:${offset - before.lastIndexOf("\n")}`;
}

/** The source with its elements marked, on the lines they were on; undefined to leave it as it is. */
export function markSource(code, file, parse) {
	const { ast, diagnostics } = parse(code);
	if (!ast || diagnostics.some(({ severity }) => severity === "error")) return undefined;
	const aliases = aliasesIn(ast);
	const marks = [];
	walk(ast, (node) => {
		if (node.type !== "JSXElement") return;
		const { name, start, typeArguments } = node.openingElement;
		// `<Ui.Row>` has no plain name.
		const tag = name.type === "JSXIdentifier" ? name.name : "";
		if (tag === "head") return false;
		if (UNMARKED.has(tag)) return;
		const at = `${file}:${lineAndColumn(code, start)}`;
		if (/^[a-z]/.test(tag)) {
			const field = shownField(node, aliases);
			const shows = field ? ` data-eb-f="${field}"` : "";
			marks.push({ offset: name.end, text: ` data-eb="${at}"${shows}` });
		} else {
			const { end } = typeArguments ?? name;
			marks.push({ offset: end, text: ` data-eb-at="${at}"` });
		}
		if (tag === "svg") return false;
	});
	if (marks.length === 0) return undefined;
	marks.sort((a, b) => a.offset - b.offset);
	let marked = "";
	let from = 0;
	for (const { offset, text } of marks) {
		marked += code.slice(from, offset) + text;
		from = offset;
	}
	return marked + code.slice(from);
}

/** The parser of the site's own Astro, reached the way pnpm links it; undefined on versions without it. */
async function siteParser(root) {
	try {
		const astro = createRequire(realpathSync(join(root, "node_modules/astro/package.json")));
		const plugin = createRequire(realpathSync(astro.resolve("@astrojs/vite-plugin-astro")));
		return (await import(plugin.resolve("@astrojs/compiler-rs"))).parse;
	} catch {
		return undefined;
	}
}

export function sourceMarks() {
	let root;
	let parse;
	return {
		name: "emdash-build:source-marks",
		apply: "serve",
		async configResolved(config) {
			root = config.root;
			parse = await siteParser(root);
		},
		transform: {
			order: "pre",
			filter: { id: /\/src\/.*\.astro$/ },
			handler(code, id) {
				// Packages have a `src` too.
				if (!parse || !id.startsWith(`${root}/src/`) || this.environment.name === "client") return;
				try {
					const marked = markSource(code, id.slice(root.length + 1), parse);
					return marked && { code: marked, map: null };
				} catch {
					// The page matters more than its marks.
					return undefined;
				}
			},
		},
	};
}
