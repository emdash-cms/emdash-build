import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, vi } from "vitest";
import { SessionCheckpoints } from "../src/worker/builder/checkpoints.js";
import type { SandboxExecOptions, SandboxExecResult } from "../src/worker/sandbox-ops.js";
import {
	SNAPSHOT_GIT_DIR,
	SNAPSHOT_PATH,
	snapshotCloneCommand,
} from "../src/worker/session-snapshot.js";
import { SITE_PATH } from "../src/worker/tools.js";

function write(path: string, content: string | Buffer): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const PAGE = "src/pages/index.astro";

/**
 * The saved versions of one site: the real checkpoints, git, tar and sqlite3,
 * with the container's paths moved under a temporary directory.
 */
class Project {
	readonly root = mkdtempSync(join(tmpdir(), "emdash-history-"));
	readonly repository = join(this.root, "repository.git");
	readonly container = join(this.root, "container");
	readonly log: string[] = [];
	/** Stands in for a command, or runs it with `run`. */
	intercept?: (
		command: string,
		run: () => Promise<SandboxExecResult>,
	) => Promise<SandboxExecResult> | undefined;
	private error?: string;
	private phase?: string;
	private generation = 0;
	private checkpoints = this.builder();

	constructor() {
		this.createRepository();
		// GNU timeout and util-linux flock are in the container but not on every test host.
		write(
			join(this.root, "bin/timeout"),
			'#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nexec "$@"\n',
		);
		write(
			join(this.root, "bin/flock"),
			'#!/usr/bin/perl\nuse Fcntl qw(:flock);\nopen(my $fh, ">>&=", $ARGV[-1]) or die "flock: $!\\n";\nflock($fh, LOCK_EX) or die "flock: $!\\n";\n',
		);
		chmodSync(join(this.root, "bin/timeout"), 0o755);
		chmodSync(join(this.root, "bin/flock"), 0o755);
		write(this.path(`${SITE_PATH}/package.json`), "{}");
		write(this.path(`${SITE_PATH}/.gitignore`), "node_modules\n");
		for (let index = 0; index < 20; index++) {
			write(this.path(`${SITE_PATH}/src/components/part-${index}.astro`), `part ${index}`);
		}
		mkdirSync(this.path("/tmp"), { recursive: true });
	}

	private builder(): SessionCheckpoints {
		return new SessionCheckpoints({
			sandbox: () => ({ exec: (command, options) => this.exec(command, options) }),
			previewGeneration: async () => ++this.generation,
			canSave: () => true,
			mintWriteAccess: async () => ({ remote: this.remote, token: "token", ttlSeconds: 900 }),
			readPhase: () => this.phase,
			writePhase: (phase) => (this.phase = phase),
			getError: () => this.error,
			setError: (error) => (this.error = error),
			status: () => {},
			log: (line) => this.log.push(line),
			uploaded: () => {},
		});
	}

	get remote(): string {
		return `file://${this.repository}`;
	}

	/** Where a path of the container is on this machine. */
	path(path: string): string {
		return `${this.container}${path}`;
	}

	exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
		const run = () =>
			new Promise<SandboxExecResult>((resolve) => {
				const moved = [SITE_PATH, SNAPSHOT_PATH, SNAPSHOT_GIT_DIR].reduce(
					(text, path) => text.replaceAll(path, this.path(path)),
					command,
				);
				const child = spawn("bash", ["-c", moved], {
					cwd: this.path(options.cwd ?? "/tmp"),
					env: {
						...process.env,
						...options.env,
						PATH: `${join(this.root, "bin")}:${process.env.PATH}`,
					},
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => (stdout += chunk));
				child.stderr.on("data", (chunk) => (stderr += chunk));
				child.on("close", (code) =>
					resolve({ success: code === 0, exitCode: code ?? 137, stdout, stderr }),
				);
			});
		return this.intercept?.(command, run) ?? run();
	}

	git(...args: string[]): string {
		return execFileSync("git", ["-C", this.repository, ...args], { encoding: "utf8" }).trim();
	}

	/** Keeps each push as the pack it arrived in, to measure it. */
	createRepository(): void {
		execFileSync("git", ["init", "-q", "--bare", this.repository]);
		this.git("config", "receive.unpackLimit", "1");
	}

	edit(content: string): void {
		write(this.path(`${SITE_PATH}/${PAGE}`), content);
	}

