import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	canReuseFinalSnapshotForTurn,
	canSkipFinalSnapshot,
	publishStagingCommand,
	SNAPSHOT_BEHIND,
	snapshotCatchUpCommand,
	snapshotCloneCommand,
	snapshotCommitCommand,
	snapshotPushCommand,
	snapshotStagingCommand,
} from "../src/worker/session-snapshot.js";

function sh(command: string): string {
	return execFileSync("bash", ["-c", command], { encoding: "utf8" });
}

function write(path: string, content = "x"): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

describe("session snapshot staging", () => {
	it("only skips a final copy when the last saved generation is still current", () => {
		expect(canSkipFinalSnapshot(4, 4, false)).toBe(true);
		expect(canSkipFinalSnapshot(4, 5, false)).toBe(false);
		expect(canSkipFinalSnapshot(undefined, 4, false)).toBe(false);
		expect(canSkipFinalSnapshot(4, undefined, false)).toBe(false);
		expect(canSkipFinalSnapshot(4, 4, true)).toBe(false);
	});

	it("does not reuse a snapshot after shell work, failures or recovery", () => {
		const safe = { kind: "follow-up", resumed: false, tools: {} };
		expect(canReuseFinalSnapshotForTurn(safe)).toBe(true);
		expect(canReuseFinalSnapshotForTurn({ ...safe, kind: "initial-build" })).toBe(false);
		expect(canReuseFinalSnapshotForTurn({ ...safe, resumed: true })).toBe(false);
		expect(
			canReuseFinalSnapshotForTurn({ ...safe, tools: { exec: { calls: 1, failures: 0 } } }),
		).toBe(false);
		expect(
			canReuseFinalSnapshotForTurn({ ...safe, tools: { write_file: { calls: 1, failures: 1 } } }),
		).toBe(false);
	});
	let root: string;
	let site: string;
	let snapshot: string;
	let publish: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "emdash-snapshot-"));
		site = join(root, "site");
		snapshot = join(root, "snapshot");
		publish = join(root, "publish");
		write(join(site, ".gitignore"), "node_modules\ndist\n.astro\n");
		write(join(site, "package.json"), "{}");
		write(join(site, "src/pages/index.astro"), "home");
		const database = join(site, ".wrangler/state/d1/db.sqlite");
		mkdirSync(dirname(database), { recursive: true });
		sh(`sqlite3 '${database}' 'CREATE TABLE content (id INTEGER)'`);
		write(join(site, ".wrangler/state/v3/r2/media/photo"), "photo");
		write(join(site, ".wrangler/state/v3/observability/trace.sqlite"), "trace");
		write(join(site, "node_modules/.pnpm/pkg/index.js"), "dependency");
		write(join(site, "node_modules/.pnpm/pkg/cache.sqlite"), "not a database");
		write(join(site, "node_modules/.astro/cache"), "volatile");
		write(join(site, "node_modules/.vite/cache"), "volatile");
		write(join(site, "dist/index.html"), "built");
		write(join(site, ".astro/types.d.ts"), "generated");
		write(join(site, ".git/HEAD"), "ref: refs/heads/main\n");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("stages persisted site state without dependencies or build output", () => {
		write(join(snapshot, "stale.txt"), "left from the previous checkpoint");

		sh(snapshotStagingCommand(site, snapshot));

		expect(existsSync(join(snapshot, "src/pages/index.astro"))).toBe(true);
		expect(existsSync(join(snapshot, ".wrangler/state/d1/db.sqlite"))).toBe(true);
		expect(existsSync(join(snapshot, ".wrangler/state/v3/r2/media/photo"))).toBe(true);
		expect(existsSync(join(snapshot, ".wrangler/state/v3/observability/trace.sqlite"))).toBe(false);
		expect(existsSync(join(snapshot, ".gitignore"))).toBe(true);
		expect(existsSync(join(snapshot, "stale.txt"))).toBe(false);
		for (const skipped of ["node_modules", "dist", ".astro", ".git"]) {
			expect(existsSync(join(snapshot, skipped))).toBe(false);
		}
	});

	it("backs up committed SQLite WAL data without copying live sidecar files", async () => {
		const database = join(site, ".wrangler/state/v3/d1/content.sqlite");
		mkdirSync(dirname(database), { recursive: true });
		const sqlite = spawn("sqlite3", [database], { stdio: ["pipe", "ignore", "inherit"] });
		sqlite.stdin.write(
			"PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE pages (title TEXT); INSERT INTO pages VALUES ('Home');\n",
		);
		await expect.poll(() => existsSync(`${database}-wal`), { timeout: 2_000 }).toBe(true);

		try {
			sh(snapshotStagingCommand(site, snapshot));
			expect(existsSync(join(snapshot, ".wrangler/state/v3/d1/content.sqlite-wal"))).toBe(false);
			expect(existsSync(join(snapshot, ".wrangler/state/v3/d1/content.sqlite-shm"))).toBe(false);
			expect(
				sh(
					`sqlite3 '${join(snapshot, ".wrangler/state/v3/d1/content.sqlite")}' 'SELECT title FROM pages'`,
				).trim(),
			).toBe("Home");
		} finally {
			sqlite.stdin.end();
			sqlite.kill();
		}
	});

	it("refuses to stage a site without its package.json", () => {
		// What a failed restore leaves: a container whose site is gone, where a later
		// write recreated a few files. Saving that would replace the real checkpoint.
		rmSync(join(site, "package.json"));
		write(join(snapshot, "src/pages/index.astro"), "previous checkpoint");

		expect(() => sh(snapshotStagingCommand(site, snapshot))).toThrow();
		expect(readFileSync(join(snapshot, "src/pages/index.astro"), "utf8")).toBe(
			"previous checkpoint",
		);
	});

	it("fails when the site cannot be staged", () => {
		expect(() => sh(snapshotStagingCommand(join(root, "missing"), snapshot))).toThrow();
	});

	it("stages an isolated publish workspace without sharing installed dependencies", () => {
		sh(snapshotStagingCommand(site, snapshot));
		sh(publishStagingCommand(snapshot, site, publish));

		expect(existsSync(join(publish, "src/pages/index.astro"))).toBe(true);
		expect(existsSync(join(publish, ".wrangler/state/d1/db.sqlite"))).toBe(true);
		expect(existsSync(join(publish, "dist"))).toBe(false);
		expect(lstatSync(join(publish, "node_modules")).isSymbolicLink()).toBe(false);
		expect(existsSync(join(publish, "node_modules/.astro"))).toBe(false);
		expect(existsSync(join(publish, "node_modules/.vite"))).toBe(false);
		write(join(publish, "node_modules/.pnpm/pkg/index.js"), "publish dependency");
		expect(readFileSync(join(site, "node_modules/.pnpm/pkg/index.js"), "utf8")).toBe("dependency");
		expect(publishStagingCommand(snapshot, site, publish)).toContain("available_kib=$(df -Pk");
	});
});

