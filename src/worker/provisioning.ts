/** Drain every disjoint required setup branch before surfacing the first failure. */
export async function drainProvisionTasks(tasks: readonly Promise<unknown>[]): Promise<void> {
	const settled = await Promise.allSettled(tasks);
	const failure = settled.find(
		(result): result is PromiseRejectedResult => result.status === "rejected",
	);
	if (!failure) return;
	throw failure.reason instanceof Error
		? failure.reason
		: new Error(`Provision preparation failed: ${String(failure.reason)}`);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

const ASTRO_CLI = "node_modules/astro/bin/astro.mjs";

/**
 * The Astro config the image starts a site with (`preview-config/`), from the
 * site directory: Astro joins `--config` to it, so the path must be relative.
 */
export const PREVIEW_CONFIG = "../.emdash-build/astro.config.mjs";

/** The package.json fields that decide which dependencies are installed. */
const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
	"pnpm",
	"overrides",
	"resolutions",
];

/**
 * Reads the scaffold's package.json on stdin and the site's at argv[1], and
 * exits 0 when their dependency fields match. A dependency added without
 * pnpm leaves the lockfile as it was.
 */
const SAME_DEPENDENCIES_SCRIPT = [
	'const { readFileSync } = require("node:fs");',
	`const fields = ${JSON.stringify(DEPENDENCY_FIELDS)};`,
	"const pick = (text) => JSON.stringify(fields.map((field) => JSON.parse(text)[field] ?? null));",
	"try {",
	'  process.exit(pick(readFileSync(0, "utf8")) === pick(readFileSync(process.argv[1], "utf8")) ? 0 : 1);',
	"} catch {",
	"  process.exit(1);",
	"}",
].join(" ");

/** Exit code of `layDownScaffoldCommand` when only the dependencies are missing. */
export const SCAFFOLD_WITHOUT_DEPENDENCIES = 3;

/**
 * Whether the site's `node_modules` is still the one the image installed for
 * the scaffold: pnpm keeps a copy of the lockfile it installed from.
 */
function hasScaffoldDependencies(scaffoldPath: string, sitePath: string): string {
	return (
		`cmp -s ${shellQuote(`${scaffoldPath}/pnpm-lock.yaml`)} ${shellQuote(`${sitePath}/node_modules/.pnpm/lock.yaml`)} && ` +
		`test -f ${shellQuote(`${sitePath}/${ASTRO_CLI}`)}`
	);
}

/**
 * Give the container its own copy of the Vite cache the image ships. Vite
 * renames directories in it when it adds a dependency, and overlayfs refuses
 * to rename one that is still the image's (EXDEV). `.own` marks a complete
 * copy, so one cut short starts over, and a copy whose swap was cut short is
 * put in place. Vite runs on the image's cache when it cannot be copied.
 */
const OWN_VITE_CACHE = [
	"cache=node_modules/.vite; own=node_modules/.vite.own",
	"if test -d $cache && ! test -e $cache/.own && ! test -e $own/.own; then " +
		"rm -rf $own; cp -a $cache $own && touch $own/.own || rm -rf $own; fi",
	"if test -e $own/.own; then rm -rf $cache && mv $own $cache; fi",
];

/**
 * Lay the blank scaffold down beside the dependencies the image keeps in the
 * site directory, replacing whatever an interrupted setup left there. Exits
 * `SCAFFOLD_WITHOUT_DEPENDENCIES` when those dependencies are not the
 * scaffold's, as in a container of an older image; pnpm installs them then.
 */
export function layDownScaffoldCommand(scaffoldPath: string, sitePath: string): string {
	const site = shellQuote(sitePath);
	return (
		`test -f ${shellQuote(`${scaffoldPath}/package.json`)} && mkdir -p ${site} && ` +
		`find ${site} -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} + && ` +
		`cp -a ${shellQuote(`${scaffoldPath}/.`)} ${site} && ` +
		`{ ${hasScaffoldDependencies(scaffoldPath, sitePath)} || ` +
		`{ rm -rf ${shellQuote(`${sitePath}/node_modules`)}; exit ${SCAFFOLD_WITHOUT_DEPENDENCIES}; }; }`
	);
}

/**
 * Keep the image's installed dependencies for a restored site when it still
 * depends on exactly the scaffold's packages, instead of linking every
 * package again. Its lockfile and its package.json dependency fields must
 * match the scaffold's. Exits 1 when they do not, with `node_modules` removed
 * for pnpm to install afresh.
 */
export function preparedDependenciesCommand(scaffoldPath: string, sitePath: string): string {
	const scaffold = (name: string) => shellQuote(`${scaffoldPath}/${name}`);
	const site = (name: string) => shellQuote(`${sitePath}/${name}`);
	return (
		`if cmp -s ${scaffold("pnpm-lock.yaml")} ${site("pnpm-lock.yaml")} && ` +
		`node -e ${shellQuote(SAME_DEPENDENCIES_SCRIPT)} ${site("package.json")} < ${scaffold("package.json")} && ` +
		`${hasScaffoldDependencies(scaffoldPath, sitePath)}; then exit 0; ` +
		`else rm -rf ${site("node_modules")}; exit 1; fi`
	);
}

/**
 * Start the site's dev server, from the site directory. `pnpm dev` first
 * checks the installed packages against package.json and installs what is
 * missing, which takes seconds; a site whose package files are the scaffold's
 * has nothing to check, so Astro starts directly. A container of an older
 * image has no preview config, and a site may keep its own under another name;
 * both start with the site's own.
 */
export function devServerCommand(scaffoldPath: string, env: Record<string, string> = {}): string {
	const unchanged = (name: string) => `cmp -s ${shellQuote(`${scaffoldPath}/${name}`)} ${name}`;
	const exports = Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`);
	return [
		...exports,
		...OWN_VITE_CACHE,
		`config=; if test -f ${PREVIEW_CONFIG} && test -f astro.config.mjs; then config="--config ${PREVIEW_CONFIG}"; fi`,
		`if ${unchanged("package.json")} && ${unchanged("pnpm-lock.yaml")} && ` +
			`cmp -s pnpm-lock.yaml node_modules/.pnpm/lock.yaml && test -f ${ASTRO_CLI}; then ` +
			`exec node ${ASTRO_CLI} dev --host 0.0.0.0 $config; fi`,
		"exec pnpm dev --host 0.0.0.0 $config",
	].join("\n");
}