	/** Changes the page and saves the site; undefined once saved. */
	async save(content: string, options: { background?: boolean } = {}): Promise<string | undefined> {
		this.edit(content);
		return this.checkpoints.save(options);
	}

	restartBuilder(): void {
		this.checkpoints = this.builder();
	}

	settled(): Promise<void> {
		return this.checkpoints.drain();
	}

	/** The container stops and takes its disk along; the next one restores the site. */
	async sleep(): Promise<void> {
		rmSync(this.container, { recursive: true, force: true });
		mkdirSync(this.path("/tmp"), { recursive: true });
		mkdirSync(this.path("/home/user"), { recursive: true });
		const restored = await this.exec(
			snapshotCloneCommand(this.remote, SITE_PATH, SNAPSHOT_GIT_DIR),
		);
		if (!restored.success) throw new Error(restored.stderr);
		this.checkpoints.siteRestored();
	}

	/** Every version the repository can go back to, newest first. */
	versions(): string[] {
		return this.git("rev-list", "--first-parent", "main")
			.split("\n")
			.map((commit) => this.git("show", `${commit}:${PAGE}`));
	}

	/** What the pushes have sent so far. */
	sentBytes(): number {
		const packs = join(this.repository, "objects/pack");
		return readdirSync(packs)
			.filter((name) => name.endsWith(".pack"))
			.reduce((sum, name) => sum + statSync(join(packs, name)).size, 0);
	}

	remove(): void {
		rmSync(this.root, { recursive: true, force: true });
	}
}

const test = it.extend<{ project: Project }>({
	// Vitest reads a fixture's needs from this pattern, which has to be there even when empty.
	// eslint-disable-next-line no-empty-pattern
	project: async ({}, use) => {
		const project = new Project();
		await use(project);
		project.remove();
	},
});

