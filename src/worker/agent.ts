import { Sessions } from "agents/sessions";
import type { ToolSet, UIMessage } from "ai";
import { BuilderHarness, BUILD_STEP_CAP } from "./builder/harness.js";
import { BuilderInbox, digest, type Turn, type Phase } from "./builder/inbox.js";
import { ChangeLog } from "./builder/changes.js";
import { picksBrief, viewOfPicks } from "./builder/picks.js";
import { readPicks, type PagePicks } from "../shared/page-picks.js";
import {
	createBuilderReplyUpdate,
	finishInterruptedReply,
	withTurnDuration,
} from "./builder/projection.js";
import {
	readHistory,
	seedRoot,
	userContent,
	streamDisplayHistory,
	trimDisplayHistory,
} from "./builder/history.js";
import { createCmsClient, type CmsTool } from "./builder/cms/client.js";
import { createCmsTools, validateLiveBlockContracts } from "./builder/cms/tools.js";
import { SiteGate, type SiteReadiness } from "./builder/site-gate.js";
import {
	parseBuilderChatRequest,
	type BuilderChatRequest,
	type BuilderChatUpdate,
} from "../shared/builder-chat.js";
import {
	Agent,
	callable,
	getCurrentAgent,
	type AgentContext,
	type Connection,
	type ConnectionContext,
	type WSMessage,
} from "agents";
import { artifactsCloneCommand, artifactsGitEnv, redactArtifactsToken } from "./artifacts-auth.js";
import { SessionCheckpoints, type BackupOptions } from "./builder/checkpoints.js";
import { BuilderPreview } from "./builder/preview.js";
import {
	createTools,
	SITE_PATH,
	CANONICAL_WORKER_TS,
	CANONICAL_WRANGLER_JSONC,
	stripSandboxFromAstroConfig,
	scrubStagedContentCommand,
	stripStorageFromAstroConfig,
	stripR2FromWrangler,
	ensureBuilderViteConfig,
	previewScreenshotCommand,
	type PreviewView,
	readFilesFromSandbox,
	type DeployResult,
} from "./tools.js";
import { drawDirections } from "./directions.js";
import { wantsPhotographs } from "./page-look.js";
import { buildInterviewPrompt, buildBuildPrompt } from "./prompts.js";
import {
	recordBuilderMilestone,
	recordPersonalizationMilestone,
	summarizeInitialBuildBenchmark,
	type BuilderMilestone,
	type BuilderReadinessState,
	type BuilderMilestoneUpdate,
	type BuildStepLike,
	type InitialBuildBenchmark,
} from "./readiness.js";
import { equalTokenDigest } from "./project-auth.js";
import type { ClientRecoveryState } from "../shared/client-recovery.js";
import { EXPORTED_SITE_NODE_VERSIONS } from "../shared/exported-site.js";
import { previewTokenForRoute, previewTokenFromUrl } from "./recovery.js";
import { SerialTaskQueue } from "./serial-task-queue.js";
import { createAskQuestionsTool } from "./questionnaire.js";
import { findPendingQuestionnaire, readQuestionnaireSubmission } from "../shared/questionnaire.js";
import {
	isInitialGenerationActive,
	type InitialGeneration,
	type InitialGenerationStatus,
} from "../shared/initial-generation.js";
import { AccountAuthStore, type IdentityBindings } from "./account-auth.js";
import { readVerifiedAgentAuth, type VerifiedAgentAuth } from "./agent-authorization.js";
import { BUILD_ACTIVITY_TTL_MS, type ProjectCatalogItem } from "./project-catalog-contract.js";
import { imageSourcesFrom } from "./image-sources.js";
import { suggestNextSteps, suggestionContext, type Suggestion } from "./suggestions.js";
import {
	INITIAL_SCAFFOLD_PATHS,
	InitialScaffoldPrefetch,
	createInitialScaffoldContext,
	emptyInitialScaffoldContext,
	type InitialScaffoldContext,
} from "./initial-scaffold.js";
import {
	devServerCommand,
	drainProvisionTasks,
	layDownScaffoldCommand,
	preparedDependenciesCommand,
	SCAFFOLD_WITHOUT_DEPENDENCIES,
} from "./provisioning.js";
import { CMS_SCRIPT_TOOL } from "./cms-script.js";
import { BuildConvergence } from "./build-convergence.js";
import { BUILDER_MODEL_ID, createBuilderModel } from "./model.js";
import {
	snapshotCloneCommand,
	canReuseFinalSnapshotForTurn,
	publishStagingCommand,
	SNAPSHOT_PATH,
} from "./session-snapshot.js";
import { renderErrorSummary } from "./render-diagnostics.js";
import {
	assertSnapshotGeneration,
	captureStaticSiteSnapshot,
	StaticSiteSnapshotError,
	type BuiltSnapshotAsset,
	type StaticSiteSnapshot,
} from "./static-site-snapshot.js";
import { CloudflareWfpProviderAdapter } from "../platform/cloudflare-wfp-provider.js";
import { deriveWfpProviderIdentity } from "../platform/wfp-release.js";
import {
	PublishedSlugError,
	activatePublishedSlug,
	activePublishedSlugForSite,
	publishedSlugForSite,
	reservePublishedSlug,
	deletePublishedSlug,
	unlockPublishedSlug,
} from "./published-slugs.js";
import {
	buildWfpSnapshotRelease,
	storeWfpSnapshotRelease,
} from "../platform/wfp-snapshot-release.js";
import { ProviderControlPlaneError, type ProviderControlPlane } from "./provider-control-plane.js";
import {
	TurnMetrics,
	timeSync,
	type TurnMetricsRecord,
	turnMetricsForState,
} from "./turn-metrics.js";
import {
	DEV_SERVER_PROCESS_PREFIX,
	isSandboxInterruption,
	isSandboxNotRunning,
	NOT_RESTORED,
	NOT_RUNNING,
	NOT_SET_UP,
	RESTORED,
	type SandboxOps,
} from "./sandbox-ops.js";

interface PublicationEnv {
	WFP_RELEASES?: R2Bucket;
	ProviderControlPlane?: DurableObjectNamespace<ProviderControlPlane>;
	SITES_HOSTNAME?: string;
	BRANDED_SITES_HOSTNAME?: string;
	SANDBOX_PREVIEW_MODE?: string;
}

export type PublishSiteResult =
	| {
			ok: true;
			status: "live";
			liveUrl: string;
			releaseId: string;
			sourceRevision: string;
			publishedAt: number;
	  }
	| {
			ok: false;
			code:
				| "PROJECT_NOT_FOUND"
				| "SITE_NOT_READY"
				| "SITE_BUSY"
				| "SITE_CHANGED_DURING_PUBLISH"
				| "SNAPSHOT_UNSUPPORTED"
				| "SNAPSHOT_TOO_LARGE"
				| "PUBLISH_NOT_CONFIGURED"
				| "SLUG_INVALID"
				| "SLUG_TAKEN"
				| "SLUG_LOCKED"
				| "SLUG_UNAVAILABLE"
				| "PUBLISH_FAILED";
			message: string;
			reference?: string;
	  };

/** Result of a preview screenshot: the PNG as base64, or why it failed. */
export type PreviewShot =
	| { ok: true; base64: string; mediaType: string }
	| { ok: false; error: string };

/** Result of `getCloneInfo`: a ready-to-run clone command, or why it's unavailable. */
interface CloneInfo {
	ok: boolean;
	/** Why the clone is unavailable (only when `ok` is false). */
	reason?: string;
	/** Tokenless remote, for reference. */
	repoUrl?: string;
	/** Full paste-ready command block (clone + cd + install + dev). */
	command?: string;
	/** ISO timestamp when the command's read token expires. */
	expiresAt?: string;
}

/** The blank scaffold's source in the image; its dependencies are in the site directory. */
const PREPARED_SCAFFOLD_PATH = "/home/user/.prepared/builder-cloudflare";
/**
 * Set while no save of a newly set up site is known to have reached its
 * repository: "untouched", then "used" once a tool call has reached the site,
 * or "repeating" while setup runs again, when what is on disk is not yet a site.
 */
const UNSAVED_SETUP = "unsavedSetup";
/** How many changes the owner had made in Admin when the blank site was last set up. */
const SETUP_EDITS = "setupEdits";
/**
 * An unsaved site someone had used was replaced by a blank one, and the owner has
 * not been told: "owner-<id>" when they had changed it, "agent-<id>" when only tools had.
 */
const SITE_RESET = "siteReset";
/** The CMS tool definitions the image's build saved from the blank site. */
const PREPARED_CMS_TOOLS_PATH = "/home/user/.prepared/cms-tools.json";
const PUBLISH_PATH = "/tmp/emdash-build-publish";
const DEPLOY_PATH = "/tmp/emdash-build-deploy";
const DEPLOY_HOME = "/tmp/emdash-build-deploy-home";
const ARTIFACTS_WRITE_TOKEN_TTL_SECONDS = 900;
const PUBLISH_STAGING_TIMEOUT_SECONDS = 110;
/** How long opening a site waits in the queue for a sandbox slot before giving up. */
const SANDBOX_WAIT_MAX_MS = 10 * 60_000;
/** A new page's first render, which a check of that page waits for rather than hang behind. */
const FIRST_RENDER_WAIT_MS = 30_000;
const SLOTS_BUSY = "Every build slot is still busy. Try again in a few minutes.";
const SITE_BEING_DELETED = "The site is being deleted.";
const SITE_NOT_CHECKED: SiteRecoveryResult = {
	ready: false,
	error: "The saved site could not be checked. Try again shortly.",
};
const PRODUCTION_SNAPSHOT_PORT = 4322;
const SNAPSHOT_PREPARATION_TIMEOUT_MS = 6 * 60_000;
type PublishRunPhase =
	| "checkpoint"
	| "build"
	| "capture"
	| "store"
	| "ensure"
	| "candidate"
	| "promote"
	| "persist";
/** Renew the catalogue's building flag three times per lapse window. */
const BUILD_ACTIVITY_RENEW_MS = BUILD_ACTIVITY_TTL_MS / 3;
/** Work running longer than this is presumed hung and stops counting as building. */
const BUILD_ACTIVITY_MAX_MS = 60 * 60_000;

/**
 * Pre-include EmDash's content validation `zod` entry in the SSR dep optimizer.
 * EmDash imports the bare `zod` entry, which Vite otherwise discovers lazily on
 * the first content_create and re-optimizes mid-request, briefly 404ing a stale
 * deps_ssr chunk (the existing MCP retry covers that transient).
 *
 * Keep this list MINIMAL. Force-including more of EmDash's entrypoints (the
 * middleware chain, media runtime, cloudflare adapters) was tried and reliably
 * CRASHES the dev server on cold start on both Node 22 and 24: the larger SSR
 * pre-bundle produces shared chunks that the cloudflare runner-worker references
 * before they exist, and the process exits 1 before reaching port 4321. The
 * single `zod` entry starts cleanly (verified 4/4); the bigger list does not.
 */
const SSR_OPTIMIZE_DEPS = ["emdash > zod"];

/**
 * `astro/app/manifest` is imported by the Cloudflare runner itself. Letting
 * Vite optimize it after the runner has started regenerates shared deps_ssr
 * chunks underneath workerd and terminates the process before port readiness.
 */
const SSR_OPTIMIZE_EXCLUDES = ["astro/app/manifest"];

/** TTL for the read token handed to the user for a local `git clone` (1 hour). */
const CLONE_TOKEN_TTL_SECONDS = 3600;

/** Max console lines retained in memory for reload rehydration. */
const CONSOLE_BUFFER_MAX = 500;

/**
 * Committed into every scaffolded site so a local clone is self-explanatory.
 * Not gitignored (unlike `.dev.vars*`), so it rides along in the snapshot.
 */
const GETTING_STARTED_MD = `# Your EmDash site

This is the full source of the site you built with EmDash Build, a standard
Astro + EmDash project. Your content and uploaded media come along (in
\`.wrangler/\`), so it runs locally with everything already in place.

## Run it locally

You need pnpm and Node ${EXPORTED_SITE_NODE_VERSIONS}.

\`\`\`sh
pnpm install
pnpm dev
\`\`\`

Then open http://localhost:4321 for the site and
http://localhost:4321/_emdash/admin for the CMS.

If you want to set local secrets (for example an Unsplash key), create a
\`.dev.vars\` file in this folder:

\`\`\`sh
# .dev.vars
EMDASH_SITE_URL=http://localhost:4321
# UNSPLASH_ACCESS_KEY=your-key-here
\`\`\`

## Deploy it

This is a normal Cloudflare project (D1 for content, R2 for media). See the
EmDash docs for deploying to your own account: https://emdashcms.com/docs

## Notes

- \`node_modules\`, \`dist\`, and \`.astro\` are not included; \`pnpm install\` and
  \`pnpm dev\`/\`pnpm build\` recreate them.
- Secrets in \`.dev.vars\` are not included, by design.
`;

interface SiteRecoveryResult {
	ready: boolean;
	previewUrl?: string;
	error?: string;
	/** The site came back from its last checkpoint, so changes since then may be gone. */
	restored?: boolean;
	/** It failed with the site left as it was, serving on a container that kept running. */
	untouched?: boolean;
}

interface ProvisionResult extends SiteRecoveryResult {
	stopped?: boolean;
}

/** Single-quote a string for safe interpolation into a shell command. */
function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The stream's first `limit` bytes, or all of it if shorter; the rest is not read. */
async function readAtMost(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		while (length < limit) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			length += value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	const bytes = new Uint8Array(Math.min(length, limit));
	let offset = 0;
	for (const chunk of chunks) {
		const part = chunk.subarray(0, bytes.length - offset);
		bytes.set(part, offset);
		offset += part.byteLength;
		if (offset === bytes.length) break;
	}
	return bytes;
}

function builtSnapshotContentType(path: string): string {
	const extension = path.split(".").pop()?.toLowerCase();
	return (
		{
			html: "text/html",
			css: "text/css",
			js: "text/javascript",
			mjs: "text/javascript",
			json: "application/json",
			svg: "image/svg+xml",
			png: "image/png",
			jpg: "image/jpeg",
			jpeg: "image/jpeg",
			gif: "image/gif",
			webp: "image/webp",
			avif: "image/avif",
			ico: "image/x-icon",
			woff: "font/woff",
			woff2: "font/woff2",
			ttf: "font/ttf",
			otf: "font/otf",
			wasm: "application/wasm",
			pdf: "application/pdf",
			txt: "text/plain",
		}[extension ?? ""] ?? "application/octet-stream"
	);
}

/**
 * True if an Artifacts binding error means the repo doesn't exist yet. The
 * structured `.code` ("NOT_FOUND") can be lost when the error crosses the RPC
 * boundary into the Worker, so fall back to matching the message.
 */
/**
 * WebSocket close codes. The agents client stops reconnecting after 1008 or a
 * code from 4000 to 4999, so those end a connection that cannot come back. The
 * others make it reconnect, which is how a tab picks up a change of credentials.
 */
const CLOSE_NOT_FOUND = 4404;
const CLOSE_GONE = 4403;
/** The project moved to another owner; the tab's cookie may now name it. */
const CLOSE_RECONNECT = 1012;
/** The tab's credential could not be checked just now. */
const CLOSE_TRY_AGAIN = 1013;

function isArtifactsNotFound(err: unknown): boolean {
	const e = err as { code?: string; message?: string } | undefined;
	if (e?.code === "NOT_FOUND") return true;
	return typeof e?.message === "string" && /not found/i.test(e.message);
}

/** True if the repo is still being created, by its code or, without one, its message. */
function isArtifactsCreateInProgress(err: unknown): boolean {
	const e = err as { code?: string; message?: string } | undefined;
	if (typeof e?.code === "string") return e.code === "CREATE_IN_PROGRESS";
	return typeof e?.message === "string" && /being created|create in progress/i.test(e.message);
}

/**
 * Release a repo handle from `ARTIFACTS.get()` once its token and remote are read.
 * It is an RPC stub; unreleased, it stays open until the Durable Object's current event ends.
 */
function releaseArtifactsRepo(repo: Disposable): void {
	repo[Symbol.dispose]?.();
}

function readFrame(message: WSMessage): { type?: string; id?: string } | undefined {
	if (typeof message !== "string") return;
	try {
		return JSON.parse(message);
	} catch {
		return;
	}
}

/** Persisted, client-broadcast session state. Must not hold secrets. */
export interface BuilderState extends BuilderReadinessState {
	siteReady: boolean;
	interruptedChange?: string;
	initialGeneration?: InitialGeneration;
	/** Whether the first full build turn has begun (persists across DO eviction). */
	buildStarted?: boolean;
	/** The first build turn began and has not finished, so recovery resumes it as such. */
	initialBuildInFlight?: boolean;
	/** Quality-filtered metrics for the completed first build. */
	initialBuildBenchmark?: InitialBuildBenchmark;
	/** Cost and timing of the most recent model turn, for smoke runs. */
	lastTurnMetrics?: Omit<TurnMetricsRecord, "stepTimings">;
	previewUrl?: string;
	provisionError?: string;
	/** A visible warning when the latest site checkpoint could not be persisted. */
	persistenceError?: string;
	/**
	 * Current progress line ("Installing dependencies..."). Kept in state
	 * rather than a fire-and-forget broadcast so clients that connect
	 * mid-provision (or refresh) still see it.
	 */
	status?: string;
	/**
	 * A chat turn is running. The status line is session-wide (opening a site
	 * restores its preview too), so clients use this to attribute progress to
	 * a turn, including after a reload before the turn's first chunk.
	 */
	turnActive?: boolean;
	/**
	 * Last temporary-account deploy. The claim URL is the user's own (it grants
	 * ownership of their throwaway preview account), so it is safe to broadcast
	 * to this session's client. Expires 60 minutes after `at`.
	 */
	deploy?: { liveUrl?: string; claimUrl?: string; at: number };
	/** Last successfully promoted read-only Workers for Platforms snapshot. */
	publication?: {
		liveUrl: string;
		releaseId: string;
		sourceRevision: string;
		at: number;
	};
	/**
	 * Host the app was loaded from (client's `window.location.host`), sent with
	 * each chat request. Used to build a preview URL that routes back to the
	 * serving worker -- in dev this is `localhost:<port>` so the preview proxy
	 * reaches the LOCAL worker/Sandbox DO instead of production. Persisted so
	 * recovery turns (which may carry no request body) still have it.
	 */
	appHost?: string;
	/** Next-step prompts for the composer, from a small model after the latest successful build. */
	suggestions?: Suggestion[];
	/**
	 * Every sandbox slot is taken: the site waits behind `ahead` others (unknown
	 * when the platform is full), or `gaveUp` waiting until it is retried.
	 */
	sandboxWait?: { ahead?: number; gaveUp?: boolean };
	/** The idle container was stopped; the saved site starts again when it is opened or used. */
	sandboxPaused?: boolean;
}

/** A Workers RPC failure that the platform says may succeed if repeated. */
function isRetryableObjectError(error: unknown): boolean {
	const flags = error as { retryable?: unknown; overloaded?: unknown } | null;
	return Boolean(flags && flags.retryable === true && flags.overloaded !== true);
}

/** Resolve after `ms`, or reject with the abort reason as soon as `signal` aborts. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal!.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** `promise`'s value, or undefined as soon as `signal` aborts; the work itself goes on. */
function unlessAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
	if (!signal) return promise;
	return new Promise((resolve, reject) => {
		const onAbort = () => resolve(undefined);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
		if (signal.aborted) onAbort();
	});
}

/** `promise`, or its abort reason as soon as `signal` aborts; the work itself goes on. */
async function abortableWait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	const value = await unlessAborted(promise, signal);
	signal?.throwIfAborted();
	return value as T;
}

/** True for hosts that resolve to the local machine (dev servers). */
function isLocalHostname(host: string): boolean {
	const h = host.split(":")[0] ?? "";
	return h === "localhost" || h === "127.0.0.1" || h === "0.0.0.0" || h.endsWith(".localhost");
}

/**
 * Turn a thrown turn error into a short, user-facing message. Container drains
 * on a new-version rollout (and cold-start races) are transient -- the fix is
 * to wait a moment and resend -- so we say so rather than showing a raw stack
 * (or, worse, nothing at all).
 */
function friendlyTurnError(error: unknown): string {
	const m = error instanceof Error ? error.message : String(error);
	// The owner can act on this one as it stands.
	if (
		m === SLOTS_BUSY ||
		m === "Guest project limit reached. Sign in to keep building." ||
		m === "Project ownership is changing. Sign in again to continue."
	)
		return m;
	if (
		/rollout|signalled the container to exit|container .*(exit|not ready|unavailable|starting)|no container instance|failed to start|container is not running|network connection lost|blockConcurrencyWhile|durable object.*reset|internal error/i.test(
			m,
		)
	) {
		return "The build environment was just updated or is still starting up. Give it a few seconds and send your message again.";
	}
	return "Something went wrong on that turn. Please try again in a moment.";
}

export class BuilderAgent extends Agent<Env, BuilderState> {
	private readonly sessions = new Sessions();
	private readonly history = this.sessions.session();
	private readonly inbox: BuilderInbox;
	private readonly builder: BuilderHarness;
	private readonly chatAdmission = new SerialTaskQueue();
	private admittingChat = false;
	messages: UIMessage[] = [];
	private historyBefore?: string | null;
	private visible?: UIMessage;
	private running?: Promise<void>;
	private controller?: AbortController;
	private stopPromise: Promise<void> | null = null;
	private activeInitialUserMessageId?: string;
	private activeBuild?: BuildConvergence;
	/** The running turn's tools wait here for its site. */
	private siteGate?: SiteGate;
	override initialState: BuilderState = { siteReady: false };

	constructor(ctx: AgentContext, env: Env) {
		super(ctx, env);

		this.inbox = new BuilderInbox(ctx.storage.sql);
		this.builder = new BuilderHarness(
			ctx.storage.sql,
			env,
			() => this.name,
			(name) => this.interrupted(name),
		);
		this.lifecycle.use(this.sessions);
		this.lifecycle.use(this.builder.pi);
		this.releaseInterruptedActivity();
		const frameworkOnConnect = this.onConnect.bind(this);
		this.onConnect = async (connection: Connection, context: ConnectionContext) => {
			const auth = readVerifiedAgentAuth(context.request);
			const live = auth ? await this.agentAuthStatus(auth) : "ended";
			if (live !== "live") {
				if (live === "unavailable") connection.close(CLOSE_TRY_AGAIN, "Try again");
				else connection.close(CLOSE_NOT_FOUND, "Project not found");
				return;
			}
			const previous =
				connection.state && typeof connection.state === "object" ? connection.state : {};
			connection.setState({ ...previous, emdashAuth: auth });
			return frameworkOnConnect(connection, context);
		};

		const frameworkOnRequest = this.onRequest.bind(this);
		this.onRequest = async (request: Request) => {
			const auth = readVerifiedAgentAuth(request);
			const live = auth ? await this.agentAuthStatus(auth) : "ended";
			if (live === "unavailable") {
				return Response.json({ error: "Try again." }, { status: 503 });
			}
			if (live !== "live") {
				return Response.json({ error: "Project not found." }, { status: 404 });
			}
			if (request.method === "GET" && new URL(request.url).pathname.endsWith("/get-messages")) {
				await this.lifecycle.start();
				return streamDisplayHistory(this.history, this.visible);
			}
			return frameworkOnRequest(request);
		};

		const frameworkOnMessage = this.onMessage.bind(this);
		this.onMessage = async (connection: Connection, message: WSMessage) => {
			const auth = (connection.state as { emdashAuth?: VerifiedAgentAuth } | null)?.emdashAuth;
			const live = auth ? await this.agentAuthStatus(auth) : "ended";
			if (!auth || live !== "live") {
				if (live === "unavailable") connection.close(CLOSE_TRY_AGAIN, "Try again");
				else connection.close(CLOSE_NOT_FOUND, "Project not found");
				return;
			}
			const frame = readFrame(message);
			if (frame?.type === "cf_agent_use_chat_request") {
				connection.send(
					JSON.stringify({
						type: "cf_agent_use_chat_response",
						id: frame.id,
						done: true,
						error: true,
						body: "The builder has been updated. Reload this tab before sending your message.",
					}),
				);
				return;
			}
			const request = parseBuilderChatRequest(frame);
			const currentOwner = this.getOwnerRecord();
			if (!currentOwner || !equalTokenDigest(currentOwner.ownerKey, auth.ownerKey)) {
				connection.close(CLOSE_NOT_FOUND, "Project not found");
				return;
			}

			if (request) {
				await this.chatAdmission.run(async () => {
					if ("error" in request) {
						connection.send(
							JSON.stringify({ type: "builder_chat_ack", id: request.id, error: request.error }),
						);
						return;
					}
					const catalog = this.env.ProjectCatalog.getByName(auth.ownerKey);
					this.admittingChat = true;
					try {
						if (!(await catalog.beginProjectTurn(auth.ownerKey, this.name, auth.sessionHash))) {
							connection.close(CLOSE_NOT_FOUND, "Project not found");
							return;
						}
						try {
							const error = await this.acceptMessage(request, auth);
							connection.send(JSON.stringify({ type: "builder_chat_ack", id: request.id, error }));
						} finally {
							if (!this.inbox.next()) await catalog.endProjectTurn(auth.ownerKey, this.name);
						}
					} finally {
						this.admittingChat = false;
					}
				});
				return;
			}
			if (frame?.type === "cf_agent_stream_resume_request") {
				connection.send(
					JSON.stringify({ type: "cf_agent_chat_messages", messages: this.messages }),
				);
			}
			const cancelledId = frame?.type === "cf_agent_chat_request_cancel" ? frame.id : undefined;

			if (cancelledId && this.inbox.next()?.requestId === cancelledId) {
				await this.requestStop(this.state.initialGeneration?.id);
				return;
			}
			return frameworkOnMessage(connection, message);
		};
	}

