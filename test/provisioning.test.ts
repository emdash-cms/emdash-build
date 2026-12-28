import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	devServerCommand,
	layDownScaffoldCommand,
	preparedDependenciesCommand,
	SCAFFOLD_WITHOUT_DEPENDENCIES,
} from "../src/worker/provisioning.js";

const LOCKFILE = "lockfileVersion: '9.0'\npackages: {}\n";
const ASTRO_CLI = "node_modules/astro/bin/astro.mjs";

let root: string;
let scaffold: string;
let site: string;

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const run = (command: string, cwd = root) =>
	spawnSync("bash", ["-c", command], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
	});

/** As the image has them: the scaffold's source, and its dependencies alone in the site directory. */
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "emdash-prepared-"));
	scaffold = join(root, "scaffold");
	site = join(root, "site");
	write(join(scaffold, "package.json"), '{"name":"scaffold"}');
	write(join(scaffold, "pnpm-lock.yaml"), LOCKFILE);
	write(join(scaffold, ".gitignore"), "node_modules\n");
	write(join(scaffold, "src/pages/index.astro"), "blank");
	write(join(site, ASTRO_CLI), 'console.log("astro", ...process.argv.slice(2))');
	write(join(site, "node_modules/.pnpm/lock.yaml"), LOCKFILE);
	write(join(site, "node_modules/.modules.yaml"), "storeDir: /tmp/pnpm-store/v10\n");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("laying down the blank site", () => {
	const layDown = () => run(layDownScaffoldCommand(scaffold, site)).status;

	it("puts the scaffold beside the image's dependencies", () => {
		expect(layDown()).toBe(0);

		expect(readdirSync(site).sort()).toEqual([
			".gitignore",
			"node_modules",
			"package.json",
			"pnpm-lock.yaml",
			"src",
		]);
		expect(existsSync(join(site, ASTRO_CLI))).toBe(true);
	});

	it("gives the container its own copy of the image's Vite cache, which Vite renames", () => {
		const cache = join(site, "node_modules/.vite/deps_ssr/_metadata.json");
		write(cache, "cache");
		write(join(site, "node_modules/.vite.own/half"), "left by an interrupted copy");
		const image = statSync(dirname(cache)).ino;

		expect(layDown()).toBe(0);

		expect(readFileSync(cache, "utf8")).toBe("cache");
		expect(statSync(dirname(cache)).ino).not.toBe(image);
		expect(readdirSync(join(site, "node_modules/.vite"))).toEqual(["deps_ssr"]);
		expect(existsSync(join(site, "node_modules/.vite.own"))).toBe(false);
	});

	it("removes what an interrupted setup left, its database included", () => {
		write(join(site, ".wrangler/state/v3/d1/db.sqlite"), "half set up");
		write(join(site, ".dev.vars"), "EMDASH_PREVIEW_URL=http://old");
		write(join(site, "src/pages/old.astro"), "old");

		expect(layDown()).toBe(0);

		expect(existsSync(join(site, ".wrangler"))).toBe(false);
		expect(existsSync(join(site, ".dev.vars"))).toBe(false);
		expect(readdirSync(join(site, "src/pages"))).toEqual(["index.astro"]);
	});

	it("asks for an install when the dependencies are not the scaffold's", () => {
		write(join(site, "node_modules/.pnpm/lock.yaml"), "packages: { other: {} }\n");

		expect(layDown()).toBe(SCAFFOLD_WITHOUT_DEPENDENCIES);
		// pnpm must not build on a tree it did not install.
		expect(existsSync(join(site, "node_modules"))).toBe(false);
		expect(existsSync(join(site, "package.json"))).toBe(true);
	});

	it("asks for an install in an image without them", () => {
		rmSync(site, { recursive: true });

		expect(layDown()).toBe(SCAFFOLD_WITHOUT_DEPENDENCIES);
		expect(existsSync(join(site, "package.json"))).toBe(true);
	});

	it("fails, touching nothing, when the image has no scaffold", () => {
		write(join(site, "package.json"), "existing");
		rmSync(scaffold, { recursive: true });

		expect([0, SCAFFOLD_WITHOUT_DEPENDENCIES]).not.toContain(layDown());
		expect(readFileSync(join(site, "package.json"), "utf8")).toBe("existing");
	});
});

describe("starting the dev server", () => {
	beforeEach(() => {
		cpSync(scaffold, site, { recursive: true });
		write(
			join(root, "bin/pnpm"),
			'#!/bin/bash\necho "pnpm $* store=$PNPM_CONFIG_STORE_DIR url=$EMDASH_PREVIEW_URL"\n',
		);
		chmodSync(join(root, "bin/pnpm"), 0o755);
	});
	const start = (env?: Record<string, string>) =>
		run(devServerCommand(scaffold, env), site).stdout.trim();

	it("starts Astro directly while the package files are the scaffold's", () => {
		expect(start()).toBe("astro dev --host 0.0.0.0");
	});

	it("lets pnpm install first once the site has its own dependencies", () => {
		write(join(site, "package.json"), '{"name":"scaffold","dependencies":{"sharp":"1"}}');

		expect(start({ EMDASH_PREVIEW_URL: "http://a'b" })).toBe(
			"pnpm dev --host 0.0.0.0 store=/tmp/pnpm-store url=http://a'b",
		);
	});

	it("lets pnpm repair an install that did not finish", () => {
		rmSync(join(site, "node_modules/.pnpm/lock.yaml"));

		expect(start()).toMatch(/^pnpm dev/);
	});

	it("gives pnpm no store when it installed the dependencies from its own", () => {
		write(join(site, "package.json"), "{}");
		write(join(site, "node_modules/.modules.yaml"), "storeDir: /home/user/.local/share/pnpm\n");

		expect(start()).toBe("pnpm dev --host 0.0.0.0 store= url=");
	});
});

describe("dependencies of a restored site", () => {
	const restored = (files: Record<string, string>) => {
		write(join(site, "package.json"), '{"name":"restored"}');
		write(join(site, "pnpm-lock.yaml"), LOCKFILE);
		for (const [name, content] of Object.entries(files)) write(join(site, name), content);
		return run(preparedDependenciesCommand(scaffold, site)).status;
	};
	const kept = () => existsSync(join(site, "node_modules"));

	it("keeps the image's when the lockfile is unchanged", () => {
		expect(restored({})).toBe(0);
		expect(kept()).toBe(true);
		expect(readFileSync(join(site, "package.json"), "utf8")).toContain("restored");
	});

	it("keeps them when only other package.json fields changed", () => {
		expect(restored({ "package.json": '{"scripts":{"check":"astro check"}}' })).toBe(0);
	});

	it("leaves an edited dependency set to pnpm install", () => {
		expect(restored({ "pnpm-lock.yaml": "packages: { extra: {} }\n" })).toBe(1);
		expect(kept()).toBe(false);
	});

	it("leaves dependencies declared outside the lockfile to pnpm install", () => {
		// The model added a dependency without pnpm, so the lockfile still matches.
		expect(restored({ "package.json": '{"dependencies":{"sharp":"^0.34.0"}}' })).toBe(1);
		expect(kept()).toBe(false);
	});

	it("does not trust a node_modules changed since the image was built", () => {
		expect(restored({ "node_modules/.pnpm/lock.yaml": "packages: { sharp: {} }\n" })).toBe(1);
		expect(kept()).toBe(false);
	});
});
