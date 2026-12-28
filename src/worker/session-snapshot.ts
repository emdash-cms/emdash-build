/**
 * Staging for session snapshots. Git must never scan the live Vite/SQLite
 * tree, so each checkpoint copies the site to a stable directory first.
 */

/**
 * Top-level site entries that restore rebuilds (dependencies, build output,
 * generated types) plus the site's own git metadata; the snapshot initialises
 * its own. `.gitignore` would drop the first three at `git add`, but only
 * after the staging copy had already paid for them.
 */
const UNSTAGED_SITE_ENTRIES = ["node_modules", "dist", ".astro", ".git"];
const PUBLISH_DISK_RESERVE_KIB = 1024 * 1024;

interface FinishedTurn {
	kind: string;
	resumed: boolean;
	tools: Record<string, { calls: number; failures: number }>;
}

export function canReuseFinalSnapshotForTurn(record: FinishedTurn | undefined): boolean {
	return Boolean(
		record?.kind === "follow-up" &&
		!record.resumed &&
		(record.tools.exec?.calls ?? 0) === 0 &&
		Object.values(record.tools).every((tool) => tool.failures === 0),
	);
}

export function canSkipFinalSnapshot(
	previousGeneration: number | undefined,
	currentGeneration: number | undefined,
	hasPersistenceError: boolean,
): boolean {
	return (
		!hasPersistenceError &&
		previousGeneration !== undefined &&
		currentGeneration !== undefined &&
		previousGeneration === currentGeneration
	);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Copy the live site into a stable staging tree git can read safely. SQLite
 * databases are backed up through SQLite itself so committed WAL data is
 * included without racing Miniflare's short-lived sidecar files.
 */
export function snapshotStagingCommand(sitePath: string, snapshotPath: string): string {
	const tarExcludes = [
		...UNSTAGED_SITE_ENTRIES.map((name) => `--exclude=${shellQuote(`./${name}`)}`),
		"--exclude='*.sqlite'",
		"--exclude='*.sqlite-wal'",
		"--exclude='*.sqlite-shm'",
	].join(" ");
	const sourceRoot = `${sitePath}/`;
	const destinationRoot = `${snapshotPath}/`;
	const copyFiles = `tar -C "$1" ${tarExcludes} -cf - . | tar -C "$2" -xf -`;
	const sqlitePrunes = [
		...UNSTAGED_SITE_ENTRIES.map((name) => `${sitePath}/${name}`),
		`${sitePath}/.wrangler/state/v3/observability`,
	]
		.map((path) => `-path ${shellQuote(path)}`)
		.join(" -o ");
	return (
		// A site without its package.json is what a failed restore leaves behind;
		// staging it would let the checkpoint replace the real one.
		`test -f ${shellQuote(`${sitePath}/package.json`)} && ` +
		`rm -rf ${shellQuote(snapshotPath)} && mkdir -p ${shellQuote(snapshotPath)} && ` +
		`bash -o pipefail -c ${shellQuote(copyFiles)} sh ` +
		`${shellQuote(sitePath)} ${shellQuote(snapshotPath)} && ` +
		`find ${shellQuote(sitePath)} \\( ${sqlitePrunes} \\) -prune -o ` +
		`-type f -name '*.sqlite' ` +
		`-exec sh -c 'source_root="$1"; destination_root="$2"; shift 2; ` +
		`for source do relative="\${source#"$source_root"}"; destination="\${destination_root}\${relative}"; ` +
		`mkdir -p "$(dirname "$destination")"; ` +
		`sqlite3 -readonly "$source" ".backup \"$destination\"" || exit 1; done' sh ` +
		`${shellQuote(sourceRoot)} ${shellQuote(destinationRoot)} {} + && ` +
		`rm -rf ${shellQuote(`${snapshotPath}/.wrangler/state/v3/observability`)}`
	);
}

/** Copy a frozen checkpoint and its installed dependencies into an isolated tree. */
export function publishStagingCommand(
	checkpointPath: string,
	sitePath: string,
	publishPath: string,
): string {
	return (
		`rm -rf ${shellQuote(publishPath)} && ` +
		`checkpoint_kib=$(du -sk ${shellQuote(checkpointPath)} | awk 'NR == 1 { print $1 }') && ` +
		`dependencies_kib=$(du -sk ${shellQuote(`${sitePath}/node_modules`)} | awk 'NR == 1 { print $1 }') && ` +
		`available_kib=$(df -Pk ${shellQuote(checkpointPath)} | awk 'END { print $4 }') && ` +
		`required_kib=$((checkpoint_kib + dependencies_kib + ${PUBLISH_DISK_RESERVE_KIB})) && ` +
		`if [ "$available_kib" -lt "$required_kib" ]; then ` +
		`echo 'Publish staging needs more free disk space.' >&2; exit 1; fi && ` +
		snapshotStagingCommand(checkpointPath, publishPath) +
		` && test -d ${shellQuote(`${sitePath}/node_modules`)} && ` +
		`mkdir ${shellQuote(`${publishPath}/node_modules`)} && ` +
		`find ${shellQuote(`${sitePath}/node_modules`)} -mindepth 1 -maxdepth 1 ` +
		`! -name '.astro' ! -name '.vite' ` +
		`-exec sh -c 'dest="$1"; shift; cp -a "$@" "$dest"/' sh ` +
		`${shellQuote(`${publishPath}/node_modules`)} {} +`
	);
}

/** Snapshot git metadata, beside the staging copy so it survives each rebuild of it. */
export const SNAPSHOT_GIT_DIR = "/tmp/emdash-build-session-git";
export const SNAPSHOT_PATH = "/tmp/emdash-build-session-snapshot";

/**
 * How `snapshotPushCommand` exits when the repository's newest checkpoint is not
 * the last one this container uploaded. `snapshotCatchUpCommand` sorts it out.
 */
export const SNAPSHOT_BEHIND = 3;
/** How `snapshotCatchUpCommand` exits when the repository did not answer: nothing here changed. */
export const SNAPSHOT_UNREACHABLE = 4;

/**
 * Commit the staged tree, in a git directory kept beside the staging copy so
 * it survives each rebuild of that copy. The commit has no parent yet: another
 * checkpoint can still be uploading, and the push puts this one on top of it.
 * Prints the new commit id.
 *
 * It runs in a subshell: the sandbox's default session keeps exported
 * variables and the working directory for later commands. The index is
 * rebuilt each time, so a lock left by a killed commit cannot wedge later
 * ones and the site's .gitignore applies afresh (every file is rehashed after
 * the staging rebuild anyway).
 */
export function snapshotCommitCommand(options: {
	snapshotPath: string;
	gitDir: string;
	message: string;
	name: string;
	email: string;
}): string {
	const steps = [
		`export GIT_DIR=${shellQuote(options.gitDir)} GIT_WORK_TREE=${shellQuote(options.snapshotPath)}`,
		`cd ${shellQuote(options.snapshotPath)}`,
		'{ test -f "$GIT_DIR/HEAD" || git init -q; }',
		// Only the locks a killed commit leaves; an upload beside it holds pushed.lock.
		'rm -f "$GIT_DIR/index" "$GIT_DIR/index.lock" "$GIT_DIR/refs/heads/snapshot.lock"',
		`git config user.email ${shellQuote(options.email)}`,
		`git config user.name ${shellQuote(options.name)}`,
		// A background gc would stall a checkpoint; unsent snapshots are pruned after uploads.
		"git config gc.auto 0",
		"git config core.logAllRefUpdates false",
		"git add -A",
		"tree=$(git write-tree)",
		`commit=$(git commit-tree "$tree" -m ${shellQuote(options.message)})`,
		'git update-ref refs/heads/snapshot "$commit"',
		'echo "$commit"',
	];
	return `( ${steps.join(" && ")} )`;
}

/** Whether every object of a commit is here, and of those before it up to a shallow boundary. */
function complete(commit: string): string {
	return `git rev-list --objects "${commit}" >/dev/null 2>&1`;
}

/** The start of every command that uses the git directory for the remote: they take turns. */
function uploadTurn(gitDir: string): string[] {
	return [
		`export GIT_DIR=${shellQuote(gitDir)}`,
		// Beside the git directory, which a failed commit rebuilds; held until this shell exits.
		'exec 9>>"$GIT_DIR.push.lock"',
		"flock 9",
		'cd "$GIT_DIR"',
		// They run one at a time, so these locks are a killed one's.
		'rm -f "$GIT_DIR/refs/heads/pushed.lock" "$GIT_DIR/shallow.lock"',
	];
}

/**
 * Add the latest committed snapshot to the remote's main branch and print the
 * pushed commit. It goes on top of the last one pushed, which stays local: the
 * remote keeps every checkpoint, and the push sends only what changed. The push
 * is refused (`SNAPSHOT_BEHIND`) unless main is that last one, so it can neither
 * drop a checkpoint nor begin a history whose first commit names a parent the
 * remote lacks, which is all a restored container has.
 *
 * It needs no work tree, so it runs from the git directory while the next
 * checkpoint rebuilds the staging copy. Snapshots that were never pushed are
 * pruned. `--no-thin` keeps each pack self-contained. The Sandbox RPC timeout
 * does not kill a stalled git child, so the push is bounded inside the
 * container. Uploads take turns in the container, so one a restarted builder
 * left running cannot land over a newer snapshot pushed after it.
 */
export function snapshotPushCommand(options: {
	gitDir: string;
	remote: string;
	timeoutSeconds: number;
}): string {
	const steps = [
		...uploadTurn(options.gitDir),
		"commit=$(git rev-parse refs/heads/snapshot)",
		"last=$(git rev-parse -q --verify refs/heads/pushed || true)",
		// With nothing changed since, pushing the last one again checks that it is still there.
		// Otherwise only the parent is added, so a second push of the same snapshot makes the
		// same commit, and finds it there if the first one's reply was lost.
		`if [ -z "$last" ]; then :; elif git diff-tree --quiet "$last" "$commit"; then commit=$last; ` +
			`else commit=$(git cat-file commit "$commit" | { IFS= read -r tree; printf '%s\\nparent %s\\n' "$tree" "$last"; cat; } | git hash-object -t commit -w --stdin); fi`,
		`{ report=$(timeout --signal=TERM --kill-after=2s ${options.timeoutSeconds}s git push -q --porcelain --no-thin --force-with-lease="refs/heads/main:$last" ${shellQuote(options.remote)} "$commit:refs/heads/main") || ` +
			`{ status=$?; echo "$report" >&2; case "$report" in *"(stale info)"*) exit ${SNAPSHOT_BEHIND};; esac; ` +
			// Without all of the last checkpoint every push would fail: catching up fetches it again.
			`test -z "$last" || ${complete("$last")} || exit ${SNAPSHOT_BEHIND}; exit $status; }; }`,
		'git update-ref refs/heads/pushed "$commit"',
		// Objects younger than an hour may belong to a commit still being written.
		"{ git prune --expire=1.hour.ago >/dev/null 2>&1 || true; }",
		'echo "$commit"',
	];
	return `( ${steps.join(" && ")} )`;
}

/**
 * Take the remote's newest checkpoint as the last one pushed, so the next push
 * goes on top of it. They differ when an upload landed without its reply, or
 * when a failed commit rebuilt the git directory. A checkpoint this container
 * does not have in full is fetched without the history before it, and as one
 * pack: a fetch cut short then leaves nothing that could pass for it. A remote
 * with none, as when its repository was made again, gets a new history from the
 * next push.
 */
export function snapshotCatchUpCommand(options: {
	gitDir: string;
	remote: string;
	timeoutSeconds: number;
}): string {
	const remote = shellQuote(options.remote);
	const bounded = (seconds: number) => `timeout --signal=TERM --kill-after=2s ${seconds}s`;
	const steps = [
		...uploadTurn(options.gitDir),
		// git's exit code for a repository that answered without the branch.
		`{ main=$(${bounded(15)} git ls-remote --exit-code ${remote} refs/heads/main) || test $? -eq 2 || exit ${SNAPSHOT_UNREACHABLE}; }`,
		'main="${main%%[[:space:]]*}"',
		`if test -z "$main"; then git update-ref -d refs/heads/pushed; ` +
			`else { ${complete("$main")} || ${bounded(options.timeoutSeconds)} git -c fetch.unpackLimit=1 fetch -q --depth 1 --no-tags ${remote} refs/heads/main; } && ` +
			`git update-ref refs/heads/pushed "$main"; fi`,
	];
	return `( ${steps.join(" && ")} )`;
}

/**
 * Clone the latest checkpoint into the site directory without the history
 * before it, which the container does not need. A shallow clone that fails is
 * tried once more, and then a server that cannot serve one gives a full clone.
 * The two share most of the restore's two minutes, so neither outlives it: a
 * clone left running would clear the next restore's files as it ends. One that
 * ran out of time (124, or 137 once killed) falls back to nothing, since a full
 * clone downloads more. The clone goes beside the site and moves into place only
 * once whole: a clone stopped part way would pass for a site and be saved over
 * the checkpoint. package.json, which marks a site as in place, moves last.
 * `node_modules` stays: a new container holds the image's there, and moving a
 * directory out of the image copies all of it.
 *
 * A new container's checkpoints go on from the clone's own git data, so the
 * next one follows this one and sends only what changed. Should that fail, the
 * next push finds the container behind and catches up.
 */
export function snapshotCloneCommand(remote: string, sitePath: string, gitDir: string): string {
	const site = shellQuote(sitePath);
	const partial = shellQuote(`${sitePath}.restoring`);
	const source = shellQuote(remote);
	const history = shellQuote(gitDir);
	const clear = `{ test ! -d ${site} || find ${site} -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +; }`;
	return (
		`rm -rf ${partial} && ${clear} && ( for try in 1 2; do rm -rf ${partial}; ` +
		`timeout --signal=TERM --kill-after=2s $((SECONDS < 99 ? 100 - SECONDS : 1))s git clone -q --depth 1 ${source} ${partial}; ` +
		`shallow=$?; case $shallow in 0|124|137) break;; esac; done; [ $shallow -eq 0 ] || { [ $shallow -ne 124 ] && [ $shallow -ne 137 ] && ` +
		`rm -rf ${partial} && git clone -q ${source} ${partial}; } ) && ` +
		`test -f ${partial}/package.json && rm -rf ${partial}/node_modules && ` +
		`{ test -e ${history} || { git --git-dir=${partial}/.git update-ref refs/heads/pushed HEAD && mv ${partial}/.git ${history}; } || true; } && ` +
		`rm -rf ${partial}/.git && mkdir -p ${site} && ` +
		`find ${partial} -mindepth 1 -maxdepth 1 ! -name package.json -exec sh -c 'site="$1"; shift; mv "$@" "$site"/' sh ${site} {} + && ` +
		`mv ${partial}/package.json ${site}/ && rmdir ${partial}`
	);
}
