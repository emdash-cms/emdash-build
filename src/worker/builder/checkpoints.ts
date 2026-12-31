import { artifactsGitEnv, redactArtifactsToken } from "../artifacts-auth.js";
import type { SandboxExecResult, SandboxOps } from "../sandbox-ops.js";
import {
	canSkipFinalSnapshot,
	SNAPSHOT_BEHIND,
	SNAPSHOT_GIT_DIR,
	SNAPSHOT_PATH,
	SNAPSHOT_UNREACHABLE,
	snapshotCatchUpCommand,
	snapshotCommitCommand,
	snapshotPushCommand,
	snapshotStagingCommand,
} from "../session-snapshot.js";
import { SITE_PATH } from "../tools.js";

const COOLDOWN_MS = 60_000;
const PUSH_TIMEOUT_SECONDS = 45;
/** As long as a restore's clone gets: it can download the whole site. */
const CATCH_UP_TIMEOUT_SECONDS = 100;

export interface BackupOptions {
	quiet?: boolean;
	skipIfUnchanged?: boolean;
	/** Wait for the staged commit and let the upload finish in the background. */
	background?: boolean;
}

type CheckpointPhase = "staging" | "committed" | "confirmed";

interface Snapshot {
	sequence: number;
	generation: number | undefined;
}

interface RepoAccess {
	remote: string;
	token: string;
	ttlSeconds?: number;
}

interface CheckpointPorts {
	sandbox: () => Pick<SandboxOps, "exec">;
	previewGeneration: () => Promise<number>;
	canSave: () => boolean;
	mintWriteAccess: () => Promise<RepoAccess>;
	readPhase: () => string | undefined;
	writePhase: (phase: CheckpointPhase) => void;
	getError: () => string | undefined;
	setError: (error: string | undefined) => void;
	status: (status: string) => void;
	log: (line: string) => void;
	/** A save of the site has reached its repository. */
	uploaded: () => void;
}

function transientPushFailure(result: SandboxExecResult): boolean {
	return (
		result.exitCode !== 124 &&
		/\bHTTP 5\d\d\b|unexpected disconnect|remote end hung up|network connection lost/i.test(
			`${result.stderr ?? ""}\n${result.stdout ?? ""}`,
		)
	);
}

function settle(promise: Promise<unknown>): Promise<void> {
	return promise.then(
		() => undefined,
		() => undefined,
	);
}

/** Serialize staging and uploads independently so the model can work during a push. */
export class SessionCheckpoints {
	private staging: Promise<void> = Promise.resolve();
	private uploads: Promise<void> = Promise.resolve();
	private sequence = 0;
	private committed?: Snapshot;
	private confirmed?: Snapshot;
	private retryAfter = 0;
	/** The container's copy of the history could not be brought up to date. */
	private rebuild = false;
	private writeAccess?: RepoAccess & { expiresAt: number };

	constructor(private readonly ports: CheckpointPorts) {}

	save(options: BackupOptions): Promise<string | undefined> {
		const work = this.staging.then(() => this.stageAndUpload(options));
		this.staging = settle(work);
		return work;
	}

	async drain(): Promise<void> {
		await this.staging;
		await this.uploads;
	}

	hasUnconfirmedCheckpoint(): boolean {
		const phase = this.ports.readPhase();
		return phase === "staging" || phase === "committed";
	}

	siteRestored(): void {
		this.committed = undefined;
		this.confirmed = undefined;
		this.rebuild = false;
	}

	private async stageAndUpload({
		quiet = false,
		skipIfUnchanged = false,
		background = false,
	}: BackupOptions): Promise<string | undefined> {
		if (!this.ports.canSave() || (quiet && Date.now() < this.retryAfter)) return;
		// A waited save judges "unchanged" against what has actually been uploaded.
		if (!background) await this.uploads;
		const sandbox = this.ports.sandbox();
		const generation = await this.ports.previewGeneration().catch(() => undefined);
		if (
			skipIfUnchanged &&
			canSkipFinalSnapshot(
				this.confirmed?.generation,
				generation,
				Boolean(this.ports.getError()) || this.hasUnconfirmedCheckpoint(),
			)
		) {
			return;
		}
		if (!quiet) this.ports.status("Saving session...");
		try {
			const sequence = ++this.sequence;
			this.ports.writePhase("staging");
			try {
				await this.stage(sandbox);
			} catch (err) {
				return this.reportFailure(err);
			}
			this.committed = { sequence, generation };
			this.ports.writePhase("committed");
			const upload = this.uploads.then(() => this.pushLatest(quiet));
			this.uploads = settle(upload);
			if (!background) return await upload;
		} finally {
			if (!quiet) this.ports.status("");
		}
	}