	private ensureRevokedSessionsTable() {
		this.sql`CREATE TABLE IF NOT EXISTS revoked_account_sessions (
			session_hash TEXT PRIMARY KEY,
			expires_at INTEGER NOT NULL
		)`;
	}

	private isAccountSessionRevoked(sessionHash: string): boolean {
		this.ensureRevokedSessionsTable();
		return (
			this.sql<{
				session_hash: string;
			}>`SELECT session_hash FROM revoked_account_sessions WHERE session_hash = ${sessionHash} LIMIT 1`
				.length > 0
		);
	}

	private closeInvalidAccountConnections(now = Date.now()): string[] {
		const closed: string[] = [];
		for (const connection of this.getConnections()) {
			const auth = (connection.state as { emdashAuth?: VerifiedAgentAuth } | null)?.emdashAuth;
			if (
				auth?.kind === "account" &&
				(!auth.expiresAt ||
					auth.expiresAt <= now ||
					!auth.sessionHash ||
					this.isAccountSessionRevoked(auth.sessionHash))
			) {
				closed.push(connection.id);
				connection.close(CLOSE_NOT_FOUND, "Session ended");
			}
		}
		return closed;
	}

	override setState(state: BuilderState): void {
		this.closeInvalidAccountConnections();
		this.stateWrittenHere = true;
		super.setState(state);
	}

	/**
	 * Builder state is written only by the server. The SDK otherwise applies a
	 * connected client's `cf_agent_state` message verbatim, which would let a
	 * client repoint `previewUrl` (where upload_media sends the site's API
	 * token) or fake readiness flags. The client only reads state.
	 */
	override validateStateChange(_nextState: BuilderState, source: Connection | "server"): void {
		if (source !== "server") throw new Error("Builder state is read-only for clients.");
	}

	/**
	 * Set once this instance writes state. Until then, progress in state (the
	 * status line, a preview restore) was left by an evicted instance and
	 * describes work that no longer runs.
	 */
	private stateWrittenHere = false;

	/**
	 * Chat turns and setup this instance is running now. Activity rows outlive
	 * the instance (chat rows wait for recovery), so they cannot say whether
	 * work is live; only work begun here can.
	 */
	private liveBuildWork = new Map<string, { kind: string; startedAt: number }>();
	/** Every kind of owner work this instance is running; it cannot outlive the instance. */
	private readonly liveOwnerWork = new Set<string>();
	/** What this instance last told the owner's catalogue about building. */
	private reportedBuilding = false;
	private lastBuildReportAt = 0;
	private buildActivityChain: Promise<void> = Promise.resolve();

	/** Before this instance writes state, its progress describes work an evicted instance ran. */
	private resetProgressLeftByEviction(): void {
		if (this.stateWrittenHere || !this.hasProgressInState()) return;
		// A recovered turn marks itself active again when it resumes.
		this.setState({
			...this.state,
			status: "",
			previewRestarting: false,
			turnActive: false,
			...(this.isWaitingForSandbox() && { sandboxWait: undefined }),
		});
	}

	private hasProgressInState(): boolean {
		return Boolean(
			this.state.status ||
			this.state.previewRestarting ||
			this.state.turnActive ||
			this.isWaitingForSandbox(),
		);
	}

	private isWaitingForSandbox(): boolean {
		return Boolean(this.state.sandboxWait && !this.state.sandboxWait.gaveUp);
	}

	override broadcast(message: string | ArrayBuffer | ArrayBufferView, without?: string[]): void {
		const invalid = this.closeInvalidAccountConnections();
		super.broadcast(message, [...new Set([...(without ?? []), ...invalid])]);
	}

	/** Bounded in-memory console history, for reload/late-connect rehydration. */
	private consoleBuffer: string[] = [];
	private devServerErrors: Array<{ at: number; text: string }> = [];
	private latestUserMessageId(): string | undefined {
		return [...this.messages].reverse().find((message) => message.role === "user")?.id;
	}

	private ensureInitialGeneration(): InitialGeneration | undefined {
		if (this.state.initialGeneration) return this.state.initialGeneration;
		if (this.state.complete) return;
		const id = this.messages.find((message) => message.role === "user")?.id;
		if (!id) return;
		const generation: InitialGeneration = { id, status: "preparing" };
		this.setState({ ...this.state, initialGeneration: generation });
		return generation;
	}

	private setInitialGenerationStatus(
		status: InitialGenerationStatus,
		terminalMessageId?: string,
		previewShotId?: string,
	): void {
		const current = this.state.initialGeneration;
		if (
			!current ||
			current.status === "ready" ||
			(current.status === "stopping" && status !== "stopping" && status !== "stopped") ||
			(current.status === "stopped" && status !== "stopped") ||
			(current.status === "failed" && status !== "failed" && status !== "stopped")
		)
			return;
		if (
			(status === "stopping" || status === "stopped" || status === "failed") &&
			!terminalMessageId
		) {
			terminalMessageId = this.activeInitialUserMessageId ?? this.latestUserMessageId();
		}
		if (
			current.status === status &&
			current.terminalMessageId === terminalMessageId &&
			current.previewShotId === previewShotId
		)
			return;
		this.setState({
			...this.state,
			initialGeneration: {
				id: current.id,
				status,
				...(previewShotId ? { previewShotId } : {}),
				...(terminalMessageId ? { terminalMessageId } : {}),
			},
		});
		// Setup only counts as building while the first build is underway.
		this.syncBuildActivity();
	}

	private requestStop(generationId?: string): Promise<void> {
		if (this.stopPromise) return this.stopPromise;
		const generation = this.state.initialGeneration;
		if (generationId && generationId !== generation?.id) return Promise.resolve();
		const initial = generation && generation.status !== "ready";
		const stoppedAt = this.activeInitialUserMessageId ?? this.latestUserMessageId();
		this.inbox.stop();
		if (initial) this.setInitialGenerationStatus("stopping", stoppedAt);
		this.controller?.abort();
		this.provisionController?.abort();
		this.initialScaffoldPrefetch.cancel();
		this.stopPromise = Promise.resolve()
			.then(async () => {
				this.startQueue();
				if (this.inbox.next()?.step.kind === "running") await this.builder.pi.abort();
				const setup = this.provisionPromise;
				const active = this.activeProvisionPromise;
				await Promise.allSettled([this.running, setup, active, this.activeBuild?.waitForIdle()]);
				if (this.provisionPromise === setup) this.provisionPromise = null;
				if (this.activeProvisionPromise === active) this.activeProvisionPromise = null;
				if (initial) this.setInitialGenerationStatus("stopped", stoppedAt);
				this.sendStatus("");
			})
			.finally(() => {
				this.stopPromise = null;
			});
		return this.stopPromise;
	}

	async stopGeneration(generationId?: string): Promise<boolean> {
		if (generationId && generationId !== this.state.initialGeneration?.id) return false;
		await this.requestStop(generationId);
		return true;
	}

	private interrupted(name: string) {
		this.setState({ ...this.state, interruptedChange: name });
	}

	async acknowledgeInterruptedChange(name: string): Promise<boolean> {
		if (this.state.interruptedChange !== name || this.running) return false;
		this.builder.actions.acknowledge();
		this.inbox.clearError();
		this.updateChat([], { error: null });
		this.setState({ ...this.state, interruptedChange: undefined });
		this.startQueue();
		return true;
	}
	async stopInitialGeneration(generationId: string): Promise<boolean> {
		const generation = this.state.initialGeneration;
		if (!generation || generation.id !== generationId || generation.status === "ready")
			return false;
		await this.requestStop(generationId);
		return true;
	}

	/** Retry the existing serialized session checkpoint without exposing its details. */
	async retrySessionSave(): Promise<boolean> {
		if (!this.state.persistenceError) return true;
		await this.backupSite();
		return !this.state.persistenceError;
	}

	/**
	 * In-flight provision promise. Set on the first message of a session
	 * (when the interview turn streams) and awaited on the next turn before
	 * tools/MCP are used. Re-set on cold start if a build turn arrives
	 * before provision is durable in this.state.
	 */
	private provisionPromise: Promise<ProvisionResult> | null = null;
	private activeProvisionPromise: Promise<ProvisionResult> | null = null;
	/** Whether setup has read all a first build's model needs to start; false if it ended without. */
	private scaffoldReady?: Promise<boolean>;
	private onScaffoldReady?: (ready: boolean) => void;
	private provisionController: AbortController | null = null;

	private readonly checkpoints = new SessionCheckpoints({
		sandbox: () => this.sandboxOps(),
		previewGeneration: () => this.env.Sandbox.getByName(this.name).getPreviewGeneration(),
		// A restore under way, or one this turn saw fail, leaves no site of the session's to save.
		canSave: () =>
			!this.isDeletionPending() &&
			this.state.siteReady &&
			!this.restoringSite &&
			!this.siteGate?.failed &&
			!this.setupIsRepeating(),
		mintWriteAccess: () => this.ensureArtifactsRepo(),
		readPhase: () => this.readSecret("checkpointPhase"),
		writePhase: (phase) => this.writeSecret("checkpointPhase", phase),
		getError: () => this.state.persistenceError,
		setError: (persistenceError) => this.setState({ ...this.state, persistenceError }),
		status: (status) => this.sendStatus(status),
		log: (line) => this.sendConsole(line),
		uploaded: () => this.deleteSecret(UNSAVED_SETUP),
	});
	private deletionPromise?: Promise<"deleted" | "retry">;

	/** Coalesce sidebar, chat-recovery and restart requests for the same sleeping site. */
	private recoveryPromise: Promise<SiteRecoveryResult> | null = null;
	/** Deletion ends a recovery's wait for a slot: the site is going, and its place goes to the next. */
	private recoverySlotWait?: AbortController;
	/** An idle-stop check under way, which later asks share. */
	private stopCheck?: Promise<{ busy: boolean }>;
	private recoveryReconnectMcp = false;
	/** A recovery has not yet found the site's dev server running: the container may hold no site. */
	private restoringSite = false;
	/** Astro's Cloudflare dev runner becomes unresponsive under parallel MCP requests. */
	private mcpCallQueue = new SerialTaskQueue();

	private readonly preview = new BuilderPreview({
		sql: (strings, ...values) => this.sql(strings, ...values),
		sandbox: () => this.env.Sandbox.getByName(this.name),
		waitUntil: (work) => this.ctx.waitUntil(work),
		reload: (initialBuild, refreshed) => {
			const update = recordPersonalizationMilestone(this.state, initialBuild, refreshed);
			if (update) this.publishMilestone("personalized", update);
			this.broadcast(JSON.stringify({ type: "reload" }));
		},
		log: (line) => this.sendConsole(line),
	});

	/**
	 * Cached template AGENTS.md (per-template body included). Populated
	 * lazily after provision. Lost on eviction; re-read on demand.
	 */
	private templateGuidance: string | undefined;

	/** Attempt-owned, in-memory source snapshot for the unstarted first build. */
	private initialScaffoldPrefetch = new InitialScaffoldPrefetch();

	/** Durable, server-only store for the site's API token (never broadcast). */
	private ensureSecretsTable() {
		this.sql`CREATE TABLE IF NOT EXISTS builder_secrets (k TEXT PRIMARY KEY, v TEXT NOT NULL)`;
	}

	async getPreviewThumbnail(
		shotId: string,
	): Promise<{ base64: string; mediaType: "image/png" } | null> {
		return this.preview.getThumbnail(shotId);
	}

	/**
	 * A restore no tool result has reported to the model yet. Kept in storage:
	 * the object can be evicted between the restore and the turn that hears it.
	 */
	private get restoreUnreported(): boolean {
		return this.readSecret("restoreUnreported") === "1";
	}

	private set restoreUnreported(unreported: boolean) {
		if (unreported) {
			this.writeSecret("restoreUnreported", "1");
		} else {
			this.ensureSecretsTable();
			this.sql`DELETE FROM builder_secrets WHERE k = 'restoreUnreported'`;
		}
	}

	private deleteSecret(key: string): void {
		this.ensureSecretsTable();
		this.sql`DELETE FROM builder_secrets WHERE k = ${key}`;
	}

	/** A server-only value that is not broadcast with state. */
	private readSecret(key: string): string | undefined {
		this.ensureSecretsTable();
		return this.sql<{ v: string }>`SELECT v FROM builder_secrets WHERE k = ${key}`[0]?.v;
	}

	private writeSecret(key: string, value: string): void {
		this.ensureSecretsTable();
		this.sql`INSERT OR REPLACE INTO builder_secrets (k, v) VALUES (${key}, ${value})`;
	}

	private persistApiToken(token: string) {
		this.ensureSecretsTable();
		this.sql`INSERT OR REPLACE INTO builder_secrets (k, v) VALUES ('apiToken', ${token})`;
	}

	private getApiToken(): string | undefined {
		this.ensureSecretsTable();
		const rows = this.sql<{ v: string }>`SELECT v FROM builder_secrets WHERE k = 'apiToken'`;
		return rows[0]?.v;
	}

	private markWfpCleanupRequired(): void {
		this.ensureSecretsTable();
		this.sql`INSERT OR REPLACE INTO builder_secrets (k, v) VALUES ('wfpCleanupRequired', '1')`;
	}

	private isWfpCleanupRequired(): boolean {
		this.ensureSecretsTable();
		return (
			this.sql`SELECT 1 FROM builder_secrets WHERE k = 'wfpCleanupRequired' LIMIT 1`.length > 0
		);
	}

	private getOwnerRecord(): { ownerKey: string } | undefined {
		this.ensureSecretsTable();
		if (this.isDeletionPending()) return undefined;
		const row = this.sql<{ v: string }>`SELECT v FROM builder_secrets WHERE k = 'ownerDigest'`[0];
		return row ? { ownerKey: row.v } : undefined;
	}

	private isDeletionPending(): boolean {
		this.ensureSecretsTable();
		return this.sql`SELECT v FROM builder_secrets WHERE k = 'deleting'`.length > 0;
	}

	private ensureOwnerActivityTable() {
		this.sql`CREATE TABLE IF NOT EXISTS owner_activity (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			started_at INTEGER NOT NULL
		)`;
	}

	private ensurePublishAttemptsTable() {
		this.sql`CREATE TABLE IF NOT EXISTS builder_publish_attempts (
			release_id TEXT NOT NULL,
			publication_epoch INTEGER NOT NULL,
			attempt INTEGER NOT NULL,
			pending INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (release_id, publication_epoch)
		)`;
	}

	private getPublishAttempt(releaseId: string, publicationEpoch: number): number {
		this.ensurePublishAttemptsTable();
		const now = Date.now();
		this.sql`INSERT OR IGNORE INTO builder_publish_attempts
			(release_id, publication_epoch, attempt, pending, updated_at)
			VALUES (${releaseId}, ${publicationEpoch}, 0, 0, ${now})`;
		this.sql`UPDATE builder_publish_attempts SET updated_at = ${now}
			WHERE release_id = ${releaseId} AND publication_epoch = ${publicationEpoch}`;
		this.sql`DELETE FROM builder_publish_attempts WHERE pending = 0 AND rowid NOT IN (
			SELECT rowid FROM builder_publish_attempts WHERE pending = 0
			ORDER BY updated_at DESC, rowid DESC LIMIT 20
		)`;
		return this.sql<{ attempt: number }>`SELECT attempt FROM builder_publish_attempts
			WHERE release_id = ${releaseId} AND publication_epoch = ${publicationEpoch}`[0]!.attempt;
	}

	private markPublishAttemptPending(releaseId: string, publicationEpoch: number): void {
		this.ensurePublishAttemptsTable();
		this.sql`UPDATE builder_publish_attempts SET pending = 1, updated_at = ${Date.now()}
			WHERE release_id = ${releaseId} AND publication_epoch = ${publicationEpoch}`;
	}

	private advancePublishAttempt(releaseId: string, publicationEpoch: number): void {
		this.ensurePublishAttemptsTable();
		this.sql`UPDATE builder_publish_attempts
			SET attempt = attempt + 1, pending = 0,
				updated_at = ${Date.now()}
			WHERE release_id = ${releaseId} AND publication_epoch = ${publicationEpoch}`;
	}

	private clearPublishAttempt(releaseId: string, publicationEpoch: number): void {
		this.ensurePublishAttemptsTable();
		this.sql`DELETE FROM builder_publish_attempts
			WHERE release_id = ${releaseId} AND publication_epoch = ${publicationEpoch}`;
	}

	private hasPendingPublishAttempt(): boolean {
		this.ensurePublishAttemptsTable();
		return this.sql`SELECT 1 FROM builder_publish_attempts WHERE pending = 1 LIMIT 1`.length > 0;
	}

	private beginOwnerActivity(id: string, kind: string) {
		this.liveOwnerWork.add(id);
		this.ensureOwnerActivityTable();
		this.sql`INSERT OR IGNORE INTO owner_activity (id, kind, started_at)
			VALUES (${id}, ${kind}, ${Date.now()})`;
		if (kind === "chat") this.syncTurnActive();
		if (kind === "chat" || kind === "provision") {
			// Chat turns run one at a time; an earlier one here was interrupted.
			if (kind === "chat") {
				for (const [workId, work] of this.liveBuildWork) {
					if (work.kind === "chat" && workId !== id) this.liveBuildWork.delete(workId);
				}
			}
			this.liveBuildWork.set(id, { kind, startedAt: Date.now() });
			this.syncBuildActivity();
		}
	}

	private finishOwnerActivity(id: string) {
		this.liveOwnerWork.delete(id);
		this.ensureOwnerActivityTable();
		this.sql`DELETE FROM owner_activity WHERE id = ${id}`;
		if (id.startsWith("chat:")) this.syncTurnActive();
		if (this.liveBuildWork.delete(id)) this.syncBuildActivity();
	}

	/**
	 * Building, for other tabs' sidebars: a chat turn is running, or the first
	 * build's setup is (not while it waits for the user's answers).
	 */
	private isBuildingNow(): boolean {
		const now = Date.now();
		const kinds = new Set(
			[...this.liveBuildWork.values()]
				.filter((work) => now - work.startedAt < BUILD_ACTIVITY_MAX_MS)
				.map((work) => work.kind),
		);
		if (kinds.has("chat")) return true;
		const status = this.state.initialGeneration?.status;
		return kinds.has("provision") && status !== undefined && isInitialGenerationActive(status);
	}

	/**
	 * Tell the owner's catalogue when building starts or stops. The catalogue
	 * lets the flag lapse on its own, so a scheduled renewal keeps it up while
	 * work continues and an evicted or crashed instance never leaves a site
	 * shimmering. The renewal uses the alarm, never an in-memory timer, so it
	 * does not keep the object awake.
	 */
	private syncBuildActivity() {
		const building = this.isBuildingNow();
		if (building === this.reportedBuilding) return;
		this.reportedBuilding = building;
		this.reportBuildActivity(building);
		this.queueBuildRenewal(building);
	}

	/**
	 * Scheduled while building: renew the flag, or clear it and stop once this
	 * instance has no live work (a renewal an evicted instance left lands here).
	 */
	async renewBuildActivity(): Promise<void> {
		const building = this.isBuildingNow();
		this.reportedBuilding = building;
		this.reportBuildActivity(building);
		if (!building) this.queueBuildRenewal(false);
		await this.buildActivityChain;
	}

	private queueBuildRenewal(on: boolean) {
		this.buildActivityChain = this.buildActivityChain
			.then(async () => {
				if (on) {
					await this.scheduleEvery(BUILD_ACTIVITY_RENEW_MS / 1000, "renewBuildActivity");
					return;
				}
				for (const schedule of await this.listSchedules()) {
					if (schedule.callback === "renewBuildActivity") await this.cancelSchedule(schedule.id);
				}
			})
			.catch((error: unknown) =>
				console.warn("[BuilderAgent] building flag renewal not updated:", error),
			);
	}

	/**
	 * Renew from the work itself. A turn resumed after eviction runs inside the
	 * alarm, where the scheduled renewal cannot fire until it ends.
	 */
	private touchBuildActivity() {
		if (!this.reportedBuilding || Date.now() - this.lastBuildReportAt < BUILD_ACTIVITY_RENEW_MS) {
			return;
		}
		if (this.isBuildingNow()) this.reportBuildActivity(true);
	}

	/** Reports stay in order and never hold up the work they describe. */
	private reportBuildActivity(active: boolean) {
		const owner = this.getOwnerRecord();
		if (!owner) return;
		if (active) this.lastBuildReportAt = Date.now();
		const projectId = this.name;
		this.buildActivityChain = this.buildActivityChain
			.then(() =>
				this.env.ProjectCatalog.getByName(owner.ownerKey).setProjectActivity(
					owner.ownerKey,
					projectId,
					active,
				),
			)
			.then(
				() => {},
				(error: unknown) => console.warn("[BuilderAgent] building flag not updated:", error),
			);
	}

	/** Mirror the durable chat-turn rows into broadcast state for every connected tab. */
	private syncTurnActive() {
		const active =
			this.sql<{ id: string }>`SELECT id FROM owner_activity WHERE kind = 'chat' LIMIT 1`.length >
			0;
		// Chat recovery can settle a turn before onStart runs. Writing state first
		// would make onStart keep an evicted instance's progress, so reset it here.
		const stale = !this.stateWrittenHere && this.hasProgressInState();
		if (!stale && Boolean(this.state.turnActive) === active) return;
		this.setState({
			...this.state,
			...(stale && {
				status: "",
				previewRestarting: false,
				...(this.isWaitingForSandbox() && { sandboxWait: undefined }),
			}),
			turnActive: active,
		});
	}

	/**
	 * Activity rows outlive the instance that ran the work. A new instance
	 * runs none of it, so rows it inherits are left over from eviction. Chat
	 * turns retain a durable input record that the next instance checks on startup.
	 */
	private releaseInterruptedActivity() {
		this.ensureOwnerActivityTable();
		this.sql`DELETE FROM owner_activity WHERE kind != 'chat'`;
	}

	private hasOwnerActivity(): boolean {
		this.ensureOwnerActivityTable();
		return this.sql<{ id: string }>`SELECT id FROM owner_activity LIMIT 1`.length > 0;
	}

	/** Work started within the longest any work should take; older rows are hung or left over. */
	private hasRecentOwnerActivity(): boolean {
		this.ensureOwnerActivityTable();
		const since = Date.now() - BUILD_ACTIVITY_MAX_MS;
		return (
			this.sql<{ id: string }>`SELECT id FROM owner_activity WHERE started_at > ${since} LIMIT 1`
				.length > 0
		);
	}