// Real git, tar and sqlite3 round trips; slower than a unit test on a busy host.
describe.concurrent("a site's saved versions", { timeout: 60_000 }, () => {
	test("keeps every version, however many there are", async ({ project, expect }) => {
		const pages = Array.from({ length: 22 }, (_, index) => `version ${index}`);
		for (const page of pages) expect(await project.save(page)).toBeUndefined();

		expect(project.versions()).toEqual([...pages].reverse());
	});

	test("goes on from the same versions after the editor has slept", async ({ project, expect }) => {
		await project.save("one");
		await project.save("two");

		await project.sleep();
		expect(await project.save("three")).toBeUndefined();
		await project.sleep();
		expect(await project.save("four")).toBeUndefined();

		expect(project.versions()).toEqual(["four", "three", "two", "one"]);
	});

	test("sends only what changed in the first save after a sleep", async ({ project, expect }) => {
		// Photos do not compress.
		write(project.path(`${SITE_PATH}/.wrangler/state/photo`), randomBytes(512 * 1024));
		await project.save("one");
		const before = project.sentBytes();

		await project.sleep();
		await project.save("two");

		expect(before).toBeGreaterThan(512 * 1024);
		expect(project.sentBytes() - before).toBeLessThan(8 * 1024);
		expect(project.log).not.toContainEqual(expect.stringContaining("catching up"));
	});

	test("keeps earlier versions when an upload fails", async ({ project, expect }) => {
		await project.save("one");
		renameSync(project.repository, `${project.repository}.away`);
		expect(await project.save("two")).toBe("The latest session checkpoint could not be saved.");
		renameSync(`${project.repository}.away`, project.repository);

		expect(await project.save("three")).toBeUndefined();

		expect(project.versions()).toEqual(["three", "one"]);
	});

	/** The next upload lands, but the container never hears so. */
	function loseNextReply(project: Project, failure: Partial<SandboxExecResult>): void {
		const pushed = `${project.path(SNAPSHOT_GIT_DIR)}/refs/heads/pushed`;
		project.intercept = (command, run) => {
			if (!command.includes("git push")) return;
			project.intercept = undefined;
			const before = readFileSync(pushed);
			return run().then(() => {
				writeFileSync(pushed, before);
				return { success: false, exitCode: 128, stdout: "", stderr: "", ...failure };
			});
		};
	}

	test("keeps a version whose upload landed without its reply", async ({ project, expect }) => {
		await project.save("one");
		loseNextReply(project, { exitCode: 124 });
		expect(await project.save("two")).toBe("The latest session checkpoint could not be saved.");

		expect(await project.save("three")).toBeUndefined();

		expect(project.versions()).toEqual(["three", "two", "one"]);
		// It made that version itself, so there was nothing to download.
		expect(existsSync(`${project.path(SNAPSHOT_GIT_DIR)}/shallow`)).toBe(false);
	});

	test("adds a version once when its upload is tried again", async ({ project, expect }) => {
		await project.save("one");
		loseNextReply(project, { stderr: "send-pack: unexpected disconnect" });

		expect(await project.save("two")).toBeUndefined();

		expect(project.versions()).toEqual(["two", "one"]);
		expect(project.log).not.toContainEqual(expect.stringContaining("catching up"));
	});

	test("adds no version for a save that changed nothing", async ({ project, expect }) => {
		await project.save("one");

		expect(await project.save("one")).toBeUndefined();

		expect(project.versions()).toEqual(["one"]);
	});

	test("keeps both when a save is made while another uploads", async ({ project, expect }) => {
		await project.save("one");
		const arrived = join(project.root, "arrived");
		const held = join(project.root, "held");
		write(held, "");
		const hook = join(project.repository, "hooks/pre-receive");
		write(hook, `#!/bin/bash\ntouch '${arrived}'\nwhile [ -e '${held}' ]; do sleep 0.05; done\n`);
		chmodSync(hook, 0o755);

		// Each tool's save returns before its upload.
		await project.save("two", { background: true });
		await vi.waitUntil(() => existsSync(arrived), { timeout: 20_000 });
		await project.save("three", { background: true });
		rmSync(held);
		await project.settled();

		expect(project.versions()).toEqual(["three", "two", "one"]);
	});

	test("keeps earlier versions when the container's copy is damaged", async ({
		project,
		expect,
	}) => {
		await project.save("one");
		await project.save("two");
		rmSync(`${project.path(SNAPSHOT_GIT_DIR)}/objects`, { recursive: true, force: true });

		expect(await project.save("three")).toBeUndefined();

		expect(project.versions()).toEqual(["three", "two", "one"]);
	});

	test("fetches the newest version again when the container lost it", async ({
		project,
		expect,
	}) => {
		await project.save("one");
		await project.save("two");
		const newest = project.git("rev-parse", "main");
		rmSync(join(project.path(SNAPSHOT_GIT_DIR), "objects", newest.slice(0, 2), newest.slice(2)));

		expect(await project.save("three")).toBeUndefined();

		expect(project.versions()).toEqual(["three", "two", "one"]);
	});

	test("reports a save it could not add, and adds it with the next", async ({
		project,
		expect,
	}) => {
		await project.save("one");
		rmSync(project.path(SNAPSHOT_GIT_DIR), { recursive: true, force: true });
		// The repository cannot be reached just as the container asks what it has.
		project.intercept = (command, run) => {
			if (!command.includes("git ls-remote")) return;
			project.intercept = undefined;
			renameSync(project.repository, `${project.repository}.away`);
			return run().finally(() => renameSync(`${project.repository}.away`, project.repository));
		};
		expect(await project.save("two")).toBe("The latest session checkpoint could not be saved.");
		expect(project.log.at(-1)).toContain("does not appear to be a git repository");
		expect(project.versions()).toEqual(["one"]);

		expect(await project.save("three")).toBeUndefined();

		expect(project.versions()).toEqual(["three", "one"]);
	});

	test("recovers from a download of the newest version that was cut short", async ({
		project,
		expect,
	}) => {
		await project.save("one");
		await project.save("two");
		const directory = project.path(SNAPSHOT_GIT_DIR);
		rmSync(directory, { recursive: true, force: true });
		project.intercept = (command) => {
			if (!command.includes("git ls-remote")) return;
			project.intercept = undefined;
			// The commit and its root folder arrived; the files and the end of its history did not.
			for (const [type, object] of [
				["commit", "main"],
				["tree", "main^{tree}"],
			] as const) {
				const input = execFileSync("git", ["-C", project.repository, "cat-file", type, object]);
				execFileSync("git", ["-C", directory, "hash-object", "-t", type, "-w", "--stdin"], {
					input,
				});
			}
			write(join(directory, "shallow.lock"), "");
			return Promise.resolve({ success: false, exitCode: 124, stdout: "", stderr: "" });
		};
		expect(await project.save("three")).toBe("The latest session checkpoint could not be saved.");

		// A builder that restarted since knows nothing of the failure.
		project.restartBuilder();
		expect(await project.save("four")).toBeUndefined();

		expect(project.versions()).toEqual(["four", "two", "one"]);
	});

	test("replaces a copy of the history that cannot be repaired", async ({ project, expect }) => {
		await project.save("one");
		// Git takes an empty ref for a broken one, and refuses to update it.
		write(join(project.path(SNAPSHOT_GIT_DIR), "refs/heads/pushed"), "");
		expect(await project.save("two")).toBe("The latest session checkpoint could not be saved.");

		expect(await project.save("three")).toBeUndefined();

		expect(project.versions()).toEqual(["three", "one"]);
	});

	test("notices when part of the newest version is missing", async ({ project, expect }) => {
		await project.save("one");
		await project.save("two");
		// Version two names a version that is no longer here.
		const older = project.git("rev-parse", "main~1");
		rmSync(join(project.path(SNAPSHOT_GIT_DIR), "objects", older.slice(0, 2), older.slice(2)));

		await project.save("three");
		expect(await project.save("four")).toBeUndefined();

		expect(project.versions().slice(-2)).toEqual(["two", "one"]);
		expect(project.versions()[0]).toBe("four");
	});

	test("keeps a good copy of the history when the repository refuses a save", async ({
		project,
		expect,
	}) => {
		await project.save("one");
		rmSync(project.path(SNAPSHOT_GIT_DIR), { recursive: true, force: true });
		const hook = join(project.repository, "hooks/pre-receive");
		write(hook, "#!/bin/bash\nexit 1\n");
		chmodSync(hook, 0o755);
		const caughtUp = () => project.log.filter((line) => line.includes("catching up")).length;

		expect(await project.save("two")).toBeDefined();
		expect(await project.save("three")).toBeDefined();
		// Each time would download the whole site.
		expect(caughtUp()).toBe(1);

		rmSync(hook);
		expect(await project.save("four")).toBeUndefined();
		expect(project.versions()).toEqual(["four", "one"]);
	});

	test("keeps a good copy of the history when the repository does not answer", async ({
		project,
		expect,
	}) => {
		await project.save("one");
		loseNextReply(project, { exitCode: 124 });
		await project.save("two");
		project.intercept = (command, run) => {
			if (!command.includes("git ls-remote")) return;
			project.intercept = undefined;
			renameSync(project.repository, `${project.repository}.away`);
			return run().finally(() => renameSync(`${project.repository}.away`, project.repository));
		};
		expect(await project.save("three")).toBeDefined();

		expect(await project.save("four")).toBeUndefined();

		expect(project.versions()).toEqual(["four", "two", "one"]);
		expect(existsSync(`${project.path(SNAPSHOT_GIT_DIR)}/shallow`)).toBe(false);
	});

	test("goes on from a restored history after a failure before the sleep", async ({
		project,
		expect,
	}) => {
		await project.save("one");
		write(join(project.path(SNAPSHOT_GIT_DIR), "refs/heads/pushed"), "");
		expect(await project.save("two")).toBeDefined();
		await project.sleep();
		project.log.length = 0;

		expect(await project.save("three")).toBeUndefined();

		expect(project.log).not.toContainEqual(expect.stringContaining("catching up"));
		expect(project.versions()).toEqual(["three", "one"]);
	});

	test("says why the repository refused a save", async ({ project, expect }) => {
		await project.save("one");
		const hook = join(project.repository, "hooks/pre-receive");
		write(hook, "#!/bin/bash\necho 'this push is too large' >&2\nexit 1\n");
		chmodSync(hook, 0o755);

		expect(await project.save("two")).toBe("The latest session checkpoint could not be saved.");

		expect(project.log.at(-1)).toContain("this push is too large");
		expect(project.log.at(-1)).toContain("[remote rejected]");
	});

	test("starts again only in a repository that has no versions", async ({ project, expect }) => {
		await project.save("one");
		await project.save("two");
		await project.sleep();
		// The repository was deleted, and made again by the next save.
		rmSync(project.repository, { recursive: true, force: true });
		project.createRepository();

		expect(await project.save("three")).toBeUndefined();
		expect(await project.save("four")).toBeUndefined();

		expect(project.versions()).toEqual(["four", "three"]);
		// The container only had version two, which names a version this repository lacks.
		const copy = join(project.root, "copy");
		execFileSync("git", ["clone", "-q", project.remote, copy]);
		execFileSync("git", ["-C", copy, "fsck", "--full"], { stdio: "pipe" });
		expect(existsSync(join(copy, PAGE))).toBe(true);
	});
});