	private async stage(sandbox: Pick<SandboxOps, "exec">): Promise<void> {
		// Git reads a stable copy. The live Vite and SQLite files may change while it runs.
		const command = snapshotStagingCommand(SITE_PATH, SNAPSHOT_PATH);
		const options = { timeout: 120_000, background: true };
		let staged = await sandbox.exec(command, options);
		if (!staged.success) {
			this.ports.log("Session snapshot staging was interrupted; retrying once...");
			await new Promise((resolve) => setTimeout(resolve, 250));
			staged = await sandbox.exec(command, options);
		}
		if (!staged.success) {
			throw new Error(staged.stderr || staged.stdout || "session staging copy failed");
		}
		const commit = snapshotCommitCommand({
			snapshotPath: SNAPSHOT_PATH,
			gitDir: SNAPSHOT_GIT_DIR,
			message: `session snapshot ${new Date().toISOString()}`,
			name: "EmDash Build",
			email: "agent@emdash.build",
		});
		const commitOptions = { cwd: SNAPSHOT_PATH, timeout: 60_000, background: true };
		if (this.rebuild) await this.removeRepository(sandbox);
		let committed = await sandbox.exec(commit, commitOptions);
		if (!committed.success) {
			this.ports.log("Session snapshot commit failed; rebuilding its repository...");
			await this.removeRepository(sandbox);
			committed = await sandbox.exec(commit, commitOptions);
		}
		if (!committed.success) {
			throw new Error(committed.stderr || committed.stdout || "session snapshot commit failed");
		}
	}

	/** The next commit makes a new one, and its upload fetches the history to go on from. */
	private async removeRepository(sandbox: Pick<SandboxOps, "exec">): Promise<void> {
		// An active upload still needs this repository.
		await this.uploads;
		await sandbox
			.exec(`rm -rf '${SNAPSHOT_GIT_DIR}'`, { timeout: 30_000, background: true })
			.catch(() => undefined);
		this.rebuild = false;
	}

	private async pushLatest(quiet: boolean): Promise<string | undefined> {
		const target = this.committed;
		if (!target || target === this.confirmed) return;
		try {
			const { remote, token } = await this.repoAccess();
			const push = snapshotPushCommand({
				gitDir: SNAPSHOT_GIT_DIR,
				remote,
				timeoutSeconds: PUSH_TIMEOUT_SECONDS,
			});
			// Run beside the staging copy, which the next checkpoint may be rebuilding.
			const options = {
				cwd: "/tmp",
				timeout: 65_000,
				env: artifactsGitEnv(token),
				background: true,
			};
			let result = await this.ports.sandbox().exec(push, options);
			if (!result.success && transientPushFailure(result)) {
				this.ports.log("Session snapshot upload was interrupted; retrying once...");
				await new Promise((resolve) => setTimeout(resolve, 1000));
				result = await this.ports.sandbox().exec(push, options);
			}
			if (result.exitCode === SNAPSHOT_BEHIND) {
				this.ports.log("The session's repository is ahead of this container; catching up...");
				const catchUp = snapshotCatchUpCommand({
					gitDir: SNAPSHOT_GIT_DIR,
					remote,
					timeoutSeconds: CATCH_UP_TIMEOUT_SECONDS,
				});
				result = await this.ports.sandbox().exec(catchUp, { ...options, timeout: 120_000 });
				this.rebuild = !result.success && result.exitCode !== SNAPSHOT_UNREACHABLE;
				if (result.success) {
					result = await this.ports.sandbox().exec(push, options);
					// Any other failure is the repository's or the network's, not this copy's.
					this.rebuild = result.exitCode === SNAPSHOT_BEHIND;
				}
			}
			if (!result.success) {
				this.writeAccess = undefined;
				throw new Error(
					result.exitCode === 124
						? "Session snapshot upload timed out."
						: redactArtifactsToken(result.stderr || result.stdout || "git push failed"),
				);
			}
		} catch (err) {
			return this.reportFailure(err);
		}
		this.confirmed = target;
		this.rebuild = false;
		this.ports.uploaded();
		// An older upload must not clear a newer checkpoint's error or pending stage.
		if (target.sequence !== this.sequence) return;
		this.ports.writePhase("confirmed");
		this.retryAfter = 0;
		if (!quiet) this.ports.log("Session saved.");
		if (this.ports.getError()) this.ports.setError(undefined);
	}

	private async repoAccess(): Promise<RepoAccess> {
		const cached = this.writeAccess;
		if (cached && Date.now() < cached.expiresAt) return cached;
		const access = await this.ports.mintWriteAccess();
		if (access.ttlSeconds) {
			this.writeAccess = {
				...access,
				expiresAt: Date.now() + Math.min(10 * 60_000, (access.ttlSeconds * 1000) / 2),
			};
		}
		return access;
	}

	private reportFailure(err: unknown): string {
		this.retryAfter = Date.now() + COOLDOWN_MS;
		const detail = redactArtifactsToken(err instanceof Error ? err.message : String(err));
		const message = "The latest session checkpoint could not be saved.";
		this.ports.log(`Warning: session backup failed: ${detail}`);
		this.ports.setError(message);
		return message;
	}
}