	private hasOwnerActivityKind(kind: string): boolean {
		this.ensureOwnerActivityTable();
		return (
			this.sql<{ id: string }>`SELECT id FROM owner_activity WHERE kind = ${kind} LIMIT 1`.length >
			0
		);
	}

	private async withOwnerActivity<T>(kind: string, operation: () => Promise<T>) {
		const id = `${kind}:${crypto.randomUUID()}`;
		this.beginOwnerActivity(id, kind);
		try {
			return await operation();
		} finally {
			this.finishOwnerActivity(id);
		}
	}

	private closeAgentConnections(code: number, reason: string) {
		for (const connection of this.getConnections()) connection.close(code, reason);
	}

	/** Ask tabs authorized as someone other than `ownerKey` to reconnect with their current cookie. */
	private closeStaleAgentConnections(ownerKey: string, reason: string) {
		for (const connection of this.getConnections()) {
			const auth = (connection.state as { emdashAuth?: VerifiedAgentAuth } | null)?.emdashAuth;
			if (!auth || !equalTokenDigest(auth.ownerKey, ownerKey)) {
				connection.close(CLOSE_RECONNECT, reason);
			}
		}
	}

	async revokeSessionConnections(sessionHash: string, expiresAt: number): Promise<void> {
		if (!sessionHash || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) return;
		this.ensureRevokedSessionsTable();
		this.sql`DELETE FROM revoked_account_sessions WHERE session_hash IN (
			SELECT session_hash FROM revoked_account_sessions WHERE expires_at <= ${Date.now()} LIMIT 100
		)`;
		this.sql`INSERT OR REPLACE INTO revoked_account_sessions (session_hash, expires_at)
			VALUES (${sessionHash}, ${expiresAt})`;
		for (const connection of this.getConnections()) {
			const auth = (connection.state as { emdashAuth?: VerifiedAgentAuth } | null)?.emdashAuth;
			if (
				auth?.kind === "account" &&
				auth.sessionHash &&
				equalTokenDigest(auth.sessionHash, sessionHash)
			) {
				connection.close(CLOSE_NOT_FOUND, "Session ended");
			}
		}
		// Inputs are durable and resume after eviction, so closing sockets is not enough.
		const cancelled = this.inbox.cancelSession(sessionHash);
		if (cancelled.length) {
			const current = this.inbox.next();
			if (current && cancelled.includes(current.id)) {
				this.controller?.abort();
				if (current.step.kind === "running") await this.builder.pi.abort().catch(() => undefined);
			}
			this.startQueue();
		}
	}

	/**
	 * Whether a tab's credential still opens this project: "unavailable" when the
	 * check itself failed, so the tab tries again rather than giving up.
	 */
	private async agentAuthStatus(
		auth: VerifiedAgentAuth,
	): Promise<"live" | "ended" | "unavailable"> {
		const owner = this.getOwnerRecord();
		if (!owner || !equalTokenDigest(owner.ownerKey, auth.ownerKey)) {
			return "ended";
		}
		let credentialLive: boolean;
		try {
			if (auth.kind === "guest") {
				credentialLive = await this.env.ProjectCatalog.getByName(
					auth.ownerKey,
				).authorizeActiveGuest(auth.ownerKey);
			} else {
				if (!auth.sessionHash || !auth.expiresAt || auth.expiresAt <= Date.now()) return "ended";
				if (this.isAccountSessionRevoked(auth.sessionHash)) return "ended";
				credentialLive = await AccountAuthStore.fromEnv(
					this.env as Env & IdentityBindings,
				).isSessionHashLive(auth.sessionHash);
			}
		} catch (error) {
			console.warn("[BuilderAgent] credential check unavailable:", error);
			return "unavailable";
		}
		const currentOwner = this.getOwnerRecord();
		return credentialLive && currentOwner && equalTokenDigest(currentOwner.ownerKey, auth.ownerKey)
			? "live"
			: "ended";
	}

	/** Bind a newly-created project to its server-issued owner key. */
	async initializeOwnership(ownerKey: string): Promise<boolean> {
		this.ensureSecretsTable();
		this.sql`INSERT OR IGNORE INTO builder_secrets (k, v) VALUES ('ownerDigest', ${ownerKey})`;
		return this.authorizeProject(ownerKey);
	}

	/**
	 * Bind an unanchored project to a retry-stable creation capability. The
	 * capability may repair a lost guest cookie or an auth change only before
	 * the first brief starts any work; afterward ordinary ownership rules win.
	 */
	async initializeCreationOwnership(ownerKey: string, creationDigest: string): Promise<boolean> {
		this.ensureSecretsTable();
		const recordedCreation = this.sql<{
			v: string;
		}>`SELECT v FROM builder_secrets WHERE k = 'creationDigest'`[0]?.v;
		if (!recordedCreation) {
			this.sql`INSERT OR IGNORE INTO builder_secrets (k, v) VALUES ('ownerDigest', ${ownerKey})`;
			this.sql`INSERT OR IGNORE INTO builder_secrets (k, v) VALUES ('creationDigest', ${creationDigest})`;
			return this.authorizeProject(ownerKey);
		}
		if (!equalTokenDigest(recordedCreation, creationDigest)) return false;
		if (await this.authorizeProject(ownerKey)) return true;
		const previousOwner = this.getOwnerRecord()?.ownerKey;
		if (!previousOwner) return false;
		const anchored = Boolean(
			this.messages.length > 0 ||
			this.state.siteReady ||
			this.state.buildStarted ||
			this.state.initialGeneration ||
			this.hasOwnerActivity(),
		);
		if (anchored) return false;
		const changed = this.sql<{
			v: string;
		}>`UPDATE builder_secrets SET v = ${ownerKey}
			WHERE k = 'ownerDigest' AND v = ${previousOwner} RETURNING v`;
		if (changed.length !== 1) return false;
		this.closeStaleAgentConnections(ownerKey, "Ownership changed");
		return true;
	}

	/** Called by the Worker before it forwards an Agent HTTP/WebSocket request. */
	async authorizeOwner(ownerKey: string): Promise<{ authorized: boolean }> {
		const owner = this.getOwnerRecord();
		return { authorized: Boolean(owner) && equalTokenDigest(owner!.ownerKey, ownerKey) };
	}

	async authorizeProject(ownerKey: string): Promise<boolean> {
		return (await this.authorizeOwner(ownerKey)).authorized;
	}

	canReleaseProjectTurn(ownerKey: string): boolean {
		return (
			this.getOwnerRecord()?.ownerKey !== ownerKey || (!this.admittingChat && !this.inbox.next())
		);
	}

	async confirmedPublicationUrlForOwner(ownerKey: string): Promise<string | undefined> {
		return (await this.authorizeProject(ownerKey)) ? this.state.publication?.liveUrl : undefined;
	}

	async openProjectSession(ownerKey: string) {
		const authorized = await this.authorizeProject(ownerKey);
		return authorized
			? { authorized, previewUrl: this.state.previewUrl, initialMessages: this.messages }
			: { authorized };
	}

	/** The Worker has fenced this project in the owner's catalogue before calling. */
	async deleteProjectForOwner(
		ownerKey: string,
	): Promise<"deleted" | "busy" | "forbidden" | "retry"> {
		this.ensureSecretsTable();
		const recorded = this.sql<{
			v: string;
		}>`SELECT v FROM builder_secrets WHERE k = 'ownerDigest'`[0];
		if (!recorded) return "deleted"; // A previous attempt cleared storage; finish catalogue removal.
		if (!equalTokenDigest(recorded.v, ownerKey)) return "forbidden";
		if (!this.isDeletionPending()) {
			const generationStatus = this.state.initialGeneration?.status;
			const hasBuildWork = Boolean(
				this.state.turnActive ||
				(generationStatus && isInitialGenerationActive(generationStatus)) ||
				this.hasOwnerActivityKind("chat") ||
				this.hasOwnerActivityKind("provision") ||
				this.provisionPromise ||
				this.activeProvisionPromise ||
				this.activeBuild,
			);
			// Includes input held behind an interrupted change, which would never drain.
			if (hasBuildWork || this.inbox.next()) {
				await this.requestStop(this.state.initialGeneration?.id);
			}
			// A recovery still queued for a slot would start a container for a site being deleted.
			const slotWait = this.recoverySlotWait;
			if (slotWait) {
				slotWait.abort();
				await this.recoveryPromise?.catch(() => undefined);
			}
			const stable = !this.inbox.next() && !this.running;
			if (stable) {
				for (const row of this.sql<{
					id: string;
				}>`SELECT id FROM owner_activity WHERE kind = 'chat'`) {
					this.finishOwnerActivity(row.id);
				}
				if (
					this.state.previewRestarting &&
					!this.recoveryPromise &&
					!this.hasOwnerActivityKind("resume-preview")
				) {
					this.setState({ ...this.state, previewRestarting: false });
				}
			}
			if (
				this.hasOwnerActivity() ||
				(this.stateWrittenHere && this.hasProgressInState()) ||
				this.provisionPromise ||
				this.activeProvisionPromise ||
				this.recoveryPromise ||
				!stable
			)
				return "busy";
			this.sql`INSERT OR REPLACE INTO builder_secrets (k, v) VALUES ('deleting', '1')`;
			this.closeAgentConnections(CLOSE_GONE, "Project deleted");
		}
		this.deletionPromise ??= (async () => {
			await this.checkpoints.drain();
			try {
				await this.eraseProjectData();
				return "deleted" as const;
			} catch (error) {
				console.error(
					"[BuilderAgent] project deletion failed",
					redactArtifactsToken(String(error)),
				);
				return "retry" as const;
			}
		})();
		const deletion = this.deletionPromise;
		try {
			return await deletion;
		} finally {
			if (this.deletionPromise === deletion) this.deletionPromise = undefined;
		}
	}

	private async eraseProjectData(): Promise<void> {
		const publicationEnv = this.env as Env & PublicationEnv;
		if (publicationEnv.ProviderControlPlane && publicationEnv.WFP_RELEASES) {
			const cleanup = await publicationEnv.ProviderControlPlane.getByName(this.name).cleanupSite(
				this.name,
			);
			if (!cleanup.ok) throw new Error(`Published Site cleanup failed: ${cleanup.code}`);
		} else if (
			this.state.publication ||
			this.hasPendingPublishAttempt() ||
			this.isWfpCleanupRequired()
		) {
			throw new Error("Published Site cleanup is not configured.");
		}
		await deletePublishedSlug(this.env.AUTH_DB, this.name);
		await this.env.ARTIFACTS.delete(this.name);
		await this.env.Sandbox.getByName(this.name).deleteProjectData();
		await this.lifecycle.disableAlarms();
		await this.lifecycle.dispose();
		await this.ctx.storage.deleteAll();
	}

	async claimOwnership(
		expectedGuestKey: string,
		accountOwnerKey: string,
	): Promise<"claimed" | "already-claimed" | "busy" | "conflict"> {
		let owner = this.getOwnerRecord();
		if (!owner) return "conflict";
		if (equalTokenDigest(owner.ownerKey, accountOwnerKey)) {
			this.closeStaleAgentConnections(accountOwnerKey, "Ownership changed");
			return "already-claimed";
		}
		if (!equalTokenDigest(owner.ownerKey, expectedGuestKey)) return "conflict";
		// Progress an evicted instance left in state is not work: the call woke this
		// instance through onStart, which resets it; only this instance's counts.
		if (
			this.hasOwnerActivity() ||
			(this.stateWrittenHere && this.hasProgressInState()) ||
			this.provisionPromise ||
			this.recoveryPromise ||
			this.inbox.next() ||
			this.state.interruptedChange
		) {
			return "busy";
		}

		owner = this.getOwnerRecord();
		if (!owner) return "conflict";
		if (equalTokenDigest(owner.ownerKey, accountOwnerKey)) return "already-claimed";
		if (!equalTokenDigest(owner.ownerKey, expectedGuestKey)) return "conflict";
		const changed = this.sql<{
			v: string;
		}>`UPDATE builder_secrets SET v = ${accountOwnerKey} WHERE k = 'ownerDigest' AND v = ${expectedGuestKey} RETURNING v`;
		if (changed.length !== 1) return "conflict";
		this.closeAgentConnections(CLOSE_RECONNECT, "Ownership changed");
		return "claimed";
	}

	/**
	 * When a message was first saved, in ms. The chat SDK records this for each
	 * message, carrying it over when it migrates older transcripts, but exposes
	 * it through no API, so this reads the SDK's own table. A change to that
	 * table loses the time rather than failing the caller.
	 */
	private briefSavedAt(messageId: string): number | undefined {
		try {
			return (
				this.sql<{ created_at: number | null }>`
					SELECT created_at FROM cf_agents_session_messages WHERE id = ${messageId}
					ORDER BY created_at LIMIT 1
				`[0]?.created_at ?? undefined
			);
		} catch (error) {
			console.warn("[BuilderAgent] brief save time unavailable:", error);
			return undefined;
		}
	}

	async getClaimableProjectSummary(
		expectedOwnerKey: string,
	): Promise<ProjectCatalogItem | undefined> {
		if (!(await this.authorizeProject(expectedOwnerKey))) return undefined;
		const firstUser = this.messages.find((message) => message.role === "user");
		if (!firstUser) return undefined;
		const text = firstUser.parts
			?.filter((part) => part.type === "text")
			.map((part) => (part as { text?: string }).text ?? "")
			.join(" ")
			.trim();
		const titleText = text || "Untitled site";
		const words = titleText.replace(/\s+/g, " ").split(" ").slice(0, 7).join(" ");
		const title = words.length < titleText.length ? `${words}…` : words;
		const status: ProjectCatalogItem["status"] = this.state.provisionError
			? "failed"
			: this.state.publication?.liveUrl || this.state.deploy?.liveUrl
				? "live"
				: this.state.complete
					? "draft"
					: "building";
		// When the brief was first saved, so a catalogue that learns of the site
		// late (sign-in reconciliation) lists it in place, not as brand new.
		const savedAt = this.briefSavedAt(firstUser.id);
		const createdAt =
			typeof savedAt === "number" && Number.isSafeInteger(savedAt) && savedAt >= 0
				? savedAt
				: undefined;
		return {
			id: this.name,
			title,
			status,
			...(createdAt !== undefined && { createdAt }),
			updatedAt: Date.now(),
		};
	}

	async registerProjectForCurrentOwner(): Promise<void> {
		const owner = this.getOwnerRecord();
		if (!owner) throw new Error("Project owner is missing.");
		const summary = await this.getClaimableProjectSummary(owner.ownerKey);
		if (!summary) return;
		const result = await this.env.ProjectCatalog.getByName(owner.ownerKey).registerProject(
			owner.ownerKey,
			summary,
			owner.ownerKey.startsWith("account:") ? undefined : 10,
		);
		if (result !== "registered") {
			throw new Error(
				result === "limit-reached"
					? "Guest project limit reached. Sign in to keep building."
					: "Project ownership is changing. Sign in again to continue.",
			);
		}
		// A new site's first report reached the catalogue before its row did.
		if (this.reportedBuilding) this.reportBuildActivity(true);
	}

	/** Local validation hook. It is not registered as a client-callable method. */
	async provisionPreviewForValidation(hostname: string) {
		this.setState({
			...this.state,
			appHost: hostname,
			provisionError: undefined,
		});
		return this.withOwnerActivity("validation-provision", () => this.provisionSite(hostname));
	}

	/** Local validation hook. It is not registered as a client-callable method. */
	async restartPreviewForValidation() {
		return this.withOwnerActivity("validation-restart", () => this.restartDevServer());
	}

	/** Local validation hook. It is not registered as a client-callable method. */
	async capturePreviewForValidation() {
		return this.withOwnerActivity("validation-capture", async () => {
			const shot = await this.capturePreview();
			return shot.ok
				? { success: true, bytes: Math.floor((shot.base64.length * 3) / 4) }
				: { success: false, error: shot.error };
		});
	}

	/** Local validation hook: revoke forwarding without touching the site disk. */
	async deactivatePreviewForValidation() {
		return this.withOwnerActivity("validation-deactivate", async () => {
			const sandbox = this.sandboxOps();
			if (this.usesQuickTunnelPreview()) await sandbox.closeTunnel(4321);
			else await sandbox.unexposePort(4321);
			return { success: true, previewUrl: this.state.previewUrl };
		});
	}

	private usesQuickTunnelPreview(): boolean {
		const mode = (this.env as Env & { SANDBOX_PREVIEW_MODE?: string }).SANDBOX_PREVIEW_MODE;
		if (!mode || mode === "expose-port") return false;
		if (mode === "quick-tunnel") return true;
		throw new Error("SANDBOX_PREVIEW_MODE must be expose-port or quick-tunnel.");
	}

	/**
	 * Stable, per-session preview-URL token. `exposePort` mints a fresh random
	 * token when none is passed, so re-exposing on recovery (sandbox sleep, DO
	 * eviction, the interview -> build hand-off) would silently change the
	 * preview URL and 404 any client still holding the old one
	 * (`INVALID_TOKEN`). We generate one 16-char token once, persist it, and
	 * pass it to every `exposePort` call so the URL is stable for the session's
	 * life. The default stays 16 random hex characters. An isolated review
	 * deployment can reserve a short suffix for a narrowly routed hostname;
	 * the result still matches the SDK's 1-16 character token format.
	 */
	private ensurePreviewToken(): string {
		this.ensureSecretsTable();
		const suffix = (this.env as Env & { PREVIEW_ROUTE_SUFFIX?: string }).PREVIEW_ROUTE_SUFFIX;
		const rows = this.sql<{ v: string }>`SELECT v FROM builder_secrets WHERE k = 'previewToken'`;
		const existing = rows[0]?.v;
		if (existing) {
			if (suffix && !existing.endsWith(suffix)) {
				throw new Error("The existing preview token does not match PREVIEW_ROUTE_SUFFIX.");
			}
			return existing;
		}
		const legacy = previewTokenFromUrl(this.state.previewUrl, this.name);
		if (legacy) {
			if (suffix && !legacy.endsWith(suffix)) {
				throw new Error("The existing preview URL does not match PREVIEW_ROUTE_SUFFIX.");
			}
			this.sql`INSERT OR REPLACE INTO builder_secrets (k, v) VALUES ('previewToken', ${legacy})`;
			return legacy;
		}
		const bytes = new Uint8Array(8);
		crypto.getRandomValues(bytes);
		const token = previewTokenForRoute(bytes, suffix);
		this.sql`INSERT OR REPLACE INTO builder_secrets (k, v) VALUES ('previewToken', ${token})`;
		return token;
	}

	/** Reactivate the stable preview URL for the Sandbox's current runtime. */
	private async exposePreview(hostname: string): Promise<{ url: string }> {
		const sandbox = this.sandboxOps();
		if (this.usesQuickTunnelPreview()) return sandbox.openTunnel(4321);
		return sandbox.exposePort(4321, { hostname, token: this.ensurePreviewToken() });
	}

	private persistArtifactsRemote(remote: string) {
		this.ensureSecretsTable();
		this.sql`INSERT OR REPLACE INTO builder_secrets (k, v) VALUES ('artifactsRemote', ${remote})`;
	}

	private getStoredArtifactsRemote(): string | undefined {
		this.ensureSecretsTable();
		const rows = this.sql<{ v: string }>`SELECT v FROM builder_secrets WHERE k = 'artifactsRemote'`;
		return rows[0]?.v;
	}

	/**
	 * The repo handle from `get()` carries no metadata properties; its remote comes
	 * from `info()`, a round trip. We persist it so later backups don't ask again.
	 */
	private async resolveArtifactsRemote(repo: Pick<ArtifactsRepo, "info">): Promise<string> {
		const stored = this.getStoredArtifactsRemote();
		if (stored) return stored;
		const { remote } = await repo.info();
		this.persistArtifactsRemote(remote);
		return remote;
	}

	private async ensureArtifactsRepo(): Promise<{
		remote: string;
		token: string;
		ttlSeconds?: number;
	}> {
		try {
			const repo = await this.env.ARTIFACTS.get(this.name);
			try {
				const tok = await repo.createToken("write", ARTIFACTS_WRITE_TOKEN_TTL_SECONDS);
				return {
					remote: await this.resolveArtifactsRemote(repo),
					token: tok.plaintext,
					ttlSeconds: ARTIFACTS_WRITE_TOKEN_TTL_SECONDS,
				};
			} finally {
				releaseArtifactsRepo(repo);
			}
		} catch (err) {
			if (!isArtifactsNotFound(err)) throw err;
			// First save for this session: create the repo. `create` returns a
			// plain result (remote is a real string) plus an initial write token.
			const created = await this.env.ARTIFACTS.create(this.name, {
				description: "EmDash Build session snapshot",
				setDefaultBranch: "main",
			});
			this.persistArtifactsRemote(created.remote);
			return { remote: created.remote, token: created.token };
		}
	}

	/**
	 * Get this session's Artifacts repo for reading (restore). Returns null when
	 * the repo doesn't exist yet (no snapshot), so the caller re-provisions.
	 */
	private async getArtifactsRepoForRead(): Promise<{ remote: string; token: string } | null> {
		try {
			const repo = await this.env.ARTIFACTS.get(this.name);
			try {
				const tok = await repo.createToken("read", 900);
				return { remote: await this.resolveArtifactsRemote(repo), token: tok.plaintext };
			} finally {
				releaseArtifactsRepo(repo);
			}
		} catch (err) {
			if (isArtifactsNotFound(err)) return null;
			throw err;
		}
	}

	/**
	 * Mint a short-lived read token and return a ready-to-run `git clone`
	 * command for this session's source (the Artifacts repo). Called by the
	 * client on demand -- the token is returned only to the caller, never
	 * broadcast or persisted, and the read token expires within the hour.
	 * The clone contains the full site plus its local D1/R2 state, so
	 * `pnpm install && pnpm dev` boots it with content in place.
	 *
	 * Registered as a client-callable via `callable()` at the bottom of this
	 * file rather than the `@callable` decorator: the build does not transpile
	 * decorator syntax and workerd rejects it at parse time.
	 */
	async getCloneInfo(): Promise<CloneInfo> {
		if (!this.state.siteReady) {
			return { ok: false, reason: "Your site is still being set up. Try again once it's ready." };
		}
		let repo: Awaited<ReturnType<(typeof this.env.ARTIFACTS)["get"]>>;
		try {
			repo = await this.env.ARTIFACTS.get(this.name);
		} catch (err) {
			// The first checkpoint creates the repo; get() refuses until that finishes.
			if (isArtifactsCreateInProgress(err)) {
				return {
					ok: false,
					reason: "Your first snapshot is still being saved. Try again in a moment.",
				};
			}
			if (isArtifactsNotFound(err)) {
				return { ok: false, reason: "No snapshot saved yet. Make a change first, then clone." };
			}
			throw err;
		}
		try {
			// The remote first, so a failing info() wastes no token.
			const remote = await this.resolveArtifactsRemote(repo);
			const tok = await repo.createToken("read", CLONE_TOKEN_TTL_SECONDS);
			const clone = artifactsCloneCommand(remote, tok.plaintext, "my-site");
			const command = `${clone}\ncd my-site\npnpm install\npnpm dev`;
			return { ok: true, repoUrl: remote, command, expiresAt: tok.expiresAt };
		} finally {
			releaseArtifactsRepo(repo);
		}
	}

	/**
	 * Reveal the "Clone locally" panel in the UI. Triggered by the `offer_clone`
	 * tool when the user signals developer intent. Carries no secret -- the
	 * client mints the token itself via `getCloneInfo` when the panel opens.
	 */
	private offerClone(): { success: boolean } {
		this.broadcast(JSON.stringify({ type: "offer-clone" }));
		return { success: true };
	}

	/** The project's Sandbox. A stub is cheap, and a fresh one outlives the object restarting. */
	private sandboxOps(): SandboxOps {
		return this.env.Sandbox.getByName(this.name) as unknown as SandboxOps;
	}

