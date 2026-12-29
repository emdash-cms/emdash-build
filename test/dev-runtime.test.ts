import { createRequire } from "node:module";
import semver from "semver";
import { expect, it } from "vitest";

it("runs local previews on a workerd that can reuse a container connection after a 304", () => {
	// `vite dev` runs the workerd of the Cloudflare plugin's Miniflare. Before 1.20261223.1 it
	// failed the next request on a container connection whose first answer had no body.
	const plugin = createRequire(import.meta.resolve("@cloudflare/vite-plugin"));
	const miniflare = createRequire(plugin.resolve("miniflare"));
	const { version } = miniflare("workerd/package.json") as { version: string };
	expect(semver.gte(version, "1.20261223.1"), `workerd ${version}`).toBe(true);
});