// Real git, tar and sqlite3 round trips; slower than a unit test on a busy host.
describe("incremental session snapshots", { timeout: 30_000 }, () => {
	let root: string;
	let site: string;
	let snapshot: string;
	let gitDir: string;
	let remote: string;

	const identity = { name: "EmDash Build", email: "agent@emdash.build" };
	// GNU timeout and util-linux flock are in the container but not on every test host.
	const run = (command: string) =>
		execFileSync("bash", ["-c", command], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
		});
	const attempt = (command: string) =>
		spawnSync("bash", ["-c", command], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
		});
	const commit = (message: string) => {
		run(snapshotStagingCommand(site, snapshot));
		return run(
			snapshotCommitCommand({ snapshotPath: snapshot, gitDir, message, ...identity }),
		).trim();
	};
	const push = () =>
		snapshotPushCommand({ gitDir, remote: `file://${remote}`, timeoutSeconds: 30 });
	const clone = (restored: string) => snapshotCloneCommand(`file://${remote}`, restored, gitDir);
	const main = () => sh(`git -C '${remote}' rev-parse main`).trim();

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "emdash-incremental-"));
		site = join(root, "site");
		snapshot = join(root, "snapshot");
		gitDir = join(root, "snapshot-git");
		remote = join(root, "remote.git");
		for (let index = 0; index < 30; index++) {
			write(join(site, `src/pages/page-${index}.astro`), `page ${index}`);
		}
		write(join(site, "package.json"), "{}");
		write(join(site, ".wrangler/state/v3/r2/media/photo"), "photo bytes");
		sh(`git init -q --bare '${remote}'`);
		write(
			join(root, "bin/timeout"),
			'#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nexec "$@"\n',
		);
		// flock on a descriptor the shell holds: the lock lasts until the shell lets it go.
		write(
			join(root, "bin/flock"),
			'#!/usr/bin/perl\nuse Fcntl qw(:flock);\nopen(my $fh, ">>&=", $ARGV[-1]) or die "flock: $!\\n";\nflock($fh, LOCK_EX) or die "flock: $!\\n";\n',
		);
		sh(`chmod +x '${join(root, "bin/timeout")}' '${join(root, "bin/flock")}'`);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** The bytes a checkpoint's push sends, from git's progress report. */
	const pushedBytes = (stderr: string) => {
		const match = [
			...stderr.matchAll(/Writing objects: 100% \(\d+\/\d+\), ([\d.]+) (bytes|KiB|MiB)/g),
		].at(-1);
		return match ? Number(match[1]) * { bytes: 1, KiB: 1024, MiB: 1024 ** 2 }[match[2]!]! : 0;
	};
	const checkpoint = (message: string) => {
		commit(message);
		const pushed = attempt(push().replace("git push -q", "git push --progress"));
		expect(pushed.status, pushed.stderr).toBe(0);
		return { commit: pushed.stdout.trim(), bytes: pushedBytes(pushed.stderr) };
	};

	it("uploads only what changed since the last checkpoint", () => {
		// Photos do not compress.
		writeFileSync(join(site, ".wrangler/state/v3/r2/media/hero"), randomBytes(512 * 1024));
		const first = checkpoint("first");
		write(join(site, "src/pages/page-7.astro"), "page 7, edited");
		const second = checkpoint("second");

		expect(first.bytes).toBeGreaterThan(512 * 1024);
		// The edited page, the trees above it and the commit; not the photo again.
		expect(second.bytes).toBeLessThan(8 * 1024);
		expect(main()).toBe(second.commit);
		expect(sh(`git -C '${remote}' show main:src/pages/page-7.astro`)).toBe("page 7, edited");
		expect(sh(`git -C '${remote}' show main:.wrangler/state/v3/r2/media/photo`)).toBe(
			"photo bytes",
		);
	});

	it("refuses to push over a checkpoint it does not follow", () => {
		const { commit: first } = checkpoint("first");
		rmSync(gitDir, { recursive: true, force: true });
		commit("unrelated");

		expect(attempt(push()).status).toBe(SNAPSHOT_BEHIND);

		expect(main()).toBe(first);
	});

	it("waits for an upload already under way, so a late one cannot land over a newer one", async () => {
		checkpoint("first");
		const finished = join(root, "earlier-upload-finished");
		// An upload started before the builder restarted is still running.
		const earlier = spawn("perl", [
			"-e",
			'use Fcntl qw(:flock); open(my $f, ">>", $ARGV[0]) or die; flock($f, LOCK_EX) or die; $| = 1; print "uploading\\n"; sleep 6; open(my $m, ">", $ARGV[1]) or die; close $m',
			`${gitDir}.push.lock`,
			finished,
		]);
		await new Promise((resolve) => earlier.stdout.once("data", resolve));
		// A failed commit rebuilds the git directory meanwhile.
		rmSync(gitDir, { recursive: true, force: true });
		write(join(site, "src/pages/page-1.astro"), "edit");
		commit("second");

		attempt(push());

		expect(existsSync(finished)).toBe(true);
	});

	it("clears a lock a killed upload left on its own ref", () => {
		checkpoint("first");
		write(join(gitDir, "refs/heads/pushed.lock"), "stale");
		write(join(site, "src/pages/page-1.astro"), "edit");

		const next = checkpoint("second");

		expect(sh(`git --git-dir='${gitDir}' rev-parse refs/heads/pushed`).trim()).toBe(next.commit);
	});

	it("restores the latest checkpoint without its history", () => {
		checkpoint("first");
		write(join(site, "src/pages/page-2.astro"), "page 2, edited");
		checkpoint("second");
		const restored = join(root, "restored");

		rmSync(gitDir, { recursive: true, force: true });
		run(clone(restored));

		expect(readFileSync(join(restored, "src/pages/page-2.astro"), "utf8")).toBe("page 2, edited");
		expect(sh(`git --git-dir='${gitDir}' rev-list --count refs/heads/pushed`).trim()).toBe("1");
		// Out of the model's reach, and of the next restore's way.
		expect(existsSync(join(restored, ".git"))).toBe(false);
	});

	it("leaves the history a container already has when it restores the site", () => {
		checkpoint("first");
		write(join(site, "src/pages/page-1.astro"), "edit");
		checkpoint("second");
		const restored = join(root, "restored");

		run(clone(restored));

		expect(sh(`git --git-dir='${gitDir}' rev-list --count refs/heads/pushed`).trim()).toBe("2");
		expect(existsSync(join(restored, ".git"))).toBe(false);
	});

	it("restores the site even when its history cannot be kept", () => {
		checkpoint("first");
		const restored = join(root, "restored");

		const { status } = attempt(
			snapshotCloneCommand(`file://${remote}`, restored, join(root, "missing/git")),
		);

		expect(status).toBe(0);
		expect(readFileSync(join(restored, "src/pages/page-1.astro"), "utf8")).toBe("page 1");
	});

	it("keeps the dependencies a new container has in the site directory, and nothing else", () => {
		checkpoint("first");
		const restored = join(root, "restored");
		write(join(restored, "node_modules/astro/package.json"), "installed");
		write(join(restored, "src/pages/left-over.astro"), "left over");

		run(clone(restored));

		expect(readFileSync(join(restored, "node_modules/astro/package.json"), "utf8")).toBe(
			"installed",
		);
		expect(existsSync(join(restored, "src/pages/left-over.astro"))).toBe(false);
		expect(readFileSync(join(restored, "src/pages/page-1.astro"), "utf8")).toBe("page 1");
		expect(existsSync(`${restored}.restoring`)).toBe(false);
	});

	it("fails, leaving nothing that passes for a site, when the repository is empty", () => {
		const empty = join(root, "empty.git");
		const restored = join(root, "restored");
		sh(`git init -q --bare '${empty}'`);
		write(join(restored, "node_modules/astro/package.json"), "installed");

		const { status } = attempt(snapshotCloneCommand(`file://${empty}`, restored, gitDir));

		expect(status).not.toBe(0);
		expect(existsSync(join(restored, "package.json"))).toBe(false);
	});

	it("falls back to a full clone when the shallow one fails, not when it runs out of time", () => {
		checkpoint("first");
		const restored = join(root, "restored");
		const shallowClone = (exitCode: number) =>
			write(join(root, "bin/timeout"), `#!/bin/bash\nexit ${exitCode}\n`);
		const restore = () => attempt(clone(restored)).status;

		// A full clone downloads more than the one that just ran out of time.
		shallowClone(124);
		expect(restore()).not.toBe(0);
		expect(existsSync(restored)).toBe(false);

		// A server that cannot serve a shallow clone still gets a full one.
		shallowClone(128);
		expect(restore()).toBe(0);
		expect(readFileSync(join(restored, "src/pages/page-1.astro"), "utf8")).toBe("page 1");
	});

	it("asks for a shallow clone again before it downloads the whole history", () => {
		checkpoint("first");
		write(join(site, "src/pages/page-1.astro"), "edit");
		checkpoint("second");
		rmSync(gitDir, { recursive: true, force: true });
		const dropped = join(root, "dropped");
		// The first connection drops.
		write(
			join(root, "bin/timeout"),
			`#!/bin/bash\nif [ ! -e '${dropped}' ]; then touch '${dropped}'; exit 128; fi\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nexec "$@"\n`,
		);

		expect(attempt(clone(join(root, "restored"))).status).toBe(0);

		expect(sh(`git --git-dir='${gitDir}' rev-list --count refs/heads/pushed`).trim()).toBe("1");
	});

	it("gives a second shallow clone only the time the first one left", () => {
		checkpoint("first");
		const limits = join(root, "limits");
		write(join(root, "bin/timeout"), `#!/bin/bash\necho "$3" >> '${limits}'\nsleep 2\nexit 128\n`);

		attempt(clone(join(root, "restored")));

		const [first, second] = readFileSync(limits, "utf8").trim().split("\n").map(parseFloat);
		expect(first).toBeLessThanOrEqual(100);
		expect(second).toBeLessThanOrEqual(first! - 2);
	});

	it("leaves no site behind from a clone stopped part way", () => {
		checkpoint("first");
		const restored = join(root, "restored");
		// The clone writes its files, then is stopped at its deadline before it can tidy up.
		write(
			join(root, "bin/timeout"),
			'#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nshift\n"$@"\nexit 124\n',
		);

		const { status } = attempt(clone(restored));

		// A partial site would pass for a real one and be saved over the checkpoint.
		expect(status).not.toBe(0);
		expect(existsSync(restored)).toBe(false);
	});

	it("leaves the shell session's environment as it found it", () => {
		run(snapshotStagingCommand(site, snapshot));
		// The sandbox's default session keeps exported variables for later commands,
		// including the model's own shell commands and the restore clone.
		const leaked = run(
			`${snapshotCommitCommand({ snapshotPath: snapshot, gitDir, message: "m", ...identity })} >/dev/null; ` +
				`${push()} >/dev/null; ` +
				`${snapshotCatchUpCommand({ gitDir, remote: `file://${remote}`, timeoutSeconds: 30 })} >/dev/null; ` +
				'echo "[${GIT_DIR:-}][${GIT_WORK_TREE:-}][$(pwd)]"',
		).trim();

		expect(leaked).toBe(`[][][${process.cwd()}]`);
	});

	it("clears its own stale lock but not the lock of an upload in progress", () => {
		checkpoint("first");
		// A killed commit left its ref lock; an upload running now holds its own.
		write(join(gitDir, "refs/heads/snapshot.lock"), "stale");
		write(join(gitDir, "refs/heads/pushed.lock"), "held");

		commit("second");

		expect(existsSync(join(gitDir, "refs/heads/pushed.lock"))).toBe(true);
		expect(existsSync(join(gitDir, "refs/heads/snapshot.lock"))).toBe(false);
	});

	it("uploads even when the next checkpoint is rebuilding the staging copy", () => {
		const staged = commit("m");
		rmSync(snapshot, { recursive: true, force: true });

		const pushed = run(push()).trim();

		expect(pushed).toBe(staged);
		expect(main()).toBe(staged);
		expect(sh(`git --git-dir='${gitDir}' rev-parse refs/heads/pushed`).trim()).toBe(staged);
	});

	it("recovers from lock files a killed commit left behind", () => {
		checkpoint("first");
		write(join(gitDir, "index.lock"), "");
		write(join(gitDir, "refs/heads/snapshot.lock"), "");
		write(join(site, "src/pages/page-1.astro"), "page 1, edited");

		checkpoint("after a killed commit");

		expect(sh(`git -C '${remote}' show main:src/pages/page-1.astro`)).toBe("page 1, edited");
	});

	it("applies the site's .gitignore afresh to every snapshot", () => {
		write(join(site, ".dev.vars"), "SECRET=1");
		checkpoint("before the ignore rule");
		write(join(site, ".gitignore"), ".dev.vars\n");

		checkpoint("after the ignore rule");

		expect(sh(`git -C '${remote}' ls-tree -r --name-only main`)).not.toContain(".dev.vars");
	});

	it("records deletions", () => {
		checkpoint("first");
		rmSync(join(site, "src/pages/page-3.astro"));

		checkpoint("second");

		expect(sh(`git -C '${remote}' ls-tree -r --name-only main`)).not.toContain("page-3.astro");
	});
});