	/**
	 * The Sandbox as the model's tools reach it. A call that found the
	 * container stopped ran nothing, so the site is restored from its last
	 * checkpoint and the call fails with a message saying so: changes since
	 * that checkpoint, earlier writes of the same tool or of tools whose upload
	 * had not finished, may be gone, and a read would not show it. Recovery
	 * itself uses `sandboxOps`.
	 */
	private toolSandboxOps(signal?: AbortSignal): SandboxOps {
		const sandbox = this.sandboxOps();
		// Methods are called as properties of the stub: an RPC stub answers every
		// property, apply and call included, with a remote method.
		const call = (target: SandboxOps, property: PropertyKey, args: unknown[]) =>
			(target as unknown as Record<PropertyKey, (...a: unknown[]) => Promise<unknown>>)[property]!(
				...args,
			);
		return new Proxy(sandbox, {
			get: (target, property) => {
				// Not a promise: awaiting the proxy must not call a remote then().
				if (property === "then") return undefined;
				const method = Reflect.get(target, property) as unknown;
				if (typeof method !== "function") return method;
				return async (...args: unknown[]) => {
					// Another call's restore may still be cloning onto the new container's empty disk.
					const restore = this.recoveryPromise;
					if (restore) {
						// A restore can wait minutes for a slot: a stopped turn's call goes on without it.
						const recovered = await abortableWait(
							restore.catch((): SiteRecoveryResult => ({ ready: false })),
							signal,
						);
						// A failed one can leave a running container with no site, or part of one;
						// one that left the site as it was leaves this call to run on it.
						if (!recovered.ready && !recovered.untouched) {
							throw new Error(
								recovered.error ? `${NOT_RESTORED} ${recovered.error}` : NOT_RESTORED,
							);
						}
						// This call's tool may have written before it, as for the call that found the stop.
						if (recovered.restored) this.restoreUnreported = true;
					}
					// Every call is told, the preview's Resume's restore included, until a tool
					// result has carried it to the model: a call that gave up waiting, or a tool
					// that caught it, would otherwise use it up unheard.
					if (this.restoreUnreported) throw new Error(RESTORED);
					try {
						// A container that runs but holds a half set up site is as good as a stopped one.
						if (this.setupIsRepeating()) throw new Error(NOT_RUNNING);
						return await call(target, property, args);
					} catch (error) {
						if (!isSandboxNotRunning(error)) throw error;
						this.sendConsole("The site's container had stopped; restoring it...");
						const recovered = await abortableWait(
							this.recoverSite(this.recoveryHostname(), true),
							signal,
						).catch((recoveryError: unknown) => {
							// A recovery that failed outright failed all the same: nothing ran.
							if (signal?.aborted) throw recoveryError;
							this.sendConsole(
								`Warning: the site could not be restored: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
							);
							throw error;
						});
						if (!recovered.ready && !recovered.untouched) throw error;
						// The site was still there: the refused call ran nothing, and nothing is lost.
						if (!recovered.restored) return await call(target, property, args);
						this.restoreUnreported = true;
						throw new Error(RESTORED);
					}
				};
			},
		});
	}

	/** A finished tool call whose error or result carries the restore message has told the model. */
	private noteToolCallReported(event: {
		success: boolean;
		output?: unknown;
		error?: unknown;
	}): void {
		if (!this.restoreUnreported) return;
		const text = event.success
			? JSON.stringify(event.output ?? null)
			: event.error instanceof Error
				? event.error.message
				: String(event.error);
		// Its first sentence: a tool may cut the rest of a long error.
		if (text?.includes(RESTORED.slice(0, RESTORED.indexOf(".") + 1))) {
			this.restoreUnreported = false;
		}
	}

	/** Where recovery exposes the preview: the local app host in development. */
	private recoveryHostname(): string {
		const appHost = this.state.appHost;
		return appHost && isLocalHostname(appHost) ? appHost : this.env.PREVIEW_HOSTNAME;
	}

	/** A read that is safe to repeat, retried once when the Sandbox object restarts under it. */
	private async runSandboxRead<T>(
		operation: (sandbox: SandboxOps) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		try {
			return await operation(this.toolSandboxOps(signal));
		} catch (error) {
			if (!isRetryableObjectError(error)) throw error;
			await new Promise((resolve) => setTimeout(resolve, 750));
			signal?.throwIfAborted();
			return operation(this.toolSandboxOps(signal));
		}
	}

	/** A probe that is safe to repeat, retried while the Sandbox object restarts under it. */
	private async execRecoveryCommand(command: string, timeout: number) {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.sandboxOps().exec(command, { timeout });
			} catch (error) {
				if (!isRetryableObjectError(error) || attempt === 3) throw error;
				this.sendConsole(`The Sandbox restarted; retrying (${attempt}/3)...`);
				await new Promise((resolve) => setTimeout(resolve, attempt * 750));
			}
		}
	}

	/**
	 * Set the status label shown under the chat. Lives in synced state so it
	 * survives client refresh/reconnect, not just a live broadcast.
	 */
	private sendStatus(status: string) {
		this.touchBuildActivity();
		if (this.state.status === status) return;
		this.setState({ ...this.state, status });
	}

	/**
	 * A step's own progress on the status line. Clearing removes only this
	 * step's latest line, so a parallel step's progress is not blanked, and
	 * ends the line: a straggler (a worker still settling after Stop) cannot
	 * bring it back.
	 */
	private statusLine() {
		let shown: string | undefined;
		let ended = false;
		return {
			set: (status: string) => {
				if (ended) return;
				shown = status;
				this.sendStatus(status);
			},
			clear: () => {
				ended = true;
				if (shown !== undefined && this.state.status === shown) this.sendStatus("");
				shown = undefined;
			},
		};
	}

	private refreshPreviewCache(path = "/", ensureOnly = false): Promise<boolean> {
		return this.preview.refreshSnapshot(path, ensureOnly);
	}

	private refreshAndReloadPreview(initialBuild = false): Promise<void> {
		return this.preview.refreshAfterMutation(initialBuild);
	}

	private refreshPreviewSnapshots(): Promise<boolean> {
		return this.preview.refreshSnapshots();
	}

	/** Record the route a builder client is viewing so mutations refresh it too. */
	async setPreviewPath(path: unknown): Promise<void> {
		this.preview.setPath(path, getCurrentAgent().connection?.id ?? "server");
	}

	/** Re-render one route on demand, for the preview toolbar's Reload button. */
	async refreshPreviewRoute(path: unknown): Promise<{ refreshed: boolean }> {
		if (!this.state.previewUrl || this.state.previewRestarting) return { refreshed: false };
		return this.preview.refreshRoute(path, getCurrentAgent().connection?.id ?? "server");
	}

	/** Whether a route's snapshot is current, for a preview still showing a stale copy. */
	async getPreviewRouteSnapshot(path: unknown) {
		return this.preview.snapshotState(path);
	}

	private publishMilestone(
		milestone: BuilderMilestone,
		update: BuilderMilestoneUpdate<BuilderState>,
	): BuilderState {
		this.setState(update.state);
		console.log(
			JSON.stringify({
				event: "builder.milestone",
				sessionId: this.name,
				milestone,
				elapsedMs: update.elapsedMs,
			}),
		);
		return update.state;
	}

	/** Record a readiness boundary once and expose both the flag and elapsed timing. */
	private markMilestone(milestone: BuilderMilestone): BuilderState {
		const at = Date.now();
		const update = recordBuilderMilestone(this.state, milestone, at);
		return update ? this.publishMilestone(milestone, update) : this.state;
	}

	/**
	 * The scaffold's AGENTS.md, passed verbatim into the build system prompt.
	 * The first successful read is pinned in SQLite: the site copy lives in
	 * the model-writable sandbox, so re-reading it would let the agent rewrite
	 * its own instructions. Projects created before pinning fall back to one
	 * sandbox read. Returns undefined if the guidance can't be read.
	 */
	private async loadTemplateGuidance(): Promise<string | undefined> {
		if (this.templateGuidance) return this.templateGuidance;
		this.ensureSecretsTable();
		const pinned = this.sql<{ v: string }>`
			SELECT v FROM builder_secrets WHERE k = 'templateGuidance'
		`[0]?.v;
		if (pinned) return (this.templateGuidance = pinned);
		const sandbox = this.sandboxOps();
		try {
			const result = await sandbox.exec(`cat ${SITE_PATH}/AGENTS.md`, { timeout: 5000 });
			if (result.success && result.stdout.trim()) return this.pinTemplateGuidance(result.stdout);
		} catch {
			// fall through
		}
		return undefined;
	}

	private pinTemplateGuidance(guidance: string): string {
		this.ensureSecretsTable();
		this.sql`INSERT OR IGNORE INTO builder_secrets (k, v) VALUES ('templateGuidance', ${guidance})`;
		this.templateGuidance =
			this.sql<{ v: string }>`SELECT v FROM builder_secrets WHERE k = 'templateGuidance'`[0]?.v ??
			guidance;
		return this.templateGuidance;
	}

	private startInitialScaffoldPrefetch(
		sandbox = this.sandboxOps(),
	): Promise<InitialScaffoldContext> {
		return this.initialScaffoldPrefetch.start(
			async (signal) => {
				try {
					const result = await readFilesFromSandbox(sandbox, INITIAL_SCAFFOLD_PATHS, { signal });
					return createInitialScaffoldContext(result);
				} catch {
					return emptyInitialScaffoldContext();
				}
			},
			(context) => {
				if (context.templateGuidance) this.pinTemplateGuidance(context.templateGuidance);
			},
		);
	}

	/** Read what the model's instructions need, then let a waiting first build start its model. */
	private announceScaffold(sandbox: SandboxOps): void {
		const announce = this.onScaffoldReady;
		const context = this.startInitialScaffoldPrefetch(sandbox);
		this.ctx.waitUntil(
			Promise.all([context, this.pinPreparedCmsTools(sandbox)]).then(([{ templateGuidance }]) =>
				announce?.(Boolean(templateGuidance) && this.cmsTools().length > 0),
			),
		);
	}

	/** Without the image's definitions the model waits for the CMS connection. */
	private async pinPreparedCmsTools(sandbox: SandboxOps): Promise<void> {
		if (this.readSecret("mcpTools")) return;
		try {
			const file = await sandbox.readFile(PREPARED_CMS_TOOLS_PATH, { encoding: "utf-8" });
			if (!file.success) return;
			const tools = JSON.parse(file.content) as unknown;
			if (!Array.isArray(tools) || !tools.every((tool) => typeof tool?.name === "string")) return;
			if (!this.readSecret("mcpTools")) this.writeSecret("mcpTools", file.content);
		} catch {
			// An older image has none.
		}
	}

	/** Rebuild the bounded blank snapshot after eviction if the first build has not started. */
	private async loadInitialScaffoldContext(): Promise<InitialScaffoldContext> {
		const context = await (this.initialScaffoldPrefetch.current() ??
			this.startInitialScaffoldPrefetch());
		return context.templateGuidance
			? { ...context, templateGuidance: this.pinTemplateGuidance(context.templateGuidance) }
			: context;
	}

	/**
	 * Wait for the dev listener after HMR/restart without forcing a slow SSR render.
	 * A CMS call waits through the tools' view of the Sandbox, which restores a
	 * stopped container: a restore, or a recovery that failed, ends the wait, since
	 * asking again would start another recovery. Other errors pass, as they do here.
	 */
	private async waitForDevServer(signal?: AbortSignal, tools?: SandboxOps): Promise<void> {
		const sandbox = tools ?? this.sandboxOps();
		for (let i = 0; i < 20; i++) {
			signal?.throwIfAborted();
			try {
				const check = await sandbox.exec("timeout 1 bash -c 'echo > /dev/tcp/127.0.0.1/4321'", {
					timeout: 3000,
					signal,
				});
				if (check.success) return;
			} catch (error) {
				if (tools && isSandboxInterruption(error)) throw error;
				// Server is mid-restart; keep polling.
			}
			await new Promise((r) => setTimeout(r, 500));
		}
	}

	/**
	 * Run the setup dev-bypass: migrations, seed, dev admin, and a full-scope
	 * API token in one call. Returns the token, or undefined if it could not
	 * be obtained.
	 *
	 * It goes before the first page: both load EmDash's modules, and the model
	 * needs the CMS, not the blank page. The image ships Vite's dependency
	 * cache, so it normally succeeds at once. With a cold cache Vite bundles
	 * dependencies during the first requests, and can answer them 500 with
	 * "chunk does not exist" until it settles, so each attempt after the first
	 * waits for the server and logs its outcome. The response shape is
	 * { data: { token } }.
	 */
	private async runDevBypass(signal?: AbortSignal): Promise<string | undefined> {
		signal?.throwIfAborted();
		const sandbox = this.sandboxOps();
		const bypassUrl = "http://localhost:4321/_emdash/api/setup/dev-bypass?token=1&content=0";

		for (let attempt = 1; attempt <= 24; attempt++) {
			signal?.throwIfAborted();
			if (attempt > 1) await this.waitForDevServer(signal);
			// curl -sS returns exit 0 even for HTTP 500, so capture the status
			// code on its own trailing line to tell "still settling" (5xx) from
			// a real success.
			const res = await sandbox
				.exec(`curl -sS -w '\\n%{http_code}' --max-time 60 '${bypassUrl}'`, {
					timeout: 65000,
					signal,
				})
				.catch((error: unknown) => {
					// A stopped container will not answer a later attempt either.
					if (isSandboxNotRunning(error)) throw error;
					return null;
				});
			signal?.throwIfAborted();
			if (res?.success) {
				const out = res.stdout;
				const nl = out.lastIndexOf("\n");
				const status = (nl >= 0 ? out.slice(nl + 1) : "").trim();
				const body = nl >= 0 ? out.slice(0, nl) : out;
				if (status === "200") {
					try {
						const parsed = JSON.parse(body) as { data?: { token?: string } };
						if (parsed.data?.token) {
							this.sendConsole(`Setup complete (attempt ${attempt}).`);
							return parsed.data.token;
						}
						this.sendConsole(`Setup attempt ${attempt}: 200 but no token in response.`);
					} catch {
						this.sendConsole(`Setup attempt ${attempt}: 200 but body was not JSON.`);
					}
				} else {
					this.sendConsole(`Setup attempt ${attempt}: HTTP ${status || "?"}, retrying...`);
				}
			} else {
				this.sendConsole(`Setup attempt ${attempt}: request failed, retrying...`);
			}
			await new Promise((r) => setTimeout(r, 3000));
			signal?.throwIfAborted();
		}
		return undefined;
	}

	/**
	 * Send a console log line to all connected clients, and keep it in a bounded
	 * in-memory buffer so a client that reloads (or connects late) can rehydrate
	 * the recent output via `getRecentConsole` instead of showing an empty panel.
	 */
	private sendConsole(text: string) {
		// Long commands and deploys print as they run, even between steps.
		this.touchBuildActivity();
		this.consoleBuffer.push(text);
		if (this.consoleBuffer.length > CONSOLE_BUFFER_MAX) {
			this.consoleBuffer.splice(0, this.consoleBuffer.length - CONSOLE_BUFFER_MAX);
		}
		this.broadcast(JSON.stringify({ type: "console", text }));
	}

	/** Recent console output, so a reloaded client can catch up. Client-callable. */
	async getRecentConsole(): Promise<string[]> {
		return this.consoleBuffer;
	}

	/** Durable transcript and activity needed to classify a dropped client action. */
	async getClientRecoveryState(): Promise<ClientRecoveryState> {
		this.ensureOwnerActivityTable();
		return {
			messages: this.displayMessages(),
			error: this.inbox.lastError(),
			pendingMessageIds: this.inbox.pendingIds(),
			historyBefore: this.historyBefore,
			turnActive:
				this.sql<{ id: string }>`SELECT id FROM owner_activity WHERE kind = 'chat' LIMIT 1`.length >
				0,
			initialGeneration: this.state.initialGeneration,
		};
	}

	/**
	 * Drain a ReadableStream<Uint8Array> of SSE events, broadcasting
	 * stdout/stderr data lines to the console panel.
	 */
	private async pumpLogs(
		stream: ReadableStream<Uint8Array>,
		recordRenderErrors = false,
	): Promise<void> {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					const trimmed = line.trim();
					if (!trimmed || !trimmed.startsWith("data: ")) continue;
					try {
						const event = JSON.parse(trimmed.slice(6)) as {
							type?: string;
							data?: string;
							exitCode?: number;
							error?: string;
						};
						if (
							(event.type === "stdout" || event.type === "stderr") &&
							typeof event.data === "string"
						) {
							const text = event.data.replace(/\n$/, "");
							if (text) {
								if (recordRenderErrors) {
									const summary = renderErrorSummary(text);
									if (summary) {
										this.devServerErrors.push({ at: Date.now(), text: summary });
										this.devServerErrors = this.devServerErrors.slice(-8);
									}
								}
								this.sendConsole(text);
							}
						} else if (event.type === "complete") {
							this.sendConsole(`Process exited with code ${event.exitCode ?? "unknown"}`);
						} else if (event.type === "error") {
							this.sendConsole(`ERROR: ${event.error ?? event.data ?? "unknown"}`);
						}
					} catch {
						if (trimmed) this.sendConsole(trimmed);
					}
				}
			}
			if (buffer.trim()) this.sendConsole(buffer.trim());
		} catch (err) {
			this.sendConsole(`[stream ended: ${err instanceof Error ? err.message : String(err)}]`);
		} finally {
			reader.releaseLock();
		}
	}

	/**
	 * Dependencies for a site cloned from its snapshot, which excludes
	 * `node_modules`. The image keeps the scaffold's installed in the site
	 * directory; keep them while the site still depends on the same ones, and
	 * otherwise let pnpm link them again from the image's store.
	 */
	private async restoreDependencies(): Promise<number> {
		this.sendStatus("Restoring dependencies...");
		const reused = await this.sandboxOps()
			.exec(preparedDependenciesCommand(PREPARED_SCAFFOLD_PATH, SITE_PATH), { timeout: 60_000 })
			.catch(() => undefined);
		if (reused?.success) {
			this.sendConsole("Using the dependencies installed in the image.");
			return 0;
		}
		if (reused?.exitCode !== 1) {
			// It may have stopped while removing them; pnpm must not build on what is left.
			await this.sandboxOps()
				.exec(`rm -rf ${shellQuote(`${SITE_PATH}/node_modules`)}`, { timeout: 60_000 })
				.catch(() => undefined);
		}
		return this.installDeps();
	}

	/** Run `pnpm install` in the site dir, streaming logs. Returns the exit code. */
	private async installDeps(signal?: AbortSignal): Promise<number> {
		signal?.throwIfAborted();
		const sandbox = this.sandboxOps();
		this.sendStatus("Installing dependencies...");
		this.sendConsole("$ pnpm install");
		const install = `install-${crypto.randomUUID().slice(0, 8)}`;
		await sandbox.startProcess(install, "pnpm install --prefer-offline --reporter=append-only", {
			cwd: SITE_PATH,
		});
		const stopInstall = () => void sandbox.stopProcess(install);
		signal?.addEventListener("abort", stopInstall, { once: true });
		if (signal?.aborted) stopInstall();
		let installLogsDone: Promise<void> | undefined;
		let exited = false;
		try {
			installLogsDone = this.pumpLogs(await sandbox.followProcessLogs(install));
			const installResult = await sandbox.waitForProcessExit(install, 300000);
			exited = true;
			signal?.throwIfAborted();
			return installResult.exitCode;
		} finally {
			signal?.removeEventListener("abort", stopInstall);
			// Its log follows the install, so an install still running must stop first.
			if (!exited) await sandbox.stopProcess(install).catch(() => undefined);
			await installLogsDone?.catch(() => {});
		}
	}

	/** Reapply runtime-critical config that model-authored edits must preserve. */
	private async protectAstroConfig(stripSandboxPlugin = false): Promise<void> {
		const sandbox = this.sandboxOps();
		const astroPath = `${SITE_PATH}/astro.config.mjs`;
		const cfg = await sandbox.readFile(astroPath, { encoding: "utf-8" });
		if (!cfg.success) return;
		const base = stripSandboxPlugin ? stripSandboxFromAstroConfig(cfg.content) : cfg.content;
		const patched = ensureBuilderViteConfig(base, SSR_OPTIMIZE_DEPS, SSR_OPTIMIZE_EXCLUDES);
		if (patched !== cfg.content) await sandbox.writeFile(astroPath, patched);
	}

	/** Start the dev server, stream its logs, and block until port 4321 is up. */
	private async startDevServer(
		/** Undefined for a quick tunnel, whose address is only known once the server is up. */
		previewUrl: string | undefined,
		configurationReady = false,
		signal?: AbortSignal,
	): Promise<void> {
		signal?.throwIfAborted();
		const sandbox = this.sandboxOps();
		const quickTunnel = this.usesQuickTunnelPreview();
		if (!configurationReady) await this.protectAstroConfig();
		await sandbox.writeFile(`${SITE_PATH}/src/worker.ts`, CANONICAL_WORKER_TS);
		// Pin the public origin to the internal HTTP dev server. The preview is
		// served through a TLS-terminating proxy, so the request arrives with
		// `X-Forwarded-Proto: https` while the dev server only speaks HTTP on
		// localhost:4321. Without this, getPublicOrigin() resolves to
		// `https://localhost:4321`, so the responsive-image pipeline builds
		// `/_image?href=https://localhost:4321/...` and the SSR fetch does TLS
		// against the plain-HTTP server (workerd: WRONG_VERSION_NUMBER), 404ing
		// every image. EMDASH_SITE_URL is read at runtime via process.env
		// (exposed from .dev.vars under nodejs_compat) and takes priority over
		// the request origin. The browser still loads `/_image` from the public
		// preview origin; only the internal href scheme is corrected.
		await sandbox.writeFile(
			`${SITE_PATH}/.dev.vars`,
			[
				"EMDASH_SITE_URL=http://localhost:4321",
				...(previewUrl ? [`EMDASH_PREVIEW_URL=${previewUrl}`] : []),
				"",
			].join("\n"),
		);
		signal?.throwIfAborted();
		this.sendStatus("Starting dev server...");
		const devCommand = devServerCommand(PREPARED_SCAFFOLD_PATH, {
			...(previewUrl ? { EMDASH_PREVIEW_URL: previewUrl } : {}),
			...(quickTunnel ? { __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: ".trycloudflare.com" } : {}),
		});
		this.sendConsole("$ astro dev");
		const devServer = `${DEV_SERVER_PROCESS_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
		await sandbox.startProcess(devServer, devCommand, { cwd: SITE_PATH });
		const stopOnAbort = () => void sandbox.stopProcess(devServer);
		signal?.addEventListener("abort", stopOnAbort, { once: true });
		if (signal?.aborted) stopOnAbort();
		this.devServerErrors = [];
		const logStream = await sandbox.followProcessLogs(devServer);
		const logsDone = this.pumpLogs(logStream, true);
		try {
			await this.waitForDevServerPort(45_000, signal);
			signal?.throwIfAborted();
		} catch (error) {
			await this.stopDevServer();
			throw error;
		} finally {
			signal?.removeEventListener("abort", stopOnAbort);
		}
		void logsDone;
		this.sendConsole("Dev server ready on port 4321.");
	}

	/**
	 * Sandbox Process.waitForPort occasionally misses a restarted listener until
	 * its full timeout. Probe the container TCP socket directly and keep the
	 * product's restart boundary below a minute.
	 */
	private async waitForDevServerPort(timeoutMs: number, signal?: AbortSignal): Promise<void> {
		return this.waitForSandboxPort(4321, timeoutMs, "Dev server", signal);
	}

	private async waitForSandboxPort(
		port: number,
		timeoutMs: number,
		label: string,
		signal?: AbortSignal,
	): Promise<void> {
		const sandbox = this.sandboxOps();
		const deadline = Date.now() + timeoutMs;
		do {
			signal?.throwIfAborted();
			const probe = await sandbox
				.exec(`timeout 1 bash -c 'echo > /dev/tcp/127.0.0.1/${port}'`, {
					timeout: 3000,
					signal,
				})
				.catch(() => null);
			signal?.throwIfAborted();
			if (probe?.success) return;
			await new Promise((resolve) => setTimeout(resolve, 250));
		} while (Date.now() < deadline);
		throw new Error(`${label} did not listen on port ${port} within ${timeoutMs / 1000}s.`);
	}

	/**
	 * Screenshot the current preview by driving a headless Chrome INSIDE the
	 * sandbox (agent-browser, baked into the image) against localhost:4321.
	 * Returns a PNG as base64 for the multimodal model. A bounded copy may be stored
	 * separately for the client; image bytes never enter the chat transcript.
	 *
	 * This runs entirely on the container's loopback -- no Cloudflare Browser
	 * Run, no proxy chain -- so it works in local dev. Each shot uses a unique,
	 * self-closing browser session: a stale daemon/session from one long model
	 * turn must not block the next visual check. Restrict navigation to container
	 * loopback so external fonts or services cannot stall `Page.navigate`; set
	 * the viewport after launch so that network containment remains available.
	 */
	private async capturePreview(signal?: AbortSignal, view?: PreviewView): Promise<PreviewShot> {
		if (!this.state.siteReady) return { ok: false, error: "The preview isn't ready yet." };
		const outPath = "/tmp/emdash-preview.png";
		try {
			const shot = await this.runSandboxRead((sandbox) => {
				const browserSession = `preview-${crypto.randomUUID().slice(0, 8)}`;
				return sandbox.exec(previewScreenshotCommand(browserSession, outPath, view), {
					timeout: 90000,
					signal,
				});
			}, signal);
			if (!shot.success) {
				return {
					ok: false,
					error: `Screenshot failed: ${(shot.stderr || shot.stdout || "agent-browser failed").slice(0, 300)}`,
				};
			}
			const file = await this.runSandboxRead(
				(sandbox) => sandbox.readFile(outPath, { encoding: "base64" }),
				signal,
			);
			if (!file.success) return { ok: false, error: "Screenshot captured but could not be read." };
			return { ok: true, base64: file.content, mediaType: "image/png" };
		} catch (err) {
			return {
				ok: false,
				error: `Screenshot failed: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	/**
	 * Stop every dev server the builder started and wait for port 4321 to close.
	 * Safe to call when stopped. Servers are found by their process ids' prefix:
	 * after a deploy or an eviction, the new instance has lost the id of the
	 * server an earlier one started.
	 */
	private async stopDevServer(): Promise<void> {
		const sandbox = this.sandboxOps();
		await sandbox.stopProcesses(DEV_SERVER_PROCESS_PREFIX);
		const stopped = await sandbox.exec(
			"for attempt in $(seq 1 20); do " +
				"if ! timeout 1 bash -c 'echo > /dev/tcp/127.0.0.1/4321' 2>/dev/null; then exit 0; fi; " +
				"sleep 0.1; done; exit 1",
			// Not the site's directory: setup stops a server before the site exists.
			{ timeout: 5000 },
		);
		if (!stopped.success) throw new Error("The previous dev server did not stop cleanly.");
	}

	/**
	 * Cleanly restart the dev server: stop the builder's `pnpm dev` processes and
	 * start a fresh one. The agent owns the dev-server lifecycle, so this is the
	 * sanctioned way to pick up a newly-installed dependency or recover a stuck
	 * server -- the model must never start/kill it via `exec` (port conflicts).
	 */
	private async restartDevServer(
		metrics?: TurnMetrics,
		signal?: AbortSignal,
	): Promise<{ success: boolean; error?: string }> {
		this.sendStatus("Restarting dev server...");
		this.sendConsole("$ restart dev server");
		this.setState({ ...this.state, previewRestarting: true });
		try {
			await this.stopDevServer();
			await this.startDevServer(this.state.previewUrl);
			await timeSync(metrics, "previewRefresh", () => this.refreshPreviewSnapshots());
			this.setState({ ...this.state, previewRestarting: false, provisionError: undefined });
			this.broadcast(JSON.stringify({ type: "reload" }));
			return { success: true };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.sendConsole(`Warning: dev server restart lost its transport: ${message}`);
			try {
				const recovered = await abortableWait(
					this.recoverSite(this.recoveryHostname(), true),
					signal,
				);
				if (recovered.ready) {
					this.setState({
						...this.state,
						previewRestarting: false,
						provisionError: undefined,
					});
					this.broadcast(JSON.stringify({ type: "reload" }));
					this.sendConsole("Preview reconnected after container restart.");
					return { success: true };
				}
			} catch (recoveryError) {
				const recoveryMessage =
					recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
				this.sendConsole(`Warning: preview recovery failed: ${recoveryMessage}`);
				this.setState({ ...this.state, previewRestarting: false });
				return { success: false, error: `${message}; recovery: ${recoveryMessage}` };
			}
			this.setState({ ...this.state, previewRestarting: false });
			return { success: false, error: message };
		} finally {
			this.sendStatus("");
		}
	}

	/** Point the agent's MCP client at the EmDash server behind the preview URL. */
	private async connectMcp(
		exposedUrl: string,
		apiToken: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		signal?.throwIfAborted();
		this.sendStatus("Connecting to CMS...");
		const mcpUrl = `${exposedUrl}_emdash/api/mcp`;
		// An attempt can wait out the client's own timeouts, so retrying stops after half
		// a minute as well as after ten attempts.
		const retryUntil = Date.now() + 30_000;

		try {
			await this.retry(
				async () => {
					// Each attempt starts clean: addMcpServer would otherwise return the server a
					// failed attempt left registered, with no tools, or refuse one that never connected.
					for (const id of Object.keys(this.getMcpServers().servers)) {
						signal?.throwIfAborted();
						try {
							await this.removeMcpServer(id);
						} catch {
							// ignore
						}
					}
					signal?.throwIfAborted();
					return this.addMcpServer("emdash", mcpUrl, {
						retry: { maxAttempts: 1 },
						transport: {
							headers: { Authorization: `Bearer ${apiToken}` },
							type: "streamable-http",
						},
					});
				},
				{
					maxAttempts: 10,
					baseDelayMs: 3000,
					maxDelayMs: 3000,
					shouldRetry: () => !signal?.aborted && Date.now() < retryUntil,
				},
			);
			signal?.throwIfAborted();
			this.sendConsole("Connected to EmDash MCP server.");
			return true;
		} catch (err) {
			if (signal?.aborted) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			this.sendConsole(`Warning: MCP connection failed: ${msg}`);
			return false;
		}
	}

	/**
	 * Bring an already-provisioned session back up after the sandbox slept
	 * (ephemeral disk is wiped on sleep) or the DO was evicted.
	 *
	 * - dev server still answering → container is warm, nothing to rebuild.
	 * - site dir present but server down → restart the dev server.
	 * - site dir gone → `git clone` the session's Artifacts repo, reinstall,
	 *   restart.
	 *
	 * Returns `ready: false` when restoration is unavailable. Established sites
	 * must surface that failure; they are never replaced with a clean template.
	 */
	private recoverSite(hostname: string, reconnectMcp = false): Promise<SiteRecoveryResult> {
		if (reconnectMcp) this.recoveryReconnectMcp = true;
		if (this.recoveryPromise) return this.recoveryPromise;
		this.restoringSite = true;
		const pending = this.doRecoverSite(hostname)
			.then(async (recovered) => {
				if (recovered.ready) await this.tellOwnerOfReset();
				return recovered;
			})
			.finally(() => {
				if (this.recoveryPromise === pending) {
					this.recoveryPromise = null;
					this.recoveryReconnectMcp = false;
					this.restoringSite = false;
				}
			});
		this.recoveryPromise = pending;
		return pending;
	}

	private async doRecoverSite(hostname: string): Promise<SiteRecoveryResult> {
		// A turn whose tools reached the site may be stopped while this waits.
		const reached = this.siteGate?.reached;
		const slotWait = new AbortController();
		this.recoverySlotWait = slotWait;
		const started = await this.waitForSandbox(slotWait.signal)
			.catch((error: unknown) => {
				if (!slotWait.signal.aborted) throw error;
				return { ok: false as const, error: SITE_BEING_DELETED };
			})
			.finally(() => {
				if (this.recoverySlotWait === slotWait) this.recoverySlotWait = undefined;
			});
		if (!started.ok) return { ready: false, error: started.error };
		// Deletion can end the wait just as a slot is granted: it destroys that container.
		if (slotWait.signal.aborted) return { ready: false, error: SITE_BEING_DELETED };
		// An earlier try ended part way, so neither its files nor its server count.
		if (this.setupIsRepeating()) return this.repeatSetup(hostname, await this.ownerEdits());
		let sandbox = this.sandboxOps();

		// Probe the listening socket, not `/`. A warm Astro process can spend
		// several seconds bundling a newly reached route; treating that HTTP
		// timeout as a dead server starts a second `pnpm dev` on the same port.
		// The sandbox command may itself throw during container churn, so a failed
		// probe simply falls through to the normal restore/restart path.
		const probe = await this.execRecoveryCommand(
			"timeout 2 bash -c 'echo > /dev/tcp/127.0.0.1/4321'",
			5000,
		).catch(() => null);
		if (probe?.success) {
			// The site is in place; restarting its dev server changes no files, so saves go on.
			this.restoringSite = false;
			const workerEntry = await sandbox.readFile(`${SITE_PATH}/src/worker.ts`, {
				encoding: "utf-8",
			});
			const workerEntryChanged =
				!workerEntry.success || workerEntry.content !== CANONICAL_WORKER_TS;
			const previousUrl = this.state.previewUrl;
			const exposed = await this.exposePreview(hostname);
			const tunnelChanged =
				this.usesQuickTunnelPreview() && previousUrl !== undefined && previousUrl !== exposed.url;
			const restarted = workerEntryChanged || tunnelChanged;
			if (restarted) {
				this.sendConsole(
					workerEntryChanged
						? "Applying the current protected preview runtime..."
						: "Quick tunnel changed; restarting preview on the new URL...",
				);
				await this.stopDevServer();
				await this.startDevServer(exposed.url);
			}
			await this.refreshPreviewCache("/", true);
			const reconnectRequested = this.recoveryReconnectMcp;
			if (reconnectRequested) {
				const token = this.getApiToken();
				if (token && !(await this.connectMcp(exposed.url, token))) {
					return { ready: false, error: "The CMS connection did not recover.", untouched: true };
				}
			}
			this.setState({
				...this.state,
				previewUrl: exposed.url,
				previewReady: true,
				previewRestarting: false,
				provisionError: undefined,
			});
			this.markMilestone("previewReady");
			this.broadcast(JSON.stringify({ type: "reload" }));
			if (restarted && !reconnectRequested) {
				// After a builder restart the saved connection reconnects in the background,
				// which can fail while the server is down, and a new tunnel moves the server.
				// As after a restore, the preview is back first and a failed reconnect leaves it so.
				const token = this.getApiToken();
				if (token) await this.connectMcp(exposed.url, token);
			}
			return { ready: true, previewUrl: exposed.url };
		}

		const hasSite = await this.execRecoveryCommand(`test -f ${SITE_PATH}/package.json`, 5000);
		sandbox = this.sandboxOps();
		const apiToken = this.getApiToken();
		// Only `test` saying no means the site is gone. A probe that timed out (124)
		// says nothing, and restoring would clone the checkpoint over newer work.
		if (!hasSite.success && hasSite.exitCode !== 1) {
			return { ready: false, error: "The site's container did not answer. Try again shortly." };
		}

		if (!hasSite.success) {
			// Site dir is gone (sandbox slept). Restore from the Artifacts repo.
			await this.checkpoints.drain();
			const unsaved = this.readSecret(UNSAVED_SETUP);
			const edits = unsaved ? await this.ownerEdits() : undefined;
			// Nothing was added to the lost site, so any save of it is as blank as a new one.
			if (unsaved === "untouched" && edits === this.setupEdits())
				return this.repeatSetup(hostname, edits);
			const repo = await this.getArtifactsRepoForRead();
			if (unsaved) {
				// An upload whose reply was lost can have landed: it holds what was added.
				const saved = repo ? await this.repositoryHasSite(repo) : false;
				if (saved === undefined) return SITE_NOT_CHECKED;
				if (!saved) return this.repeatSetup(hostname, edits);
			}
			if (!repo) {
				return {
					ready: false,
					error: "No saved snapshot is available for this established site.",
				};
			}
			this.sendStatus("Restoring session...");
			this.sendConsole("$ git clone session snapshot");
			const clone = await sandbox.exec(snapshotCloneCommand(repo.remote, SITE_PATH), {
				timeout: 120000,
				env: artifactsGitEnv(repo.token),
			});
			if (!clone.success) {
				this.sendConsole(
					`Warning: restore failed: ${redactArtifactsToken(clone.stderr || clone.stdout || "git clone failed")}`,
				);
				return { ready: false, error: "The saved site snapshot could not be restored." };
			}
			// The site is its checkpoint now, whatever happens next. What the turn's tools
			// changed since may be gone, as may an earlier turn's when its save failed.
			if (
				reached ||
				this.siteGate?.reached ||
				this.state.persistenceError ||
				this.checkpoints.hasUnconfirmedCheckpoint()
			) {
				this.restoreUnreported = true;
			}
			this.noteSiteReplaced();
			this.deleteSecret(UNSAVED_SETUP);
			const installCode = await this.restoreDependencies();
			if (installCode !== 0) {
				this.sendConsole(`pnpm install failed during restore (exit ${installCode})`);
				return { ready: false, error: "Dependencies could not be restored for the saved site." };
			}
		}

		const exposed = await this.exposePreview(hostname);
		await this.startDevServer(exposed.url);
		await this.refreshPreviewSnapshots();
		this.sendConsole(`Preview URL: ${exposed.url}`);
		this.setState({
			...this.state,
			previewUrl: exposed.url,
			previewReady: true,
			previewRestarting: false,
			provisionError: undefined,
		});
		this.markMilestone("previewReady");
		this.broadcast(JSON.stringify({ type: "reload" }));
		if (apiToken) {
			this.markMilestone("cmsReady");
			if (await this.connectMcp(exposed.url, apiToken)) this.markMilestone("agentToolsReady");
		}
		return { ready: true, previewUrl: exposed.url, ...(hasSite.success ? {} : { restored: true }) };
	}

	/** The site on disk is another copy: what was saved or checked of the last one no longer holds. */
	private noteSiteReplaced(): void {
		this.checkpoints.siteRestored();
		this.writeSecret("checkout", crypto.randomUUID());
		if (this.siteGate?.reached) this.activeBuild?.noteSiteReplaced();
	}

	/** Setup is running again, or stopped part way: the files in the container are no site yet. */
	private setupIsRepeating(): boolean {
		return this.readSecret(UNSAVED_SETUP) === "repeating";
	}

	/**
	 * How many changes the owner has made in Admin; undefined when the Sandbox did
	 * not answer. A quick tunnel (Worker Previews) bypasses the Sandbox, so there it
	 * stays 0 and such changes to an unsaved site are lost without a notice.
	 */
	private async ownerEdits(): Promise<number | undefined> {
		return this.env.Sandbox.getByName(this.name)
			.getOwnerEdits()
			.catch(() => undefined);
	}

	private setupEdits(): number {
		return Number(this.readSecret(SETUP_EDITS) ?? 0);
	}

	/**
	 * Tell the owner in the chat that a site they had used was lost. During a turn
	 * the reply being written must stay the latest message, so this waits for its end.
	 */
	private async tellOwnerOfReset(): Promise<void> {
		const reset = this.readSecret(SITE_RESET);
		if (!reset || this.controller || this.setupIsRepeating()) return;
		try {
			await this.appendMessage({
				id: `site-reset-${reset}`,
				// Not a reply: it joins no turn's activity.
				role: "system",
				parts: [
					{
						type: "text",
						text:
							"This site's editor stopped before its first save, so the site was started again from a blank one. Anything added before that may be missing" +
							(reset.startsWith("owner") ? ", including your own changes in Admin." : "."),
					},
				],
			});
			this.deleteSecret(SITE_RESET);
		} catch (error) {
			// Still recorded, so the next recovery or turn tries again.
			console.warn("[BuilderAgent] the owner could not be told of a lost site:", error);
		}
	}

	/** Whether a save has reached the repository; undefined when it did not answer. */
	private async repositoryHasSite(repo: {
		remote: string;
		token: string;
	}): Promise<boolean | undefined> {
		const branch = await this.sandboxOps()
			.exec(`git ls-remote --exit-code ${shellQuote(repo.remote)} refs/heads/main`, {
				timeout: 30_000,
				env: artifactsGitEnv(repo.token),
			})
			.catch(() => undefined);
		if (branch?.success) return true;
		// git's exit code for a repository that answered without the branch.
		return branch?.exitCode === 2 ? false : undefined;
	}

	/**
	 * The container of a new site stopped before any save of it landed, so there
	 * is nothing to restore: set the blank site up again. When the lost one had
	 * been used the owner is told, and so is the model, as after a restore, if its
	 * tools had. That is recorded first, since this can fail and be tried again.
	 * `edits` counts the owner's changes so far: a try that failed late can have
	 * left a blank site running for them to change.
	 */
	private async repeatSetup(
		hostname: string,
		edits: number | undefined,
	): Promise<SiteRecoveryResult> {
		// Going blank now could discard the owner's work without a word.
		if (edits === undefined) return SITE_NOT_CHECKED;
		this.sendConsole(
			"The new site was not saved before its container stopped; setting it up again...",
		);
		const used = this.readSecret(UNSAVED_SETUP) === "used";
		if (used) this.restoreUnreported = true;
		// A notice not yet given stands: an owner's loss is not made less by a later one.
		const edited =
			edits !== this.setupEdits() || Boolean(this.readSecret(SITE_RESET)?.startsWith("owner"));
		if (used || edited)
			this.writeSecret(SITE_RESET, `${edited ? "owner" : "agent"}-${crypto.randomUUID()}`);
		this.writeSecret(SETUP_EDITS, String(edits));
		this.writeSecret(UNSAVED_SETUP, "repeating");
		// Deletion ends this as it ends a wait for a slot.
		const setup = new AbortController();
		this.recoverySlotWait = setup;
		try {
			const previewUrl = await this.setUpSite(hostname, setup.signal);
			this.noteSiteReplaced();
			this.setState({ ...this.state, previewRestarting: false });
			return { ready: true, previewUrl, restored: true };
		} catch (error) {
			if (setup.signal.aborted) return { ready: false, error: SITE_BEING_DELETED };
			const message = error instanceof Error ? error.message : String(error);
			return { ready: false, error: `The new site could not be set up again. ${message}` };
		} finally {
			if (this.recoverySlotWait === setup) this.recoverySlotWait = undefined;
		}
	}

	/**
	 * Get the site a running container. When every slot in the deployment is
	 * taken the Sandbox reports the site's place in the queue: show it and ask
	 * again until a slot frees up or `SANDBOX_WAIT_MAX_MS` passes.
	 */
	private async waitForSandbox(
		signal?: AbortSignal,
	): Promise<{ ok: true } | { ok: false; error: string }> {
		const deadline = Date.now() + SANDBOX_WAIT_MAX_MS;
		const status = this.state.status ?? "";
		let waited = false;
		let started = false;
		let gaveUp = false;
		// Asking again: a refusal from an earlier wait would outlast a start that is granted.
		if (this.state.sandboxWait?.gaveUp) this.setState({ ...this.state, sandboxWait: undefined });
		try {
			for (;;) {
				signal?.throwIfAborted();
				const start = await this.sandboxOps().ensureRunning();
				if (start.ok) {
					started = true;
					if (this.state.sandboxPaused) this.setState({ ...this.state, sandboxPaused: undefined });
					return { ok: true };
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					gaveUp = true;
					return { ok: false, error: SLOTS_BUSY };
				}
				waited = true;
				const ahead = start.position === undefined ? undefined : Math.max(0, start.position - 1);
				if (this.state.sandboxWait?.ahead !== ahead || !this.state.sandboxWait) {
					this.setState({ ...this.state, sandboxWait: { ahead } });
				}
				this.sendStatus(
					ahead
						? `Waiting for a free build slot (${ahead} ahead)...`
						: "Waiting for a free build slot...",
				);
				await abortableDelay(Math.min(start.retryAfterMs, remaining), signal);
			}
		} finally {
			// A place left in the queue would hold up the sites behind it.
			if (!started)
				await this.sandboxOps()
					.cancelStart()
					.catch(() => undefined);
			if (gaveUp) this.setState({ ...this.state, sandboxWait: { gaveUp: true } });
			else if (this.state.sandboxWait) this.setState({ ...this.state, sandboxWait: undefined });
			if (waited) this.sendStatus(status);
		}
	}

	/**
	 * The Sandbox asks before it stops an idle container. Work under way keeps
	 * it running; otherwise the latest changes are saved first, so the next
	 * start restores them. A save that keeps failing stops holding the
	 * container after an hour: an idle container must not run forever.
	 */
	async prepareSandboxStop(idleForMs = 0): Promise<{ busy: boolean }> {
		// Progress an evicted instance left in state is not work under way. The call
		// woke this instance through onStart, which resets it; this keeps the check
		// honest should an earlier write have happened first.
		this.resetProgressLeftByEviction();
		// One check at a time: an alarm that stopped waiting asks again while the save runs.
		this.stopCheck ??= this.checkSandboxStop(idleForMs).finally(() => {
			this.stopCheck = undefined;
		});
		return this.stopCheck;
	}

	private async checkSandboxStop(idleForMs: number): Promise<{ busy: boolean }> {
		// Work this instance runs counts however long it takes (the Sandbox stops a
		// container idle for two hours regardless); rows left by an earlier instance
		// count while young enough to be a turn that chat recovery resumes.
		const busy = () =>
			this.liveOwnerWork.size > 0 || this.hasRecentOwnerActivity() || Boolean(this.recoveryPromise);
		if (busy()) return { busy: true };
		if (this.state.siteReady && !this.isDeletionPending()) {
			// A save skipped during the failure cooldown is no save.
			const failed =
				(await this.backupSite({ quiet: true, skipIfUnchanged: true })) ||
				this.state.persistenceError;
			if (failed && idleForMs < 60 * 60_000) return { busy: true };
		}
		// The owner may have come back during the save.
		return { busy: busy() };
	}

	/** The Sandbox saw EmDash publish scheduled content: show it in the open preview. */
	async refreshPreviewAfterScheduledPublish(): Promise<void> {
		// A restart an evicted instance left in state is not under way.
		this.resetProgressLeftByEviction();
		if (!this.state.previewUrl || this.state.previewRestarting || this.isDeletionPending()) return;
		this.sendConsole("EmDash published scheduled content. Refreshing the preview.");
		await this.refreshAndReloadPreview();
	}

	/** The Sandbox stopped the container; the preview shows itself paused until it resumes. */
	async markSandboxStopped(): Promise<void> {
		this.resetProgressLeftByEviction();

		if (this.state.siteReady && !this.state.sandboxPaused) {
			this.setState({ ...this.state, sandboxPaused: true });
		}
	}

	/** The owner's builder tab is in use: keep the container from its idle stop. */
	async keepSandboxAwake(): Promise<void> {
		if (!this.state.siteReady || this.isDeletionPending()) return;
		await this.env.Sandbox.getByName(this.name).touch();
	}

	/** Wake and restore an established site as soon as its sidebar route opens. */
	async resumePreview(appHost?: string): Promise<SiteRecoveryResult> {
		if (this.isDeletionPending()) return { ready: false, error: "This site was deleted." };
		if (!this.state.siteReady) return { ready: false, error: "The site is not ready yet." };
		const hostname = appHost && isLocalHostname(appHost) ? appHost : this.env.PREVIEW_HOSTNAME;
		this.setState({
			...this.state,
			appHost: appHost ?? this.state.appHost,
			previewRestarting: true,
			provisionError: undefined,
		});
		this.sendStatus("Restoring preview...");
		try {
			const recovered = await this.withOwnerActivity("resume-preview", () =>
				this.recoverSite(hostname),
			);
			if (!recovered.ready) {
				const error = recovered.error ?? "The saved site could not be restored.";
				this.sendConsole(`Recovery stopped without replacing the site: ${error}`);
				this.setState({
					...this.state,
					previewRestarting: false,
					provisionError: error,
				});
				return { ready: false, error };
			}
			return recovered;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.sendConsole(`Preview recovery failed without replacing the site: ${message}`);
			this.setState({
				...this.state,
				previewRestarting: false,
				provisionError: message,
			});
			return { ready: false, error: message };
		} finally {
			this.sendStatus("");
		}
	}

	/**
	 * Snapshot the site dir to the session's Artifacts repo (git) so it survives
	 * sandbox sleep. `node_modules`, `dist`, and `.astro` are excluded by the
	 * template's `.gitignore` and reinstalled/rebuilt on restore; `.wrangler`
	 * (the EmDash D1 + R2 local state) is committed, so content and media ride
	 * along. Commit + push run inside the sandbox; the Worker only mints the
	 * short-lived, repo-scoped write token. Resolves to the redacted failure
	 * message when the backup failed (it is also kept as `persistenceError`).
	 */
	private backupSite(options: BackupOptions = {}): Promise<string | undefined> {
		return this.checkpoints.save(options);
	}

	/**
	 * The checkpoint after a mutating tool: the snapshot is staged and committed
	 * before the tool returns, and uploaded in the background while the model
	 * thinks. The turn's final save waits for the upload.
	 */
	private checkpointSite(): Promise<string | undefined> {
		return this.backupSite({ quiet: true, background: true });
	}

	private async prepareStaticSiteSnapshot(
		liveOrigin: string,
		onPhase: (phase: PublishRunPhase) => void = () => {},
	): Promise<StaticSiteSnapshot> {
		if (
			!this.state.siteReady ||
			(this.state.initialGeneration && this.state.initialGeneration.status !== "ready")
		) {
			throw new Error("The site is not ready to publish yet.");
		}
		if (!this.state.previewUrl) throw new Error("The site preview is not ready.");
		const liveUrl = new URL(liveOrigin);
		if (liveUrl.protocol !== "https:" && liveUrl.protocol !== "http:") {
			throw new Error("The live site origin is invalid.");
		}
		const publishSiteProbe = `test -f ${SITE_PATH}/package.json && test -d ${SITE_PATH}/node_modules`;
		const siteAvailable = await this.execRecoveryCommand(publishSiteProbe, 5000).catch(() => null);
		if (!siteAvailable?.success) {
			this.sendStatus("Restoring the site before publishing...");
			const hostname =
				this.state.appHost && isLocalHostname(this.state.appHost)
					? this.state.appHost
					: this.env.PREVIEW_HOSTNAME;
			const recovered = await this.recoverSite(hostname).catch(() => ({
				ready: false as const,
				error: undefined,
			}));
			const restoredSite = recovered.ready
				? await this.execRecoveryCommand(publishSiteProbe, 5000).catch(() => null)
				: null;
			if (!recovered.ready || !restoredSite?.success) {
				throw new StaticSiteSnapshotError(
					"SITE_NOT_READY",
					recovered.error ?? "The saved site could not be restored before publishing.",
				);
			}
		}
		const previewGeneration = await this.env.Sandbox.getByName(this.name).getPreviewGeneration();
		onPhase("checkpoint");
		const backupError = await this.backupSite();
		if (backupError) throw new Error("The latest draft could not be saved before publishing.");
		const checkpointGeneration = await this.env.Sandbox.getByName(this.name).getPreviewGeneration();
		assertSnapshotGeneration(previewGeneration, checkpointGeneration);

		const sandbox = this.sandboxOps();
		let buildProcessId: string | undefined;
		let buildLogs: Promise<void> | undefined;
		let productionProcessId: string | undefined;
		let productionLogs: Promise<void> | undefined;

		try {
			onPhase("build");
			this.sendStatus("Preparing the production site...");
			const stagingCommand = publishStagingCommand(SNAPSHOT_PATH, SITE_PATH, PUBLISH_PATH);
			const staged = await sandbox.exec(
				`timeout --signal=TERM --kill-after=2s ${PUBLISH_STAGING_TIMEOUT_SECONDS}s ` +
					`sh -c ${shellQuote(stagingCommand)}`,
				{ timeout: 120_000 },
			);
			if (!staged.success) {
				throw new Error(
					staged.exitCode === 124
						? "Publish staging timed out."
						: staged.stderr || staged.stdout || "publish staging copy failed",
				);
			}
			await sandbox.writeFile(
				`${PUBLISH_PATH}/.dev.vars`,
				`EMDASH_SITE_URL=${liveUrl.origin}\nEMDASH_PREVIEW_URL=${this.state.previewUrl}\n`,
			);

			this.sendStatus("Building the production site...");
			this.sendConsole("$ pnpm build (publish snapshot)");
			const build = `publish-build-${crypto.randomUUID().slice(0, 8)}`;
			await sandbox.startProcess(
				build,
				`EMDASH_SITE_URL=${shellQuote(liveUrl.origin)} pnpm build`,
				{ cwd: PUBLISH_PATH },
			);
			buildProcessId = build;
			buildLogs = this.pumpLogs(await sandbox.followProcessLogs(build));
			const buildResult = await sandbox.waitForProcessExit(build, 300_000);
			buildProcessId = undefined;
			await buildLogs.catch(() => undefined);
			buildLogs = undefined;
			if (buildResult.exitCode !== 0) {
				throw new Error(`Production build failed with exit code ${buildResult.exitCode}.`);
			}

			await sandbox.exec("pkill -f '[w]rangler dev.*--port 4322' || true", {
				cwd: PUBLISH_PATH,
				timeout: 5000,
			});
			this.sendConsole("$ wrangler dev (publish snapshot)");
			const production = `publish-serve-${crypto.randomUUID().slice(0, 8)}`;
			await sandbox.startProcess(
				production,
				`CLOUDFLARE_API_TOKEN= CLOUDFLARE_API_KEY= CLOUDFLARE_EMAIL= ` +
					`EMDASH_SITE_URL=${shellQuote(liveUrl.origin)} pnpm exec wrangler dev --local ` +
					`--ip 0.0.0.0 --port ${PRODUCTION_SNAPSHOT_PORT} --persist-to .wrangler/state ` +
					`-c dist/server/wrangler.json`,
				{ cwd: PUBLISH_PATH },
			);
			productionProcessId = production;
			productionLogs = this.pumpLogs(await sandbox.followProcessLogs(production));
			this.sendStatus("Starting production checks...");
			await this.waitForSandboxPort(PRODUCTION_SNAPSHOT_PORT, 45_000, "Production runner");

			const builtAssetTarget = (path: string) => {
				const target = new URL(path, liveUrl.origin);
				if (target.origin !== liveUrl.origin || target.search || target.hash) return;
				let pathname: string;
				try {
					pathname = decodeURIComponent(target.pathname);
				} catch {
					return;
				}
				if (
					!pathname.startsWith("/") ||
					pathname.includes("\\") ||
					pathname.split("/").some((segment) => segment === "..")
				) {
					return;
				}
				return {
					pathname,
					filePath: `${PUBLISH_PATH}/dist/client${pathname}`,
				};
			};
			const inspectBuiltAsset = async (path: string) => {
				const target = builtAssetTarget(path);
				if (!target) return;
				const measured = await sandbox.exec(`wc -c < ${shellQuote(target.filePath)}`, {
					cwd: PUBLISH_PATH,
					timeout: 5000,
				});
				if (!measured.success) return;
				const byteLength = Number(measured.stdout?.trim());
				if (!Number.isSafeInteger(byteLength) || byteLength < 0) return;
				return {
					byteLength,
					contentType: builtSnapshotContentType(target.pathname),
				};
			};
			const readBuiltAsset = async (
				path: string,
				maximumBytes: number,
			): Promise<BuiltSnapshotAsset | undefined> => {
				const target = builtAssetTarget(path);
				if (!target) return;
				// As a file, not command output, which is cut at 1 MiB.
				const stream = await sandbox.readFileStream(target.filePath).catch(() => undefined);
				if (!stream) return;
				const bytes = await readAtMost(stream, maximumBytes + 1);
				if (bytes.byteLength > maximumBytes) {
					throw new StaticSiteSnapshotError(
						"SNAPSHOT_TOO_LARGE",
						`The resource ${target.pathname} exceeds the ${maximumBytes}-byte file limit.`,
					);
				}
				return {
					bytes,
					contentType: builtSnapshotContentType(target.pathname),
				};
			};
			onPhase("capture");
			this.sendStatus("Checking pages and assets...");
			let snapshotTimeout: ReturnType<typeof setTimeout> | undefined;
			const capture = captureStaticSiteSnapshot({
				siteId: this.name,
				previewOrigin: this.state.previewUrl,
				liveOrigin: liveUrl.origin,
				fetch: (path) =>
					sandbox.fetchPort(PRODUCTION_SNAPSHOT_PORT, new URL(path, liveUrl.origin).toString(), {
						headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
						redirect: "manual",
					}),
				inspectBuiltAsset,
				readBuiltAsset,
			});
			let snapshot: StaticSiteSnapshot;
			try {
				snapshot = await Promise.race([
					capture,
					new Promise<never>((_, reject) => {
						snapshotTimeout = setTimeout(() => {
							reject(new Error("Snapshot preparation timed out after six minutes."));
						}, SNAPSHOT_PREPARATION_TIMEOUT_MS);
					}),
				]);
			} finally {
				if (snapshotTimeout) clearTimeout(snapshotTimeout);
			}
			const currentGeneration = await this.env.Sandbox.getByName(this.name).getPreviewGeneration();
			assertSnapshotGeneration(previewGeneration, currentGeneration);
			return snapshot;
		} finally {
			if (buildProcessId) {
				await sandbox.stopProcess(buildProcessId);
				await buildLogs?.catch(() => undefined);
			}
			if (productionProcessId) {
				await sandbox.stopProcess(productionProcessId);
				await productionLogs?.catch(() => undefined);
			}
			try {
				const cleanup = await sandbox.exec(`rm -rf ${shellQuote(PUBLISH_PATH)}`, {
					timeout: 15_000,
				});
				if (!cleanup.success) {
					this.sendConsole("Warning: the temporary publish workspace could not be removed.");
				}
			} catch {
				this.sendConsole("Warning: the temporary publish workspace could not be removed.");
			} finally {
				this.sendStatus("");
			}
		}
	}

	async publishSiteForOwner(
		ownerKey: string,
		sitesHostname: string,
		requestedSlug?: string,
	): Promise<PublishSiteResult> {
		const runId = crypto.randomUUID();
		const reference = runId.slice(0, 8);
		const startedAt = Date.now();
		let phase: PublishRunPhase = "checkpoint";
		let result: PublishSiteResult | undefined;
		try {
			result = await this.runPublishSiteForOwner(
				ownerKey,
				sitesHostname,
				requestedSlug,
				runId,
				(nextPhase) => {
					phase = nextPhase;
				},
			);
			return result.ok ? result : { ...result, reference };
		} finally {
			console.info(
				JSON.stringify({
					event: "builder.publish_run",
					runId,
					reference,
					siteId: this.name,
					phase,
					outcome: result?.ok ? "succeeded" : "failed",
					code: result ? (result.ok ? "LIVE" : result.code) : "UNEXPECTED",
					elapsedMs: Date.now() - startedAt,
				}),
			);
		}
	}

	private async runPublishSiteForOwner(
		ownerKey: string,
		sitesHostname: string,
		requestedSlug: string | undefined,
		runId: string,
		onPhase: (phase: PublishRunPhase) => void,
	): Promise<PublishSiteResult> {
		let liveMutationStarted = false;
		const owner = this.getOwnerRecord();
		if (!owner || !equalTokenDigest(owner.ownerKey, ownerKey)) {
			return { ok: false, code: "PROJECT_NOT_FOUND", message: "Project not found." };
		}
		const publicationEnv = this.env as Env & PublicationEnv;
		if (publicationEnv.SANDBOX_PREVIEW_MODE === "quick-tunnel") {
			return {
				ok: false,
				code: "PUBLISH_NOT_CONFIGURED",
				message: "Publishing is available on the production Builder only.",
			};
		}
		if (!publicationEnv.WFP_RELEASES || !publicationEnv.ProviderControlPlane || !sitesHostname) {
			return {
				ok: false,
				code: "PUBLISH_NOT_CONFIGURED",
				message: "Publishing is not configured for this EmDash Build deployment.",
			};
		}
		if (
			this.isDeletionPending() ||
			!this.state.siteReady ||
			Boolean(this.state.initialGeneration && this.state.initialGeneration.status !== "ready")
		) {
			return { ok: false, code: "SITE_NOT_READY", message: "The site is not ready to publish." };
		}
		if (this.hasOwnerActivity() || this.state.interruptedChange || this.inbox.next()) {
			return {
				ok: false,
				code: "SITE_BUSY",
				message: "Wait for the current site activity to finish, then publish again.",
			};
		}

		const activityId = `publish:${runId}`;
		this.beginOwnerActivity(activityId, "publish");
		try {
			if (
				(this.stateWrittenHere && this.hasProgressInState()) ||
				this.provisionPromise ||
				this.recoveryPromise ||
				this.inbox.next() ||
				this.state.interruptedChange
			) {
				return {
					ok: false,
					code: "SITE_BUSY",
					message: "Wait for the current site activity to finish, then publish again.",
				};
			}
			const brandedHostname = publicationEnv.BRANDED_SITES_HOSTNAME;
			if (requestedSlug !== undefined && !brandedHostname) {
				return {
					ok: false,
					code: "PUBLISH_NOT_CONFIGURED",
					message: "Named publishing is not configured here.",
				};
			}
			const reservedSlug = brandedHostname
				? await publishedSlugForSite(this.env.AUTH_DB, this.name)
				: undefined;
			const previousActiveSlug = brandedHostname
				? await activePublishedSlugForSite(this.env.AUTH_DB, this.name)
				: undefined;
			const slug = requestedSlug ?? reservedSlug;
			if (slug && brandedHostname) {
				await reservePublishedSlug(this.env.AUTH_DB, this.name, slug);
			}
			const identity = await deriveWfpProviderIdentity(this.name, this.name, sitesHostname);
			const publicHostname =
				slug && brandedHostname ? `${slug}.${brandedHostname}` : identity.hostname;
			const snapshot = await this.prepareStaticSiteSnapshot(`https://${publicHostname}`, onPhase);
			const release = await buildWfpSnapshotRelease(snapshot);
			this.markWfpCleanupRequired();
			onPhase("store");
			this.sendStatus("Uploading the publish bundle...");
			await storeWfpSnapshotRelease(publicationEnv.WFP_RELEASES, release);
			const currentPublication = this.state.publication;
			const operationEpoch = currentPublication?.at ?? 0;
			const publishAttempt = this.getPublishAttempt(snapshot.releaseId, operationEpoch);
			const advancePublishAttempt = () =>
				this.advancePublishAttempt(snapshot.releaseId, operationEpoch);
			const undoUnpublishedActivation = async () => {
				if (slug && !previousActiveSlug) {
					await unlockPublishedSlug(this.env.AUTH_DB, this.name, slug);
				}
			};

			const provider = new CloudflareWfpProviderAdapter(publicationEnv.ProviderControlPlane);
			onPhase("ensure");
			this.sendStatus("Preparing the public site...");
			const ensureReference = await provider.ensureSite({
				siteId: this.name,
				idempotencyKey: "snapshot-publish:ensure:v1",
			});
			const ensured = await provider.getOperation(ensureReference.operationId);
			if (ensured.status !== "succeeded") {
				return {
					ok: false,
					code: "PUBLISH_FAILED",
					message: "The public Site could not be prepared. Live was not changed.",
				};
			}

			const runBoundedMutation = async (
				kind: "deploy" | "promote" | "rollback",
				action: (idempotencyKey: string) => Promise<{ operationId: string }>,
			) => {
				onPhase(kind === "deploy" ? "candidate" : "promote");
				this.sendStatus(
					kind === "deploy" ? "Uploading the release..." : "Confirming the live release...",
				);
				this.markPublishAttemptPending(snapshot.releaseId, operationEpoch);
				if (kind !== "deploy" && slug) {
					await activatePublishedSlug(this.env.AUTH_DB, this.name, slug);
				}
				let operation = await provider.getOperation(
					(
						await action(
							`snapshot-publish:${snapshot.releaseId}:${operationEpoch}:${publishAttempt}:${kind}:0`,
						)
					).operationId,
				);
				if (operation.status === "failed" && operation.error?.retryable) {
					operation = await provider.getOperation(
						(
							await action(
								`snapshot-publish:${snapshot.releaseId}:${operationEpoch}:${publishAttempt}:${kind}:1`,
							)
						).operationId,
					);
				}
				return operation;
			};
			let restoredRelease = false;
			try {
				liveMutationStarted = true;
				const promoted = await runBoundedMutation("promote", (idempotencyKey) =>
					provider.promoteRelease({
						siteId: this.name,
						releaseId: snapshot.releaseId,
						idempotencyKey,
					}),
				);
				if (promoted.status !== "succeeded") {
					if (promoted.status === "failed") {
						advancePublishAttempt();
						await undoUnpublishedActivation();
					}
					return {
						ok: false,
						code: "PUBLISH_FAILED",
						message:
							promoted.status === "running"
								? "Publishing may have completed, but Live could not be confirmed. Retry Publish site to reconcile."
								: "The release could not become Live. The current Live site was not changed.",
					};
				}
				restoredRelease = true;
			} catch (error) {
				if (error instanceof ProviderControlPlaneError && error.code === "LIVE_BUSY") {
					this.clearPublishAttempt(snapshot.releaseId, operationEpoch);
					throw error;
				}
				if (
					!(error instanceof ProviderControlPlaneError) ||
					error.code !== "INVALID_RELEASE_STATE"
				) {
					throw error;
				}
				await undoUnpublishedActivation();
				liveMutationStarted = false;
			}
			if (!restoredRelease) {
				try {
					liveMutationStarted = true;
					const rolledBack = await runBoundedMutation("rollback", (idempotencyKey) =>
						provider.rollbackRelease({
							siteId: this.name,
							releaseId: snapshot.releaseId,
							idempotencyKey,
						}),
					);
					if (rolledBack.status !== "succeeded") {
						if (rolledBack.status === "failed") {
							advancePublishAttempt();
							await undoUnpublishedActivation();
						}
						return {
							ok: false,
							code: "PUBLISH_FAILED",
							message:
								rolledBack.status === "running"
									? "Publishing may have completed, but Live could not be confirmed. Retry Publish site to reconcile."
									: "The previous release could not become Live. The current Live site was not changed.",
						};
					}
					restoredRelease = true;
				} catch (error) {
					if (error instanceof ProviderControlPlaneError && error.code === "LIVE_BUSY") {
						this.clearPublishAttempt(snapshot.releaseId, operationEpoch);
						throw error;
					}
					if (
						!(error instanceof ProviderControlPlaneError) ||
						error.code !== "INVALID_RELEASE_STATE"
					) {
						throw error;
					}
					await undoUnpublishedActivation();
					liveMutationStarted = false;
				}
			}
			try {
				const deployed = restoredRelease
					? undefined
					: await runBoundedMutation("deploy", (idempotencyKey) =>
							provider.deployRelease({
								siteId: this.name,
								releaseId: snapshot.releaseId,
								bundle: release.bundle,
								idempotencyKey,
							}),
						);
				if (deployed && deployed.status !== "succeeded") {
					if (deployed.status === "failed") advancePublishAttempt();
					const failureCode = deployed.error?.code;
					if (failureCode) this.sendConsole(`Publish candidate failed: ${failureCode}.`);
					return {
						ok: false,
						code: "PUBLISH_FAILED",
						message:
							failureCode === "CANDIDATE_HEALTH_FAILED"
								? "The uploaded release did not pass its health check. The current Live site was not changed."
								: failureCode === "CANDIDATE_UPLOAD_FAILED"
									? "The release could not be uploaded. The current Live site was not changed."
									: "The release candidate failed. The current Live site was not changed.",
					};
				}
			} catch (error) {
				if (error instanceof ProviderControlPlaneError && error.code === "CANDIDATE_BUSY") {
					this.clearPublishAttempt(snapshot.releaseId, operationEpoch);
					liveMutationStarted = true;
					throw error;
				}
				if (
					!(error instanceof ProviderControlPlaneError) ||
					error.code !== "RELEASE_ALREADY_LIVE"
				) {
					throw error;
				}
				liveMutationStarted = true;
				const rolledBack = await runBoundedMutation("rollback", (idempotencyKey) =>
					provider.rollbackRelease({
						siteId: this.name,
						releaseId: snapshot.releaseId,
						idempotencyKey,
					}),
				);
				if (rolledBack.status !== "succeeded") {
					if (rolledBack.status === "failed") {
						advancePublishAttempt();
						await undoUnpublishedActivation();
					}
					return {
						ok: false,
						code: "PUBLISH_FAILED",
						message:
							rolledBack.status === "running"
								? "Publishing may have completed, but Live could not be confirmed. Retry Publish site to reconcile."
								: "The previous release could not become Live. The current Live site was not changed.",
					};
				}
				restoredRelease = true;
			}
			if (!restoredRelease) {
				liveMutationStarted = true;
				const promoted = await runBoundedMutation("promote", (idempotencyKey) =>
					provider.promoteRelease({
						siteId: this.name,
						releaseId: snapshot.releaseId,
						idempotencyKey,
					}),
				);
				if (promoted.status !== "succeeded") {
					if (promoted.status === "failed") {
						advancePublishAttempt();
						await undoUnpublishedActivation();
					}
					return {
						ok: false,
						code: "PUBLISH_FAILED",
						message:
							promoted.status === "running"
								? "Publishing may have completed, but Live could not be confirmed. Retry Publish site to reconcile."
								: "The release could not become Live. The current Live site was not changed.",
					};
				}
			}

			const publication = {
				liveUrl: `https://${publicHostname}`,
				releaseId: snapshot.releaseId,
				sourceRevision: snapshot.sourceRevision,
				at: Math.max(Date.now(), (currentPublication?.at ?? 0) + 1),
			};
			onPhase("persist");
			this.sendStatus("Saving the live site details...");
			try {
				this.setState({ ...this.state, publication });
				this.clearPublishAttempt(snapshot.releaseId, operationEpoch);
			} catch (error) {
				console.error("[BuilderAgent] could not persist promoted publication metadata", error);
			}
			try {
				const catalog = this.env.ProjectCatalog.getByName(ownerKey);
				const project = (await catalog.listProjects()).find(({ id }) => id === this.name);
				if (project) {
					await catalog.updateProject(ownerKey, {
						...project,
						status: "live",
						updatedAt: publication.at,
					});
				}
			} catch (error) {
				console.error("[BuilderAgent] could not update promoted project metadata", error);
			}
			return {
				ok: true,
				status: "live",
				liveUrl: publication.liveUrl,
				releaseId: publication.releaseId,
				sourceRevision: publication.sourceRevision,
				publishedAt: publication.at,
			};
		} catch (error) {
			if (error instanceof PublishedSlugError) {
				if (liveMutationStarted) {
					return {
						ok: false,
						code: "PUBLISH_FAILED",
						message:
							"Publishing may have completed, but Live could not be confirmed. Retry Publish site to reconcile.",
					};
				}
				return { ok: false, code: error.code, message: error.message };
			}
			if (error instanceof StaticSiteSnapshotError) {
				return { ok: false, code: error.code, message: error.message };
			}
			if (error instanceof ProviderControlPlaneError && error.code === "WFP_NOT_CONFIGURED") {
				return {
					ok: false,
					code: "PUBLISH_NOT_CONFIGURED",
					message: "Publishing is not configured for this EmDash Build deployment.",
				};
			}
			console.error("[BuilderAgent] snapshot publish failed", error);
			return {
				ok: false,
				code: "PUBLISH_FAILED",
				message: liveMutationStarted
					? "Publishing may have completed, but Live could not be confirmed. Retry Publish site to reconcile."
					: "Publishing failed. The current Live site was not changed.",
			};
		} finally {
			this.finishOwnerActivity(activityId);
			this.sendStatus("");
		}
	}

	/**
	 * Build the site and deploy it to a Cloudflare temporary preview account
	 * (`wrangler deploy --temporary`), returning a live URL and a claim URL the
	 * user can open within 60 minutes to take ownership.
	 *
	 * Nothing calls this yet; it is kept working so the path can be switched on.
	 * Like publishing, it saves the site and works on a staged copy of that
	 * checkpoint, so the preview keeps running and nothing it changes for the
	 * deploy can reach the site or its snapshot. Chat turns wait while it runs.
	 *
	 * The session was already created without the sandbox runner / Worker
	 * Loader / crons. Temp accounts also can't provision R2, so the copy has
	 * `storage` stripped from astro.config and `r2_buckets` from wrangler.jsonc
	 * before the build (so the built worker doesn't reference the absent MEDIA
	 * binding). The copy's D1 (schema + content) is scrubbed of users, tokens
	 * and secrets (`scrubStagedContentCommand`), exported, and loaded into the
	 * temp account's D1 after deploy via `d1 execute --remote --temporary` (D1
	 * is covered by the temp preview-account token). The deployed copy
	 * therefore has the content but no media (R2), and the claimant creates
	 * their own admin through the setup wizard.
	 *
	 * Deploy uses the adapter-generated `dist/server/wrangler.json` (correct
	 * built `main` + `no_bundle: true`) rather than a hand-built config -- the
	 * latter pointed at the source worker entry and made wrangler re-bundle it,
	 * failing on Astro/EmDash virtual modules. A current Wrangler is pulled via
	 * `npx wrangler@latest` (the template pins an older one without `--temporary`),
	 * and the sandbox is unauthenticated, which `--temporary` requires. Wrangler
	 * runs with its own home, removed afterwards, so the temporary account's
	 * cached claim token does not stay where the model's shell can read it.
	 */
	private async deploySite(): Promise<DeployResult> {
		if (
			this.isDeletionPending() ||
			!this.state.siteReady ||
			Boolean(this.state.initialGeneration && this.state.initialGeneration.status !== "ready")
		) {
			return { success: false, error: "The site is not ready to deploy yet." };
		}
		const busy = {
			success: false,
			error: "Wait for the current site activity to finish, then deploy again.",
		};
		if (this.hasOwnerActivity()) return busy;
		return this.withOwnerActivity("deploy", async () => {
			if (
				(this.stateWrittenHere && this.hasProgressInState()) ||
				this.provisionPromise ||
				this.recoveryPromise ||
				this.inbox.next() ||
				this.state.interruptedChange
			) {
				return busy;
			}
			const sandbox = this.sandboxOps();
			const astroPath = `${DEPLOY_PATH}/astro.config.mjs`;
			const wranglerPath = `${DEPLOY_PATH}/wrangler.jsonc`;
			const contentPath = `${DEPLOY_PATH}.sql`;
			// Credentials cleared: `--temporary` only works when Wrangler is unauthenticated.
			const wrangler =
				"CLOUDFLARE_API_TOKEN= CLOUDFLARE_API_KEY= CLOUDFLARE_EMAIL= CI=1 " +
				`HOME=${DEPLOY_HOME} npm_config_cache=/home/user/.npm npx -y wrangler@latest`;
			let buildProcessId: string | undefined;
			try {
				const siteProbe = `test -f ${SITE_PATH}/package.json && test -d ${SITE_PATH}/node_modules`;
				const siteAvailable = await this.execRecoveryCommand(siteProbe, 5000).catch(() => null);
				if (!siteAvailable?.success) {
					this.sendStatus("Restoring the site before deploying...");
					const recovered = await this.recoverSite(this.recoveryHostname()).catch(() => ({
						ready: false as const,
						error: undefined,
					}));
					const restoredSite = recovered.ready
						? await this.execRecoveryCommand(siteProbe, 5000).catch(() => null)
						: null;
					if (!recovered.ready || !restoredSite?.success) {
						throw new Error(
							recovered.error ?? "The saved site could not be restored before deploying.",
						);
					}
				}

				this.sendStatus("Preparing deploy...");
				const backupError = await this.backupSite();
				if (backupError) throw new Error("The latest draft could not be saved before deploying.");
				const staged = await sandbox.exec(
					`timeout --signal=TERM --kill-after=2s ${PUBLISH_STAGING_TIMEOUT_SECONDS}s ` +
						`sh -c ${shellQuote(`${publishStagingCommand(SNAPSHOT_PATH, SITE_PATH, DEPLOY_PATH)} && rm -f ${DEPLOY_PATH}/.dev.vars`)}`,
					{ timeout: 120_000 },
				);
				if (!staged.success) {
					throw new Error(
						staged.exitCode === 124
							? "Deploy staging timed out."
							: staged.stderr || staged.stdout || "deploy staging copy failed",
					);
				}

				// The copy runs without the preview's .dev.vars (localhost and preview URLs).
				// Drop R2 for the build: from astro.config (so the built code doesn't
				// wire the MEDIA binding) and from wrangler.jsonc (so the generated
				// deploy config has no MEDIA binding the temp account can't create).
				const astro = await sandbox.readFile(astroPath, { encoding: "utf-8" });
				const wranglerConfig = await sandbox.readFile(wranglerPath, { encoding: "utf-8" });
				await sandbox.writeFile(astroPath, stripStorageFromAstroConfig(astro.content));
				await sandbox.writeFile(wranglerPath, stripR2FromWrangler(wranglerConfig.content));

				// The copy's D1 carries the dev-bypass admin and the hash of this
				// session's full-scope PAT; neither may reach a public site. Deploy
				// without content if they cannot be removed first.
				this.sendStatus("Exporting content...");
				this.sendConsole("$ wrangler d1 export DB --local");
				const scrubbed = await sandbox.exec(scrubStagedContentCommand(DEPLOY_PATH), {
					cwd: DEPLOY_PATH,
					timeout: 60_000,
				});
				let haveContent = scrubbed.success;
				if (!haveContent) {
					this.sendConsole(
						`Warning: could not remove credentials from the content; deployed site will be empty: ${(scrubbed.stderr || scrubbed.stdout).slice(0, 300)}`,
					);
				} else {
					const dump = await sandbox.exec(
						`${wrangler} d1 export DB --local --output ${contentPath} -c wrangler.jsonc && ` +
							// An export of some other, empty local database would deploy nothing.
							`grep -Eq 'INSERT INTO "?_emdash_migrations"?' ${contentPath}`,
						{ cwd: DEPLOY_PATH, timeout: 120000 },
					);
					haveContent = dump.success;
					if (!haveContent) {
						this.sendConsole(
							`Warning: content export failed; deployed site will be empty: ${(dump.stderr || dump.stdout).slice(0, 300)}`,
						);
					}
				}

				this.sendStatus("Building site for deploy...");
				this.sendConsole("$ EMDASH_DEPLOY_MODE=temporary pnpm build");
				const build = `deploy-build-${crypto.randomUUID().slice(0, 8)}`;
				await sandbox.startProcess(build, "EMDASH_DEPLOY_MODE=temporary pnpm build", {
					cwd: DEPLOY_PATH,
				});
				buildProcessId = build;
				const buildLogsDone = this.pumpLogs(await sandbox.followProcessLogs(build));
				const buildResult = await sandbox.waitForProcessExit(build, 300000);
				buildProcessId = undefined;
				await buildLogsDone.catch(() => {});
				if (buildResult.exitCode !== 0) {
					throw new Error(`Build failed with exit code ${buildResult.exitCode}`);
				}

				this.sendStatus("Deploying to Cloudflare...");
				this.sendConsole("$ wrangler deploy --temporary");
				// Deploy the adapter-generated config (built entry + `no_bundle`).
				const deploy = await sandbox.exec(
					`${wrangler} deploy --temporary -c dist/server/wrangler.json`,
					{ cwd: DEPLOY_PATH, timeout: 180000 },
				);
				const output = `${deploy.stdout}\n${deploy.stderr}`;
				for (const line of output.split("\n")) {
					if (line.trim()) this.sendConsole(line);
				}
				if (!deploy.success) {
					throw new Error(`Deploy failed: ${(deploy.stderr || deploy.stdout).slice(0, 300)}`);
				}

				// Load the content into the temp account's freshly-provisioned D1.
				// D1 commands accept `--temporary` (the temp preview-account token
				// covers D1), so this reuses the temp account the deploy cached in
				// Wrangler's home. Non-fatal: a failure leaves the deployed site up
				// but empty rather than aborting the deploy.
				if (haveContent) {
					this.sendStatus("Loading content into the deployed site...");
					this.sendConsole("$ wrangler d1 execute DB --remote --temporary --file <content>");
					const load = await sandbox.exec(
						`${wrangler} d1 execute DB --remote --temporary -y --file ${contentPath} -c dist/server/wrangler.json`,
						{ cwd: DEPLOY_PATH, timeout: 180000 },
					);
					if (load.success) {
						this.sendConsole("Content loaded into the deployed site.");
					} else {
						this.sendConsole(
							`Warning: content load failed; deployed site may be empty: ${(load.stderr || load.stdout).slice(0, 300)}`,
						);
					}
				}

				const liveUrl = output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev[^\s]*/i)?.[0];
				const claimUrl = output.match(/https:\/\/dash\.cloudflare\.com\/claim[^\s'"]*/i)?.[0];
				if (!claimUrl) {
					this.sendConsole("Warning: no claim URL found in the deploy output.");
				}

				this.setState({ ...this.state, deploy: { liveUrl, claimUrl, at: Date.now() } });
				this.sendConsole(liveUrl ? `Deployed: ${liveUrl}` : "Deploy completed.");
				return { success: true, liveUrl, claimUrl };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.sendConsole(`ERROR: ${message}`);
				return { success: false, error: message };
			} finally {
				if (buildProcessId) await sandbox.stopProcess(buildProcessId).catch(() => {});
				await sandbox
					.exec(`rm -rf ${DEPLOY_PATH} ${contentPath} ${DEPLOY_HOME}`, { timeout: 60_000 })
					.catch(() => undefined);
				this.sendStatus("");
			}
		});
	}

	/**
	 * Lay down the blank site, start the dev server, set up the CMS and connect
	 * to it. Idempotent — recovers an established session or provisions a new one.
	 */
	private async provisionSite(hostname: string, signal?: AbortSignal): Promise<ProvisionResult> {
		if (signal?.aborted) return { ready: false, stopped: true };
		if (this.state.siteReady) {
			// Recovery can wait minutes for a slot, and the preview's restore may share
			// it: a stopped turn leaves it running for them and returns at once.
			const recovered = await unlessAborted(this.recoverSite(hostname), signal);
			if (!recovered || signal?.aborted) return { ready: false, stopped: true };
			if (recovered.ready) return recovered;
			const error = recovered.error ?? "The saved site could not be restored.";
			this.sendConsole(`Recovery stopped without replacing the site: ${error}`);
			this.setState({ ...this.state, provisionError: error, previewRestarting: false });
			return { ready: false, error };
		}

		let containerReady = false;

		try {
			const started = await this.waitForSandbox(signal);
			if (!started.ok) throw new Error(started.error);
			containerReady = true;
			this.markMilestone("containerStarting");
			const previewUrl = await this.setUpSite(hostname, signal);
			// The upload goes on while the model works, as after each of its changes.
			await this.checkpointSite();
			signal?.throwIfAborted();
			return { ready: true, previewUrl };
		} catch (err) {
			if (signal?.aborted) {
				// No container means no dev server, and nothing to run commands in.
				if (!this.state.siteReady && containerReady) await this.stopDevServer();
				this.sendStatus("");
				return { ready: false, stopped: true };
			}
			const message = err instanceof Error ? err.message : String(err);
			this.sendConsole(`ERROR: ${message}`);
			this.setState({ ...this.state, provisionError: message });
			return { ready: false, error: message };
		}
	}

	/** Set up the blank site in a running container and return its preview URL. */
	private async setUpSite(hostname: string, signal?: AbortSignal): Promise<string> {
		const sandbox = this.sandboxOps();
		this.sendStatus("Opening a blank site canvas...");
		// Setup interrupted by a restart may have left its dev server running,
		// which would keep port 4321 and write into the new site's state.
		await this.stopDevServer();
		this.sendConsole("$ lay down the blank site");
		const laidDown = await sandbox.exec(layDownScaffoldCommand(PREPARED_SCAFFOLD_PATH, SITE_PATH), {
			timeout: 60_000,
			signal,
		});
		const dependenciesMissing = laidDown.exitCode === SCAFFOLD_WITHOUT_DEPENDENCIES;
		if (!laidDown.success && !dependenciesMissing) {
			throw new Error(`The blank site could not be copied: ${laidDown.stderr || laidDown.stdout}`);
		}

		this.announceScaffold(sandbox);

		// These creation-only operations touch disjoint resources. Start them
		// together, then drain every required branch before starting Astro or
		// reporting a failure so a retry cannot race unfinished setup work.
		// Quick tunnels start a cloudflared child inside the container, so wait
		// until the site is in place instead of racing it with filesystem churn.
		const exposure = this.usesQuickTunnelPreview() ? undefined : this.exposePreview(hostname);
		await drainProvisionTasks([
			sandbox.writeFile(`${SITE_PATH}/GETTING-STARTED.md`, GETTING_STARTED_MD),
			sandbox.writeFile(`${SITE_PATH}/wrangler.jsonc`, CANONICAL_WRANGLER_JSONC),
			this.protectAstroConfig(true),
			...(exposure ? [exposure] : []),
		]);
		signal?.throwIfAborted();

		if (dependenciesMissing) {
			const installCode = await this.installDeps(signal);
			if (installCode !== 0) throw new Error(`pnpm install failed with exit code ${installCode}`);
		}

		this.sendStatus("Starting the site...");
		let exposed: { url: string };
		if (exposure) {
			exposed = await exposure;
			await this.startDevServer(exposed.url, true, signal);
		} else {
			await this.startDevServer(undefined, true, signal);
			try {
				exposed = await this.exposePreview(hostname);
			} catch (error) {
				await this.stopDevServer();
				throw error;
			}
		}
		signal?.throwIfAborted();
		this.sendConsole(`Preview URL: ${exposed.url}`);

		// Run setup dev-bypass with ?token=1&content=0: runs migrations,
		// applies the template seed schema-only (no sample content, bylines,
		// or taxonomy terms), creates the dev admin, and returns a
		// full-scope PAT in one call.
		this.sendStatus("Running initial setup...");
		this.sendConsole("$ curl setup/dev-bypass?token=1&content=0");
		const apiToken = await this.runDevBypass(signal);
		if (!apiToken) throw new Error("CMS setup did not return an API token.");
		this.persistApiToken(apiToken);
		this.sendConsole("Setup complete, API token created.");
		this.markMilestone("cmsReady");

		if (!(await this.connectMcp(exposed.url, apiToken, signal))) {
			throw new Error("CMS tools could not connect. Send another message to retry.");
		}
		this.markMilestone("agentToolsReady");

		// Pages kept from a lost container show a site that is gone. The new one renders in
		// the background, where CMS calls wait for it: together they stall the dev server.
		await this.refreshAndReloadPreview();
		signal?.throwIfAborted();

		// Until a save lands, only setting up again can replace a lost container's site.
		this.writeSecret(UNSAVED_SETUP, "untouched");
		// The browser loads the preview as soon as it has the URL, so it gets it last:
		// rendering the page earlier would slow the setup the model waits for.
		this.setState({
			...this.state,
			siteReady: true,
			previewUrl: exposed.url,
			previewReady: true,
			cmsReady: true,
			agentToolsReady: true,
			provisionError: undefined,
		});
		this.markMilestone("previewReady");
		return exposed.url;
	}

	private logInitialBuildBenchmark(
		benchmark: InitialBuildBenchmark,
		outcome: "completed" | "failed" | "stopped",
	): void {
		console.log(
			JSON.stringify({
				event: "builder.initial_build_benchmark",
				sessionId: this.name,
				outcome,
				...benchmark,
			}),
		);
	}

	/**
	 * The builder model, tagged for AI Gateway logs and counted against the turn.
	 * A `purpose` marks a sub-call, whose attempts are not the current step's.
	 */
	private createTurnModel(metrics: TurnMetrics | undefined, purpose?: string) {
		return createBuilderModel(this.env, {
			metadata: {
				session: this.name,
				// The turn id is the client's chat request id; keep the header value safe.
				...(metrics
					? { turn: metrics.turnId.replace(/[^\w.-]/g, "").slice(0, 64), kind: metrics.kind }
					: {}),
				...(purpose ? { purpose } : {}),
			},
			...(metrics
				? {
						onResponse: (status: number) =>
							metrics.noteModelResponse(status, { step: purpose === undefined }),
					}
				: {}),
		});
	}

	private async refreshSuggestions(
		latestReply: string,
		toolNames: readonly string[],
	): Promise<void> {
		const turn = this.latestUserMessageId();
		const suggestions = await suggestNextSteps(
			this.env.AI,
			suggestionContext(this.messages, latestReply, Boolean(this.state.deploy?.liveUrl)),
			{
				toolNames,
				canSearchUnsplash: Boolean(this.env.UNSPLASH_ACCESS_KEY),
			},
		);
		// A newer message arrived meanwhile; its own build will suggest again.
		if (!suggestions.length || this.latestUserMessageId() !== turn) return;
		try {
			this.setState({ ...this.state, suggestions });
		} catch (error) {
			console.warn("[BuilderAgent] could not store suggestions:", error);
		}
	}

	/**
	 * Called when a turn changed the site: the pills may describe work that is now
	 * done or half done. Turns that only answer a question keep them.
	 */
	private dropSuggestions(): void {
		if (this.state.suggestions) this.setState({ ...this.state, suggestions: undefined });
	}

	private recordTurnMetrics(
		record: TurnMetricsRecord | null | undefined,
		{ keepInState = true }: { keepInState?: boolean } = {},
	): void {
		if (!record) return;
		try {
			if (record.error) record.error = redactArtifactsToken(record.error);
			if (keepInState) {
				this.setState({ ...this.state, lastTurnMetrics: turnMetricsForState(record) });
			}
			console.log(
				JSON.stringify({ event: "builder.turn_metrics", sessionId: this.name, ...record }),
			);
		} catch (error) {
			console.warn("[BuilderAgent] could not record turn metrics:", error);
		}
	}

	private displayMessages() {
		const messages = [...this.messages];
		if (this.visible && !messages.some((m) => m.id === this.visible?.id))
			messages.push(this.visible);

		return messages;
	}

	private updateChat(messages: UIMessage[], extra: Partial<BuilderChatUpdate> = {}) {
		this.broadcast(
			JSON.stringify({
				type: "builder_chat_update",
				messages,
				...extra,
			} satisfies BuilderChatUpdate),
		);
	}

	private async appendMessage(message: UIMessage) {
		const saved = await this.history.upsertMessage(message);
		const index = this.messages.findIndex((m) => m.id === message.id);
		if (index === -1) this.messages.push(saved.message as UIMessage);
		else this.messages[index] = saved.message as UIMessage;
		const window = trimDisplayHistory(this.messages, this.historyBefore);
		this.messages = window.messages;
		this.historyBefore = window.before;
		this.updateChat([message]);
	}

	private async acceptMessage(
		request: BuilderChatRequest,
		auth: VerifiedAgentAuth,
	): Promise<string | undefined> {
		const payload = JSON.stringify(request.message);
		if (new TextEncoder().encode(payload).byteLength > 1_500_000)
			return "The message is too large. Try fewer photos or less text.";
		const hash = await digest(payload);
		if (
			this.getOwnerRecord()?.ownerKey !== auth.ownerKey ||
			this.isDeletionPending() ||
			(auth.sessionHash && this.isAccountSessionRevoked(auth.sessionHash)) ||
			(auth.expiresAt !== undefined && auth.expiresAt <= Date.now())
		)
			return "Project not found.";
		if (
			this.stopPromise ||
			this.hasOwnerActivityKind("publish") ||
			this.hasOwnerActivityKind("deploy")
		)
			return "Wait for the current site activity to finish.";
		if (this.state.interruptedChange) return "Review the interrupted change before continuing.";
		const answers = request.message.metadata
			? readQuestionnaireSubmission([...this.messages, request.message], this.messages.length)
			: undefined;
		try {
			const sender = auth.kind === "account" ? auth.sessionHash : undefined;
			if (!this.inbox.accept(request, payload, hash, answers?.toolCallId, sender)) {
				// A Stop or failure can end an accepted input before it is saved; retrying the
				// same ID would otherwise be acknowledged without ever running.
				if (
					!this.inbox.pendingIds().includes(request.message.id) &&
					!(await this.history.getMessage(request.message.id))
				)
					return "This message was not saved. Send it again.";
				return;
			}
		} catch (error) {
			return error instanceof Error ? error.message : "The message could not be saved.";
		}
		this.startQueue();
		await this.buildActivityChain;
	}

	override async onStart(): Promise<void> {
		this.resetProgressLeftByEviction();
		const history = await readHistory(this.history, this.ctx.storage.sql);
		this.messages = history.messages;
		this.historyBefore = history.before;
		if (this.isDeletionPending()) return;
		const turn = this.inbox.next();
		if (!turn) {
			this.sql`DELETE FROM owner_activity WHERE id='chat:builder'`;
			this.syncTurnActive();
		}
		if (!turn && this.hasOwnerActivityKind("chat")) {
			this.sql`DELETE FROM owner_activity WHERE kind='chat'`;
			this.syncTurnActive();
			this.setInitialGenerationStatus("failed");
			this.interrupted("previous session");
		}
		if (
			!turn &&
			this.state.initialGeneration &&
			isInitialGenerationActive(this.state.initialGeneration.status) &&
			this.state.initialGeneration.status !== "stopping"
		) {
			this.setInitialGenerationStatus("failed");
		}
		if (this.state.initialGeneration?.status === "stopping" && !turn)
			this.setInitialGenerationStatus("stopped", this.state.initialGeneration.terminalMessageId);
		if (!this.getOwnerRecord()) return;
		const interrupted = this.builder.actions.pending();
		if (interrupted) this.interrupted(interrupted);
		if (this.nextRunnableTurn()) this.startQueue();
		else if (turn) this.finishOwnerActivity("chat:builder");
		else if (this.state.initialGeneration?.status === "awaiting_answers" && !this.state.siteReady) {
			void this.startSetup();
		}
	}

	private nextRunnableTurn() {
		const turn = this.inbox.next();
		if (
			this.state.interruptedChange &&
			turn?.step.kind === "queued" &&
			!this.inbox.cancelled(turn.id)
		)
			return undefined;
		return turn;
	}

	private startQueue() {
		if (this.running || !this.nextRunnableTurn()) return;
		this.beginOwnerActivity("chat:builder", "chat");
		this.updateChat([], { turnActive: true, error: null });
		this.running = Promise.resolve()
			.then(() => this.processQueue())
			.finally(() => {
				this.running = undefined;
				if (this.nextRunnableTurn()) this.startQueue();
				else {
					this.finishOwnerActivity("chat:builder");
					this.updateChat([], {
						turnActive: false,
						pendingMessageIds: this.inbox.pendingIds(),
						error: this.state.interruptedChange
							? "Review the interrupted change before continuing."
							: (this.inbox.lastError() ?? null),
					});
					return this.chatAdmission.run(async () => {
						const owner = this.getOwnerRecord();
						if (!this.inbox.next() && owner)
							await this.env.ProjectCatalog.getByName(owner.ownerKey).endProjectTurn(
								owner.ownerKey,
								this.name,
							);
					});
				}
			});
		this.ctx.waitUntil(this.running);
	}

	private async processQueue() {
		for (let turn = this.nextRunnableTurn(); turn; turn = this.nextRunnableTurn()) {
			const controller = new AbortController();
			this.controller = controller;
			this.activeInitialUserMessageId = turn.userId;
			let error: string | undefined;
			try {
				if (turn.step.kind === "saving") {
					await this.finishSave(turn.step.record);
					error = turn.step.error;
				} else {
					error = await this.runInput(turn, controller.signal);
				}
			} catch (cause) {
				const stopped = controller.signal.aborted || this.inbox.cancelled(turn.id);
				console.warn(
					"[BuilderAgent] input ended",
					stopped ? "stopped" : redactArtifactsToken(String(cause)),
				);
				this.builder.release();
				if (turn.step.kind === "running") await this.builder.pi.abort().catch(() => undefined);
				if (
					this.state.siteReady &&
					turn.step.kind === "running" &&
					turn.step.phase !== "interview"
				) {
					await this.backupSite().catch((e) =>
						console.warn("[BuilderAgent] checkpoint failed", redactArtifactsToken(String(e))),
					);
				}
				if (!stopped)
					error = this.state.interruptedChange
						? "Review the interrupted change before continuing."
						: friendlyTurnError(cause);
				if (this.visible) this.updateChat([], { removeMessageId: this.visible.id });
				this.setInitialGenerationStatus(stopped ? "stopped" : "failed", turn.userId);
			} finally {
				this.builder.release();
				this.controller = undefined;
				this.visible = undefined;
				this.activeInitialUserMessageId = undefined;
				this.activeBuild = undefined;
				this.siteGate = undefined;
				// Nothing aborts the turn's provision now; deletion stops its restore as a recovery.
				this.activeProvisionPromise = null;
				this.inbox.finish(turn.id, error, findPendingQuestionnaire(this.messages)?.toolCallId);
				if (this.state.initialBuildInFlight)
					this.setState({ ...this.state, initialBuildInFlight: false });
				this.sendStatus("");
				if (error) this.updateChat([], { error });
			}
		}
		await this.tellOwnerOfReset();
	}

	private startSetup(): Promise<ProvisionResult> {
		if (this.provisionPromise) return this.provisionPromise;
		const controller = new AbortController();
		this.provisionController = controller;
		this.setState({ ...this.state, provisionError: undefined });
		this.sendStatus("Setting up your site...");
		let scaffoldSettled: (ready: boolean) => void = () => {};
		this.scaffoldReady = new Promise((resolve) => (scaffoldSettled = resolve));
		this.onScaffoldReady = scaffoldSettled;
		const pending = this.withOwnerActivity("provision", () =>
			this.provisionSite(this.recoveryHostname(), controller.signal),
		).finally(() => {
			// A setup that failed after reading the scaffold must not start a model any more.
			if (!this.state.siteReady) this.scaffoldReady = Promise.resolve(false);
			scaffoldSettled(false);
		});
		this.provisionPromise = pending;
		this.ctx.waitUntil(
			pending.then((result) => {
				if (!result.ready && !result.stopped) this.setInitialGenerationStatus("failed");
				if (this.provisionPromise === pending) this.provisionPromise = null;
				if (this.provisionController === controller) this.provisionController = null;
				if (!this.inbox.next()) this.sendStatus("");
			}),
		);
		return pending;
	}

	private async runInput(turn: Turn, signal: AbortSignal) {
		const input = this.inbox.input(turn.id);
		if (!input || input.id !== turn.userId) throw new Error("The accepted input is missing.");
		const stored = await this.history.getMessage(input.id);
		if (
			stored &&
			(stored.role !== "user" || JSON.stringify(stored.parts) !== JSON.stringify(input.parts))
		)
			throw new Error("Message ID is already occupied.");
		await seedRoot(this.builder.pi, this.history, this.ctx.storage.sql);
		if (this.inbox.cancelled(turn.id)) {
			if (turn.step.kind === "running") {
				this.builder.release();
				await this.builder.pi.abort();
			}
			this.setInitialGenerationStatus("stopped", turn.userId);
			return;
		}
		if (turn.appHost && this.state.appHost !== turn.appHost)
			this.setState({ ...this.state, appHost: turn.appHost });
		if (!stored) await this.appendMessage(input);
		if (turn.step.kind === "running") {
			const { phase, afterEntryId } = turn.step;
			const id = turn.id + "." + phase;
			const settled = await this.builder.settledReply(id, afterEntryId, turn.generationId);
			if (settled) {
				if (settled.reply.parts.length && !(await this.history.getMessage(id)))
					await this.appendMessage(withTurnDuration(settled.reply, turn.startedAt));
				if (settled.submission.status === "unanswered") throw new Error(settled.submission.reason);
				if (phase !== "interview") {
					const recovered = await this.builder.recoveredBuild(id, (revision) =>
						this.revisionStamp(id, revision),
					);
					signal.throwIfAborted();
					const metrics = new TurnMetrics({
						turnId: turn.requestId,
						kind: phase,
						model: BUILDER_MODEL_ID,
						startedAt: turn.startedAt,
						resumed: true,
						stepCap: BUILD_STEP_CAP,
					});
					metrics.modelFinished("stop");
					const text =
						settled.reply.parts.filter((part) => part.type === "text").at(-1)?.text ?? "";
					return this.finishBuild(turn, phase, {
						...recovered,
						record: metrics.finish("finished")!,
						text,
					});
				}
			}
		}
		if (this.state.interruptedChange) throw new Error("Review the interrupted change.");
		await this.chatAdmission.run(() => this.registerProjectForCurrentOwner());
		signal.throwIfAborted();
		const generation = this.ensureInitialGeneration();
		if (generation && generation.status !== "ready") {
			turn.generationId = generation.id;
			if (generation.status === "failed" || generation.status === "stopped") {
				this.setState({
					...this.state,
					initialGeneration: { id: generation.id, status: "preparing" },
					provisionError: undefined,
				});
			}
		}
		const setup = this.provisionPromise ?? (!this.state.siteReady ? this.startSetup() : undefined);
		const interview =
			turn.step.kind === "running"
				? turn.step.phase === "interview"
				: turn.step.kind === "queued" &&
					turn.userId === turn.generationId &&
					!this.state.buildStarted;
		if (interview) {
			const result = await this.runPhase(turn, "interview", userContent(input), signal);
			this.recordTurnMetrics(result.record);
			if (result.reply.awaitingQuestionnaire || findPendingQuestionnaire(this.messages)) {
				this.setInitialGenerationStatus("awaiting_answers");
				return;
			}
			this.inbox.update(turn, { kind: "setup" });
		}
		this.markMilestone("buildEligible");
		const phase = turn.generationId ? "initial-build" : "follow-up";
		const provision = setup ?? this.provisionSite(this.recoveryHostname(), signal);
		this.activeProvisionPromise = provision;
		const provisioned = provision.finally(() => {
			if (this.activeProvisionPromise === provision) this.activeProvisionPromise = null;
		});
		let gate: SiteGate;
		const modelCanStart =
			phase === "follow-up"
				? this.state.siteReady && this.cmsTools().length && this.readSecret("templateGuidance")
				: !this.state.siteReady &&
					setup &&
					(await abortableWait(this.scaffoldReady ?? Promise.resolve(false), signal));
		if (modelCanStart) {
			// Thinking needs no site: the model starts now, and its tools wait for it.
			const readiness = (async (): Promise<SiteReadiness> => {
				try {
					const site = await provisioned;
					if (!site.ready) return { ready: false, error: site.error ?? "Site setup failed." };
					await this.connectCms();
					return { ready: true };
				} catch (error) {
					return { ready: false, error: error instanceof Error ? error.message : String(error) };
				} finally {
					// A stopped turn's restore goes on, and its status with it.
					if (!this.recoveryPromise) this.sendStatus("");
				}
			})();
			this.ctx.waitUntil(readiness);
			gate = new SiteGate(readiness, setup ? NOT_SET_UP : NOT_RESTORED);
		} else {
			const site = await provisioned;
			signal.throwIfAborted();
			if (!site.ready) throw new Error(site.error ?? "Site setup failed.");
			await abortableWait(this.connectCms(), signal);
			this.sendStatus("");
			gate = new SiteGate(Promise.resolve({ ready: true }));
		}
		this.siteGate = gate;
		if (phase === "initial-build") {
			this.setInitialGenerationStatus("building");
			this.setState({ ...this.state, buildStarted: true, initialBuildInFlight: true });
			this.markMilestone("buildStarting");
		}
		const opening =
			turn.step.kind === "setup" ||
			(turn.userId === turn.generationId && turn.step.kind === "running");
		const picks = opening ? undefined : readPicks(input.metadata);
		const said = input.parts.map((part) => (part.type === "text" ? part.text : "")).join(" ");
		const changes =
			phase === "follow-up" ? new ChangeLog(this.ctx.storage.sql, turn.id, said) : undefined;
		const briefs = [picks && picksBrief(picks), changes?.brief()].filter(
			(text) => text !== undefined,
		);
		const content = opening
			? "Build the site from the opening brief."
			: [...userContent(input), ...briefs.map((text) => ({ type: "text" as const, text }))];
		const result = await this.runPhase(turn, phase, content, signal, gate, { picks, changes });
		changes?.finished();
		return this.finishBuild(turn, phase, {
			...result,
			text: result.result.text ?? "",
			refused: gate.refused,
		});
	}

	/** Connections the agent restored on start can have failed while the site was down. */
	private async connectCms(): Promise<void> {
		await this.mcp.waitForConnections({ timeout: 20000 });
		const token = this.getApiToken();
		if (this.getMcpServers().tools.length || !token || !this.state.previewUrl) return;
		await this.connectMcp(this.state.previewUrl, token);
	}

	private async finishBuild(
		turn: Turn,
		phase: "initial-build" | "follow-up",
		{
			record,
			certified,
			shotId,
			steps,
			toolNames,
			changed,
			text,
			refused,
		}: {
			record: TurnMetricsRecord;
			certified: boolean;
			shotId?: string;
			steps?: BuildStepLike[];
			toolNames: string[];
			changed: boolean;
			text: string;
			/** Why the site refused this turn's tools: the turn fails as one that found no site. */
			refused?: string;
		},
	) {
		const requiresProof = phase === "initial-build" || changed;
		const error = refused
			? friendlyTurnError(refused)
			: requiresProof && !certified
				? "The site could not be verified. Check the preview and retry the build."
				: undefined;
		if (changed) this.dropSuggestions();
		if (certified) {
			// A finished site is never replaced by a blank one, saved or not.
			this.deleteSecret(UNSAVED_SETUP);
			// Whatever tools had added to a site lost on the way, the finished one has.
			if (this.readSecret(SITE_RESET)?.startsWith("agent")) this.deleteSecret(SITE_RESET);
			this.markMilestone("complete");
			this.setInitialGenerationStatus("ready", undefined, shotId);
			this.ctx.waitUntil(this.refreshSuggestions(text, toolNames));
		}
		if (error) {
			record.outcome = "error";
			record.error = error;
		}
		if (phase === "initial-build") {
			if (steps) {
				const benchmark = summarizeInitialBuildBenchmark(this.state.milestones ?? {}, steps);
				this.setState({ ...this.state, initialBuildBenchmark: benchmark });
				this.logInitialBuildBenchmark(benchmark, error ? "failed" : "completed");
			}
			if (error) this.setInitialGenerationStatus("failed");
		}
		this.inbox.update(turn, { kind: "saving", record, error });
		await this.finishSave(record);
		return error;
	}

	private async revisionStamp(id: string, revision: number, intent?: "write") {
		if (this.state.interruptedChange) return null;
		const sandbox = this.env.Sandbox.getByName(this.name);
		const external =
			intent === "write"
				? await sandbox.getPreviewGeneration()
				: await sandbox.getAuthoringRevision();
		return JSON.stringify([id, this.readSecret("checkout"), external, revision]);
	}

	private async finishSave(record: TurnMetricsRecord) {
		const start = Date.now();
		const failure = await this.backupSite({
			skipIfUnchanged: canReuseFinalSnapshotForTurn(record),
		});
		record.finalSaveMs = Date.now() - start;
		record.wallMs = Date.now() - record.startedAt;
		if (failure) record.error = "Session backup failed: " + failure;
		this.recordTurnMetrics(record);
	}

	private async runPhase(
		turn: Turn,
		phase: Phase,
		input: Parameters<BuilderHarness["run"]>[0],
		signal: AbortSignal,
		gate?: SiteGate,
		{ picks, changes }: { picks?: PagePicks; changes?: ChangeLog } = {},
	) {
		const resuming = turn.step.kind === "running";
		const id = turn.id + "." + phase;
		const metrics = new TurnMetrics({
			turnId: turn.requestId,
			kind: phase,
			model: BUILDER_MODEL_ID,
			resumed: resuming,
			stepCap: phase === "interview" ? 2 : BUILD_STEP_CAP,
		});
		const convergence = new BuildConvergence(signal);
		if (phase !== "interview") this.activeBuild = convergence;
		const config =
			phase === "interview"
				? {
						instructions: buildInterviewPrompt(),
						tools: { ask_questions: createAskQuestionsTool() },
					}
				: await this.buildActions(metrics, convergence, signal, phase === "initial-build", {
						picks,
						changes,
					});
		const cursor =
			turn.step.kind === "running"
				? turn.step.afterEntryId
				: ((await this.builder.pi.session().entries({}, 1)).items[0]?.id ?? 0);
		signal.throwIfAborted();
		this.inbox.update(turn, { kind: "running", phase, afterEntryId: cursor });
		let committed: UIMessage | undefined;
		try {
			const result = await this.builder.run(
				input,
				{
					...config,
					id,
					phase,
					metrics,
					convergence,
					changes,
					signal,
					generationId: turn.generationId,
					enter: async (signal) => {
						await gate?.enter(signal);
						if (gate && this.readSecret(UNSAVED_SETUP) === "untouched")
							this.writeSecret(UNSAVED_SETUP, "used");
					},
					opened: async () => !gate || gate.opened(),
					revision: async (intent) => {
						if (
							phase === "interview" ||
							this.state.interruptedChange ||
							this.inbox.cancelled(turn.id)
						)
							return null;
						const observation = convergence.beginObservation();
						if (!observation) return null;
						const stamp = await this.revisionStamp(id, observation.revision, intent);
						if (!convergence.isObservationCurrent(observation)) return null;
						return stamp;
					},
					interrupted: () => Boolean(this.state.interruptedChange),
					restoreNotice: () => (this.restoreUnreported ? RESTORED : undefined),
					observe: (_name, output) => this.noteToolCallReported({ success: true, output }),
					checking: (checked) => {
						this.touchBuildActivity();
						if (phase === "initial-build")
							this.setInitialGenerationStatus(checked ? "checking" : "building");
					},

					capture: (signal) => this.capturePreview(signal, viewOfPicks(picks)),
					planningContext: () => this.userText(),
					emit: (message, saved) => {
						committed = saved;
						if (!message.parts.length && !this.visible) return;
						if (this.visible?.id !== message.id) this.updateChat([message]);
						else {
							const patch = createBuilderReplyUpdate(this.visible, message);
							if (patch) this.broadcast(JSON.stringify(patch));
						}
						this.visible = message;
					},
				},
				cursor,
				resuming,
			);
			await convergence.waitForIdle();
			committed = result.reply.committed;
			if (committed.parts.length)
				await this.appendMessage(
					withTurnDuration(
						result.result.status === "done" ? committed : finishInterruptedReply(committed),
						turn.startedAt,
					),
				);
			else if (this.visible) this.updateChat([], { removeMessageId: this.visible.id });
			committed = undefined;
			this.visible = undefined;
			signal.throwIfAborted();
			if (result.result.status !== "done") throw new Error(result.result.reason);
			metrics.modelFinished("stop");
			const record = metrics.finish("finished")!;
			return {
				...result,
				record,
				changed: convergence.currentRevision() > 0 || this.builder.actions.changed(id),
			};
		} catch (error) {
			await convergence.waitForIdle();
			if (committed?.parts.length) {
				await this.appendMessage(
					withTurnDuration(finishInterruptedReply(committed), turn.startedAt),
				);
				this.visible = undefined;
			}
			this.recordTurnMetrics(metrics.finish(signal.aborted ? "stopped" : "error", { error }));
			throw error;
		} finally {
			this.builder.release();
		}
	}

	/** The live MCP tools, or while there are none, those pinned from the last connection. */
	private cmsTools(): readonly CmsTool[] {
		const live = this.getMcpServers().tools;
		if (live.length) return live;
		const pinned = this.readSecret("mcpTools");
		if (!pinned) return [];
		return (JSON.parse(pinned) as Omit<CmsTool, "serverId">[]).map((t) => ({ ...t, serverId: "" }));
	}

	private createCmsClient() {
		return createCmsClient({
			listTools: () => this.cmsTools(),
			callTool: (request, signal, dispatched) =>
				this.mcpCallQueue.run(async () => {
					await this.preview.waitForRender(signal);
					// This server may be that of a lost site, or of one the model does not know was
					// replaced: the call waits or is refused there as the sandbox tools are.
					if (this.recoveryPromise || this.restoreUnreported || this.setupIsRepeating())
						await this.toolSandboxOps(signal).exec("true");
					signal?.throwIfAborted();
					// Each connection has a new server id, and pinned tools have none.
					const live = this.getMcpServers().tools.find((tool) => tool.name === request.name);
					if (!live) throw new Error(`${request.name} is reconnecting. Try again shortly.`);
					dispatched();
					return this.mcp.callTool({ ...request, serverId: live.serverId });
				}),
			waitForDevServer: (signal) => this.waitForDevServer(signal, this.toolSandboxOps(signal)),
			log: (text) => this.sendConsole(text),
			onUncertainWrite: (name) => this.interrupted(name),
			onWriteSent: () => this.builder.actions.noteWriteSent(),
			onReconciledWrite: (name) => {
				if (this.state.interruptedChange === name)
					this.setState({ ...this.state, interruptedChange: undefined });
			},
		});
	}

	/** Everything the user has written in this project, oldest first. */
	private userText(): string {
		return this.messages
			.filter((m) => m.role === "user")
			.map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join(" "))
			.join("\n")
			.slice(0, 12000);
	}

	private async buildActions(
		metrics: TurnMetrics,
		convergence: BuildConvergence,
		buildAbortSignal: AbortSignal,
		tracksInitialBuild: boolean,
		{ picks, changes }: { picks?: PagePicks; changes?: ChangeLog },
	) {
		const live = this.getMcpServers().tools;
		if (live.length) {
			// The next turn can define its CMS tools before its site has reconnected.
			const pinned = JSON.stringify(
				live.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
			);
			if (this.readSecret("mcpTools") !== pinned) this.writeSecret("mcpTools", pinned);
		}
		const cms = this.createCmsClient();
		const imageSources = imageSourcesFrom(this.messages);
		// Read at each call: a first build's tools are made before setup has its token.
		const apiToken = () => this.getApiToken();
		const brief = this.userText();
		const directions = tracksInitialBuild
			? drawDirections(this.name, {
					text: brief,
					photos: Boolean(this.env.UNSPLASH_ACCESS_KEY) && wantsPhotographs(brief),
				})
			: [];
		const sandboxTools = createTools(
			() => this.toolSandboxOps(buildAbortSignal),
			{
				reloadPreview: () =>
					timeSync(metrics, "previewRefresh", () =>
						this.refreshAndReloadPreview(tracksInitialBuild),
					),
				waitForRender: (signal) => this.preview.waitForRender(signal, FIRST_RENDER_WAIT_MS),
				checkpointSite: async () => {
					await timeSync(metrics, "backup", () => this.checkpointSite());
				},
				restartDevServer: () => this.restartDevServer(metrics, buildAbortSignal),
				getRecentRenderErrors: () =>
					[
						...new Set(
							this.devServerErrors
								.filter(({ at }) => at >= Date.now() - 5 * 60_000)
								.map(({ text }) => text),
						),
					].slice(-3),
				offerClone: () => this.offerClone(),
				capturePreview: () => this.capturePreview(buildAbortSignal, viewOfPicks(picks)),
				replacing: changes?.replacing,
				savePreviewThumbnail: (shotId, shot) =>
					this.preview.saveThumbnail(shotId, shot, this.state.initialGeneration?.previewShotId),
				runSandboxRead: (operation) => this.runSandboxRead(operation, buildAbortSignal),
				validateBlockContracts: (sandbox) =>
					validateLiveBlockContracts(cms, sandbox, buildAbortSignal),
				typecheckCache: {
					lastPassed: () => this.readSecret("typecheckedSource"),
					recordPassed: (fingerprint) => this.writeSecret("typecheckedSource", fingerprint),
				},
			},
			{
				convergence,
				abortSignal: buildAbortSignal,
				unsplashAccessKey: this.env.UNSPLASH_ACCESS_KEY,
				imageSources,
				apiToken,
				cmsBaseUrl: () => this.state.previewUrl,
				firstBuild: tracksInitialBuild ? { brief, directions } : undefined,
				previewImagesEnabled: true,
				maxPreviewImages: 3,
			},
		);
		const cmsTools = await createCmsTools({
			cms,
			convergence,
			metrics,
			replacing: changes?.replacing,
			abortSignal: buildAbortSignal,
			sync: {
				refreshPreview: () =>
					timeSync(metrics, "previewRefresh", () => this.refreshAndReloadPreview()),
				checkpoint: async () => {
					await timeSync(metrics, "backup", () => this.checkpointSite());
				},
			},
			runSandboxRead: (operation, signal) => this.runSandboxRead(operation, signal),
			statusLine: () => this.statusLine(),
			createEntryBodyModel: () => this.createTurnModel(metrics, "entry-body"),
			loader: this.env.LOADER,
			scriptsEnabled: this.env.ENABLE_CMS_SCRIPTS === "true",
			unsplashAccessKey: this.env.UNSPLASH_ACCESS_KEY,
			imageSources,
			apiToken,
			cmsBaseUrl: () => this.state.previewUrl,
			availableToolNames: Object.keys(sandboxTools),
			uploadsInProgram: tracksInitialBuild,
			log: (text) => this.sendConsole(text),
		});
		const tools: ToolSet = { ...sandboxTools, ...cmsTools };
		// A first build uploads its photos in the content program, which runs while it writes the pages.
		if (tracksInitialBuild && CMS_SCRIPT_TOOL in tools) delete tools.upload_media;
		const initialScaffoldContext = tracksInitialBuild
			? await this.loadInitialScaffoldContext()
			: undefined;
		const templateGuidance =
			initialScaffoldContext?.templateGuidance ?? (await this.loadTemplateGuidance());
		const instructions = buildBuildPrompt({
			templateGuidance,
			initialScaffoldContext,
			editMode: !tracksInitialBuild,
			cmsScripts: CMS_SCRIPT_TOOL in tools,
			directions,
			brief,
		});
		return {
			tools,
			instructions:
				instructions +
				(tracksInitialBuild
					? "\nFor a complex content model, ask plan_site_schema for a proposal alongside independent reads. Use review_site_preview for a second opinion on a rendered draft before validation. Both specialists are read-only. Verify their findings and make the edits yourself."
					: ""),
		};
	}
}

// workerd does not accept the decorator syntax emitted by this build.
const clientMethods = {
	getCloneInfo: "Mint a read token and return a git clone command for this session's source.",
	getRecentConsole: "Return recent console output so a reloaded client can catch up.",
	getClientRecoveryState: "Return durable chat state after a client action loses its response.",
	getPreviewThumbnail:
		"Return a bounded screenshot thumbnail captured during this project's build.",
	resumePreview: "Wake and restore the saved preview when an existing project is opened.",
	keepSandboxAwake:
		"Keep the site's container from its idle stop while the owner uses the builder.",
	setPreviewPath: "Record the preview route the builder is showing so edits refresh it.",
	refreshPreviewRoute: "Re-render one preview route before the builder reloads it.",
	getPreviewRouteSnapshot: "Report whether a preview route's snapshot reflects the latest change.",
	stopGeneration: "Stop the active generation and wait for accepted mutations to settle.",
	stopInitialGeneration:
		"Stop the unfinished first site generation until the user sends another message.",
	retrySessionSave: "Retry the latest session checkpoint after a terminal save failure.",
	acknowledgeInterruptedChange:
		"Resume editing after the owner has reviewed an interrupted change.",
} satisfies Partial<Record<keyof BuilderAgent, string>>;

for (const name of Object.keys(clientMethods) as Array<keyof typeof clientMethods>) {
	callable({ description: clientMethods[name] })<BuilderAgent, never[], Promise<unknown>>(
		BuilderAgent.prototype[name],
		{
			kind: "method",
			name,
			static: false,
			private: false,
		} as ClassMethodDecoratorContext,
	);
}
