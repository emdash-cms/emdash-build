import { type Plugin, build } from "vite";

const QUERY = "?script";

/**
 * `import script from "./main.ts?script"` gives the module and all it imports as the text of one
 * small classic script, for the Worker to put into a page.
 */
export function pageScript(): Plugin {
	return {
		name: "emdash-page-script",
		enforce: "pre",
		async load(id) {
			if (!id.endsWith(QUERY)) return;
			const built = await build({
				configFile: false,
				envFile: false,
				publicDir: false,
				logLevel: "error",
				build: {
					write: false,
					target: "es2022",
					lib: { entry: id.slice(0, -QUERY.length), formats: ["iife"], name: "page" },
				},
			});
			const [bundle] = [built].flat();
			if (!bundle || !("output" in bundle)) throw new Error(`Nothing was built from ${id}`);
			const [chunk] = bundle.output;
			for (const file of chunk.moduleIds) this.addWatchFile(file);
			return `export default ${JSON.stringify(inlineable(chunk.code))}`;
		},
	};
}

/** Safe in a page of any encoding, and unable to end the script element it is in. */
const inlineable = (code: string) =>
	code
		.trim()
		.replace(/<(?=\/script|script|!--)/gi, "\\x3c")
		.replace(/[^\0-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
