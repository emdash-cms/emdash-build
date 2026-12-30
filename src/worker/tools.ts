/**
 * Sandbox tools for the builder agent.
 *
 * These are the low-level file/shell tools the LLM uses to inspect
 * and customize the scaffolded template. The CMS tools (schema,
 * content, taxonomy) come from the EmDash MCP server and are wired
 * up in agent.ts.
 */

import { tool, type JSONValue } from "ai";
import { z } from "zod";
import {
	BuildConvergence,
	mutationKey,
	PREVIEW_IMAGE_CAPTION,
	type BuildObservation,
	type MutationScope,
} from "./build-convergence.js";
import { ImageSources } from "./image-sources.js";
import { auditPublicSite } from "./public-site-audit.js";
import {
	checkSiteDesign,
	DESIGN_CHECK_PASSED,
	DESIGN_SKILL_PATH,
	formatDesignProblems,
	isDesignSource,
	type DesignCheckInput,
} from "./design-check.js";
import type { Direction } from "./directions.js";
import { checkPageLook, pageLookCommand, parsePageLook } from "./page-look.js";
import { SerialTaskQueue } from "./serial-task-queue.js";

import type { BlockRendererValidationResult } from "./block-renderer-validation.js";
import type { PublicSiteAuditResult } from "./public-site-audit.js";
import { isSandboxInterruption, RESTORED, type SandboxOps } from "./sandbox-ops.js";
import { siteRoutePath } from "./site-dev-routes.js";
import { normalizePreviewPath, previewDocumentPath } from "../shared/preview-navigation.js";

/** Base path for the scaffolded site inside the sandbox */
export const SITE_PATH = "/home/user/site";

/** Validations a build may fail on its page's look before the look is only reported: taste must not cost a user their site. */
const MAX_LOOK_FAILURES = 3;
const VALIDATION_PROBLEMS_LIMIT = 6000;

const READ_FILES_MAX_PATHS = 12;
const READ_FILE_MAX_BYTES = 48 * 1024;
export const READ_FILES_MAX_BYTES = 128 * 1024;
const READ_FILE_TIMEOUT_MS = 5_000;
const READ_FILES_TIMEOUT_MS = 10_000;
const WRITE_FILES_MAX_PATHS = 12;
const WRITE_FILES_MAX_BYTES = 192 * 1024;
const EDIT_FILES_MAX_EDITS = 12;
const EDIT_FILES_MAX_BYTES = 192 * 1024;
const BATCH_READ_EXCLUDED_ROOTS = new Set([".git", ".wrangler", ".astro", "node_modules", "dist"]);
const TYPEGEN_MAX_BYTES = 2 * 1024 * 1024;
/** Generated declarations returned to the model; larger files point at the file itself. */
const TYPE_DECLARATIONS_MAX_CHARS = 60_000;

export interface CanonicalSiteReadPath {
	path: string;
	fullPath: string;
}

export type BatchReadFileResult =
	| { path: string; success: true; content: string }
	| { path: string; success: false; error: string };

export interface BatchReadResult {
	success: boolean;
	files: BatchReadFileResult[];
}

type StreamingReadSandbox = Pick<SandboxOps, "readFileStream">;

interface BatchReadOptions {
	signal?: AbortSignal;
	timeoutSignal?: (timeoutMs: number) => AbortSignal;
}

interface InternalReadSuccess {
	path: string;
	success: true;
	content: string;
	bytes: number;
}

type InternalReadResult = InternalReadSuccess | Extract<BatchReadFileResult, { success: false }>;

/** Canonicalize one site-relative source path without treating `\\` as `/`. */
export function canonicalizeSiteReadPath(input: string): CanonicalSiteReadPath {
	if (!input || input.includes("\0")) throw new Error("Path must be a non-empty relative path.");
	if (input.startsWith("/")) throw new Error("Absolute paths are not allowed.");

	const segments: string[] = [];
	for (const segment of input.split("/")) {
		if (!segment || segment === ".") continue;
		if (segment === "..") {
			if (segments.length === 0) throw new Error("Path must stay inside the site root.");
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	if (segments.length === 0) throw new Error("Path must name a file inside the site root.");

	const path = segments.join("/");
	const fullPath = `${SITE_PATH}/${path}`;
	if (!fullPath.startsWith(`${SITE_PATH}/`)) {
		throw new Error("Path must stay inside the site root.");
	}
	return { path, fullPath };
}

/** True when `search` occurs more than once, counting overlaps, so ambiguous targets are rejected. */
function hasSecondMatch(content: string, first: number, search: string): boolean {
	return content.indexOf(search, first + 1) !== -1;
}

/** `readFile` throws this SDK error when a write destination is new. */
function isSandboxFileNotFound(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
	return (
		candidate.name === "FileNotFoundError" ||
		candidate.code === "FILE_NOT_FOUND" ||
		(typeof candidate.message === "string" &&
			candidate.message.startsWith("FileNotFoundError: File not found: "))
	);
}

/** Runtime env files (`.dev.vars`, `.dev.vars.<env>`); builder-managed and possibly secret. */
function isDevVarsPath(path: string): boolean {
	const root = path.split("/", 1)[0] ?? "";
	return root === ".dev.vars" || root.startsWith(".dev.vars.");
}

function isBatchReadExcluded(path: string): boolean {
	return BATCH_READ_EXCLUDED_ROOTS.has(path.split("/", 1)[0] ?? "") || isDevVarsPath(path);
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
	const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (active.length === 0) return undefined;
	if (active.length === 1) return active[0];
	return AbortSignal.any(active);
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("Read was stopped or timed out."));
	return new Promise<T>((resolve, reject) => {
		const cleanup = () => signal.removeEventListener("abort", onAbort);
		const onAbort = () => {
			cleanup();
			reject(new Error("Read was stopped or timed out."));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				cleanup();
				resolve(value);
			},
			(error) => {
				cleanup();
				reject(error);
			},
		);
	});
}

function cancelStream(stream: ReadableStream<Uint8Array> | undefined): void {
	if (!stream) return;
	try {
		void stream.cancel().catch(() => {});
	} catch {
		// Best-effort cleanup for a transport-owned stream that closed concurrently.
	}
}

async function openReadStream(
	sandbox: StreamingReadSandbox,
	fullPath: string,
	signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
	if (signal?.aborted) throw new Error("Read was stopped or timed out.");
	let requestFinished = false;
	const open = Promise.resolve().then(() => sandbox.readFileStream(fullPath));
	const observed = open.then((stream) => {
		if (requestFinished) cancelStream(stream);
		return stream;
	});

	try {
		return await abortable(observed, signal);
	} finally {
		requestFinished = true;
	}
}

async function readOneTextFile(
	sandbox: StreamingReadSandbox,
	path: CanonicalSiteReadPath,
	signal?: AbortSignal,
): Promise<InternalReadResult> {
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		const source = await openReadStream(sandbox, path.fullPath, signal);
		const stream = signal
			? source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })
			: source;
		reader = stream.getReader();
		let bytes = 0;
		const parts: Uint8Array[] = [];

		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			const part = chunk.value;
			bytes += part.byteLength;
			if (bytes > READ_FILE_MAX_BYTES) throw new Error("File exceeds the 48 KiB limit.");
			if (part.includes(0)) throw new Error("File contains NUL bytes.");
			parts.push(part);
		}
		const sourceBytes = new Uint8Array(bytes);
		let offset = 0;
		for (const part of parts) {
			sourceBytes.set(part, offset);
			offset += part.byteLength;
		}
		let content: string;
		try {
			content = new TextDecoder("utf-8", { fatal: true }).decode(sourceBytes);
		} catch {
			throw new Error("File is binary or is not valid UTF-8 text.");
		}
		return { path: path.path, success: true, content, bytes };
	} catch (error) {
		await reader?.cancel().catch(() => {});
		if (isSandboxInterruption(error)) throw error;
		return {
			path: path.path,
			success: false,
			error: error instanceof Error ? error.message : "Could not read file.",
		};
	}
}

function invalidBatch(paths: readonly string[], error: unknown): BatchReadResult {
	const message = error instanceof Error ? error.message : "Invalid file batch.";
	return {
		success: false,
		files: paths.map((path) => ({ path, success: false as const, error: message })),
	};
}

/** Read one validated source batch concurrently, then apply the aggregate bound in input order. */
export async function readFilesFromSandbox(
	sandbox: StreamingReadSandbox,
	paths: readonly string[],
	options: BatchReadOptions,
): Promise<BatchReadResult> {
	if (paths.length < 1 || paths.length > READ_FILES_MAX_PATHS) {
		return invalidBatch(paths, new Error("Provide between 1 and 12 file paths."));
	}

	let canonical: CanonicalSiteReadPath[];
	try {
		canonical = paths.map(canonicalizeSiteReadPath);
		const seen = new Set<string>();
		for (const file of canonical) {
			if (isBatchReadExcluded(file.path)) {
				throw new Error(`Batch reads exclude runtime path: ${file.path}`);
			}
			if (seen.has(file.path)) throw new Error(`Duplicate file path: ${file.path}`);
			seen.add(file.path);
		}
	} catch (error) {
		return invalidBatch(paths, error);
	}

	if (options.signal?.aborted) {
		return invalidBatch(paths, new Error("Read was stopped before it started."));
	}
	const timeoutSignal = options.timeoutSignal ?? ((timeoutMs) => AbortSignal.timeout(timeoutMs));
	const batchSignal = combineSignals([options.signal, timeoutSignal(READ_FILES_TIMEOUT_MS)]);
	const results = await Promise.all(
		canonical.map((path) =>
			readOneTextFile(
				sandbox,
				path,
				combineSignals([batchSignal, timeoutSignal(READ_FILE_TIMEOUT_MS)]),
			),
		),
	);

	let totalBytes = 0;
	const files = results.map((result): BatchReadFileResult => {
		if (!result.success) return result;
		if (totalBytes + result.bytes > READ_FILES_MAX_BYTES) {
			return {
				path: result.path,
				success: false,
				error: "File would exceed the 128 KiB batch content limit.",
			};
		}
		totalBytes += result.bytes;
		return { path: result.path, success: true, content: result.content };
	});
	return { success: files.some((file) => file.success), files };
}

/**
 * Builder-managed files the model must not change: runtime wiring, bindings,
 * secrets, and the scaffold guidance that is loaded into the system prompt.
 */
const PROTECTED_SITE_FILES = [
	"src/worker.ts",
	"src/live.config.ts",
	"wrangler.jsonc",
	".dev.vars",
	"AGENTS.md",
	// Its presence turns on the design check, so the model must not remove it.
	DESIGN_SKILL_PATH,
] as const;

/** `path` must already be canonical (see canonicalizeSiteReadPath). */
function isProtectedSitePath(path: string): boolean {
	return (
		(PROTECTED_SITE_FILES as readonly string[]).includes(path) || path.startsWith(".dev.vars.")
	);
}

function protectedFileError(path: string): string {
	return `${path} is protected because EmDash Build manages it. Change public site code in src/pages, src/layouts, src/components, or src/styles instead.`;
}

const PROTECTED_FILE_NOTICE = "emdash-build-guard: ";

/**
 * Wrap a shell command (run from the site root) so protected site files
 * survive it: copy them aside first, then restore any the command changed
 * or deleted and report each on stderr, also when the command is stopped.
 * The command's exit status is kept. It must be one simple command, run in
 * the background in its own process group. The guard is the whole command,
 * not a subshell, so whoever waits for it waits for the restore.
 *
 * This catches accidental edits, not a determined model: it shares the
 * command's permissions, and background processes can outlive it. The
 * prompt-bearing AGENTS.md is therefore pinned by the agent, not re-read.
 * `.dev.vars.*` variants are refused by the file tools only.
 */
export function guardProtectedFiles(command: string): string {
	const files = PROTECTED_SITE_FILES.map(shellQuote).join(" ");
	const notice = (message: string) => `echo "${PROTECTED_FILE_NOTICE}${message}" >&2`;
	const restore =
		`rm -rf "$f.emdash-restore" && cp "$guard/$f" "$f.emdash-restore" && mv -f "$f.emdash-restore" "$f" && ` +
		notice("restored protected file $f");
	const steps = [
		'guard=$(mktemp -d "${TMPDIR:-/tmp}/emdash-guard.XXXXXX") || exit 1',
		"backed=",
		`for f in ${files}; do if [ -f "$f" ]; then { mkdir -p "$guard/$(dirname "$f")" && cp "$f" "$guard/$f" && backed="$backed $f"; } || ${notice("could not back up protected file $f")}; fi; done`,
		// The command runs in its own process group (job control), so on a TERM
		// (Stop, or the deadline) the guard can stop all of it, KILLing what
		// ignores the TERM after a second, and still restore before the runtime's
		// own KILL ends the guard.
		// The trap comes first, so a TERM just as the command starts still stops it.
		`trap 'trap "" TERM; if [ -n "\${inner:-}" ]; then kill -TERM -- "-$inner" 2>/dev/null; n=0; while kill -0 -- "-$inner" 2>/dev/null && [ "$n" -lt 10 ]; do sleep 0.1; n=$((n + 1)); done; kill -KILL -- "-$inner" 2>/dev/null; fi' TERM`,
		"set -m",
		// Steps join with "; ", which may not follow "&".
		`${command} & inner=$!`,
		"set +m",
		'wait "$inner"; rc=$?',
		// Word splitting over $backed is safe: protected paths contain no spaces.
		`for f in $backed; do if [ ! -f "$guard/$f" ]; then ${notice("could not check protected file $f: its backup was removed")}; elif ! cmp -s "$guard/$f" "$f"; then { if [ -L "$f" ]; then rm -f "$f"; elif [ -d "$f" ]; then rm -rf "$f"; fi; mkdir -p "$(dirname "$f")" && ${restore}; } || ${notice("could not restore protected file $f")}; fi; done`,
		'rm -rf "$guard"',
		"exit $rc",
	];
	return `{ ${steps.join("; ")}; }`;
}

/** How long the model's shell commands may run, so a hung one cannot block later tools. */
export const MODEL_COMMAND_TIMEOUT_MS = 12_000;
/**
 * How long one may run when it changes the site's packages: pnpm resolves the
 * whole tree again and downloads what is new, about 10 s for a small package.
 */
export const PACKAGE_COMMAND_TIMEOUT_MS = 60_000;
/** pnpm or npx with one of these verbs, after any options or a tool's name (`pnpm astro add`). */
const PACKAGE_COMMAND =
	/\b(?:pnpm|npx)\s(?:(?:[^;&|\n]|\\\n)*\s)?(?:add|install|i|ci|remove|rm|uninstall|un|update|upgrade|up|dedupe|rebuild|approve-builds)(?![\w:.-])/;

export function modelCommandTimeout(command: string): number {
	return PACKAGE_COMMAND.test(command) ? PACKAGE_COMMAND_TIMEOUT_MS : MODEL_COMMAND_TIMEOUT_MS;
}

/**
 * The model's shell command as the exec tool runs it: in a login shell, with
 * protected files guarded. At the runtime's deadline, as on Stop, the guard
 * stops the command and restores files.
 */
export function modelCommand(command: string): string {
	return guardProtectedFiles(`bash -lc ${shellQuote(command)}`);
}

/**
 * Guard notices from a guarded command's stderr, e.g. "restored protected file
 * AGENTS.md". A notice may follow command output that lacked a final newline.
 */
function protectedFileNotices(stderr: string): string[] {
	return stderr.split("\n").flatMap((line) => {
		const start = line.indexOf(PROTECTED_FILE_NOTICE);
		return start === -1 ? [] : [line.slice(start + PROTECTED_FILE_NOTICE.length)];
	});
}

/** Quote one argument for a POSIX shell command. */
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Map over `items` running at most `limit` calls of `fn` concurrently,
 * preserving input order in the returned array. Used to bound the load we put
 * on the single shared dev server (media uploads, etc.) -- unbounded
 * `Promise.all` hammers the media/D1 endpoint and trips the Vite SSR reload.
 */
export async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const width = Math.max(1, Math.min(limit, items.length));
	const workers = Array.from({ length: width }, async () => {
		while (true) {
			const i = next++;
			if (i >= items.length) break;
			results[i] = await fn(items[i]!, i);
		}
	});
	await Promise.all(workers);
	return results;
}

/** Result of a temporary-account deploy. */
export interface DeployResult {
	success: boolean;
	liveUrl?: string;
	claimUrl?: string;
	error?: string;
}

/**
 * Cloudflare temporary preview accounts (`wrangler deploy --temporary`)
 * support only a limited set of products. EmDash's Cloudflare template binds
 * R2 (`MEDIA`) and a Worker Loader (`LOADER`) and registers a cron trigger,
 * none of which a temporary account can provision. These helpers produce a
 * stripped, temp-account-safe build so the agent can deploy a working live
 * preview (pages + D1 content) without media uploads, sandboxed plugins, or
 * scheduled publishing. They are pure so they can be unit-tested.
 */

/**
 * Builder-owned Worker entry for every managed site. Development setup/reset
 * stays reachable from the container loopback for provisioning, but the public
 * preview origin cannot mint the Builder's full-scope PAT or reset the CMS.
 */
export const CANONICAL_WORKER_TS = `import handler, { createScheduledHandler, PluginBridge } from "@emdash-cms/cloudflare/worker";

export { PluginBridge };

const localOnlyDevRoutes = new Set([
	"/_emdash/api/setup/dev-bypass",
	"/_emdash/api/setup/dev-reset",
	// EmDash 1.3+: the dev server runs scheduled maintenance through this route.
	"/_emdash/api/dev/scheduled-tasks",
	// What that maintenance published, which the builder reads to refresh its preview.
	"/_emdash-build/scheduled-publishes",
]);
// Counted here: EmDash's own maintenance route does not say what it published.
// Kept on globalThis, which outlives the dev server's reloads of this module.
const scheduledPublishes = ((
	globalThis as { emdashBuildScheduledPublishes?: { boot: string; published: number } }
).emdashBuildScheduledPublishes ??= { boot: "", published: 0 });
const fetchHandler = handler.fetch;
if (!fetchHandler) throw new Error("The EmDash Worker handler is missing fetch().");

const loopbackHosts = new Set(["localhost", "127.0.0.1"]);

/**
 * Whether a request comes from inside the container. The preview sends public
 * traffic to localhost too, so the public host shows only in X-Forwarded-Host.
 */
function isLoopbackRequest(request: Request, url: URL): boolean {
	if (!loopbackHosts.has(url.hostname)) return false;
	const forwarded = request.headers.get("X-Forwarded-Host");
	if (!forwarded) return true;
	return forwarded
		.split(",")
		.every((host) => loopbackHosts.has(host.trim().replace(/:\\d+$/, "").toLowerCase()));
}

/**
 * The path Astro routes on, decoded until it stops changing, with \`\\\` read as
 * \`/\`, dot segments resolved and repeated slashes collapsed, so \`//x\` and
 * \`/a/%2e/x\` name the route they reach. Null when the path will not decode.
 */
function routePathOf(url: URL): string | null {
	const parsed = new URL("http://localhost/");
	let path = url.pathname;
	for (let pass = 0; pass < 8; pass++) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(path);
		} catch {
			return null;
		}
		parsed.pathname = decoded;
		const next = parsed.pathname.replace(/\\/{2,}/g, "/");
		if (next === path) return next.length > 1 ? next.replace(/\\/$/, "") : next;
		path = next;
	}
	return null;
}

/**
 * Whether a path reaches a local-only route. Astro's dev server also routes
 * \`<route>.html\` and \`<route>/index.html\` to a route, so any path that begins
 * with one counts, in any letter case.
 */
function isLocalOnlyDevRoute(routePath: string): boolean {
	const path = routePath.toLowerCase();
	return [...localOnlyDevRoutes].some((route) => path.startsWith(route));
}

export default {
	...handler,
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const routePath = routePathOf(url);
		if (routePath === null) return new Response("Bad request", { status: 400 });
		if (isLocalOnlyDevRoute(routePath) && !isLoopbackRequest(request, url)) {
			return new Response("Not found", { status: 404 });
		}
		if (routePath === "/_emdash-build/scheduled-publishes") {
			// Random values cannot be made at startup, so the first request names this run.
			scheduledPublishes.boot ||= crypto.randomUUID();
			return Response.json(scheduledPublishes, { headers: { "Cache-Control": "no-store" } });
		}
		if (
			routePath === "/_emdash/api/dev/scheduled-tasks" &&
			request.method === "POST" &&
			import.meta.env.DEV
		) {
			// The sweep EmDash's route runs, keeping the count of what it published.
			const { runScheduledTasks } = await import("emdash/middleware");
			const { published } = await runScheduledTasks();
			scheduledPublishes.boot ||= crypto.randomUUID();
			scheduledPublishes.published += published.length;
			return new Response(null, { status: 204 });
		}
		const response = await fetchHandler(request, env, ctx);
		if (!response.headers.get("Content-Type")?.includes("text/html")) return response;
		const headers = new Headers(response.headers);
		headers.delete("X-Frame-Options");
		headers.delete("Content-Security-Policy");
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	},
	scheduled: createScheduledHandler(),
} satisfies ExportedHandler<Env>;
`;

/**
 * Canonical wrangler config written over the template's at site creation. All
 * four templates' wrangler.jsonc are identical bar the name, so we replace it
 * with one known-good config instead of parsing/stripping the template's. It
 * keeps D1 + R2 (so media works in the preview) and drops `worker_loaders` and
 * the cron `triggers`: the sandbox plugin runner is removed at creation, and
 * crons are inert under `astro dev`. `compatibility_date` tracks the templates;
 * bump it if they do.
 */
export const CANONICAL_WRANGLER_JSONC = JSON.stringify(
	{
		$schema: "node_modules/wrangler/config-schema.json",
		name: "emdash-site",
		main: "./src/worker.ts",
		compatibility_date: "2026-02-24",
		compatibility_flags: ["nodejs_compat"],
		d1_databases: [{ binding: "DB", database_name: "emdash-site" }],
		r2_buckets: [{ binding: "MEDIA", bucket_name: "emdash-media" }],
	},
	null,
	2,
);

/**
 * Remove the sandbox plugin runner from an astro.config -- `sandboxRunner`,
 * `sandboxed`, and `marketplace` (only the blog template ships these). The
 * Worker Loader they need isn't provisioned on temp accounts, and a
 * `marketplace` without a `sandboxRunner` fails config load. Regular `plugins`
 * (forms, marketing-blocks) and `storage` are kept. Applied once at creation.
 */
export function stripSandboxFromAstroConfig(src: string): string {
	return src
		.replace(/^[ \t]*sandboxRunner:\s*sandbox\(\),?\s*$\n?/m, "")
		.replace(/^[ \t]*sandboxed:\s*\[[^\]]*\],?\s*$\n?/m, "")
		.replace(/^[ \t]*marketplace:\s*["'][^"']*["'],?\s*$\n?/m, "");
}

/**
 * Remove `storage: r2(...)` from an astro.config. Applied to the deploy build
 * only (R2 isn't on temporary accounts) so the built worker doesn't reference
 * the absent MEDIA binding. The in-builder preview keeps storage.
 */
export function stripStorageFromAstroConfig(src: string): string {
	return src.replace(/^[ \t]*storage:\s*r2\([^)]*\),?\s*$\n?/m, "");
}

/**
 * Drop `r2_buckets` from the (canonical, JSON) wrangler config for the deploy
 * build, so the adapter-generated deploy config has no MEDIA binding the temp
 * account can't provision. Restored after deploy.
 */
export function stripR2FromWrangler(jsonText: string): string {
	const cfg = JSON.parse(jsonText) as Record<string, unknown>;
	delete cfg.r2_buckets;
	return JSON.stringify(cfg, null, 2);
}

/**
 * Tables a deployed copy must not carry, matched by prefix as EmDash's own
 * snapshot export matches them: the dev-bypass admin and its sessions, the
 * session's full-scope PAT, OAuth/device/passkey state, transfer leases and
 * plugin storage, plus the auth tables of older EmDash versions.
 */
const UNDEPLOYED_TABLE_PREFIXES = [
	"_emdash_api_tokens",
	"_emdash_oauth_tokens",
	"_emdash_oauth_clients",
	"_emdash_authorization_codes",
	"_emdash_device_codes",
	"_emdash_rate_limits",
	"_emdash_migrations_lock",
	"_emdash_transfer_",
	"_plugin_",
	"users",
	"sessions",
	"credentials",
	"challenges",
	"auth_challenges",
	"auth_tokens",
	"oauth_accounts",
	"audit_logs",
];

/**
 * Delete everything auth-related from a staged copy's local D1 before its
 * content is exported for a deploy, so none of it reaches the deployed
 * database, not even its history. Options other than `site:` settings go too,
 * as in EmDash's own export: they hold plugin secrets, passkey challenges and
 * setup state. Clearing setup with the users sends whoever claims the deploy
 * through the setup wizard to create their own admin; public pages are not
 * gated on setup, so the site still serves.
 *
 * The deletes run with foreign keys on (sqlite3 leaves them off), so EmDash's
 * cascades and SET NULLs apply, and they fail together if content would still
 * refer to a deleted row: D1 enforces foreign keys and would refuse to load
 * it. It also fails if there is no database.
 */
const SCRUB_EACH_DATABASE = [
	"for db do",
	'deletes=$(sqlite3 -bail "$db" "$0") || exit 1',
	"{ printf '%s\\n' 'PRAGMA foreign_keys=ON;' 'BEGIN;' 'PRAGMA defer_foreign_keys=ON;' \"$deletes\" 'COMMIT;'; } | " +
		'sqlite3 -bail "$db" || exit 1',
	"done",
].join("\n");

export function scrubStagedContentCommand(stagedPath: string): string {
	const tables = UNDEPLOYED_TABLE_PREFIXES.map(
		(prefix) => `substr(name, 1, ${prefix.length}) = '${prefix}'`,
	).join(" OR ");
	const deletes =
		`SELECT 'DELETE FROM "' || replace(name, '"', '""') || '";' FROM sqlite_master ` +
		`WHERE type = 'table' AND (${tables}); ` +
		`SELECT 'DELETE FROM options WHERE substr(name, 1, 5) <> ''site:'';' FROM sqlite_master ` +
		`WHERE type = 'table' AND name = 'options';`;
	const databases = shellQuote(`${stagedPath}/.wrangler/state/v3/d1`);
	return (
		`test -n "$(find ${databases} -type f -name '*.sqlite' -print -quit)" && ` +
		`find ${databases} -type f -name '*.sqlite' -exec sh -c ` +
		`${shellQuote(SCRUB_EACH_DATABASE)} ` +
		`${shellQuote(deletes)} {} +`
	);
}

function viteObjectStart(src: string): number {
	const match = /(?:^|[{,])\s*vite\s*:\s*\{/m.exec(src);
	return match ? match.index + match[0].length - 1 : -1;
}

/**
 * Configure the astro.config SSR dependency optimizer for stable Worker dev.
 *
 * Cloudflare's runner can still be serving an older deps_ssr graph when Vite
 * discovers another dependency and regenerates shared chunks. The resulting
 * "file does not exist" request terminates Astro before port 4321 is ready.
 * Pre-bundle the one CJS dependency EmDash needs, disable further discovery,
 * and tolerate an already-issued request for an older graph while the explicit
 * bundle settles.
 */
function ensureSsrOptimizeDep(src: string, deps: string[], excludedDeps: string[] = []): string {
	let output = src;
	const missing = deps.filter((d) => !output.includes(`"${d}"`));
	const list = missing.map((d) => `"${d}"`).join(", ");
	const missingExcludes = excludedDeps.filter((d) => !output.includes(`"${d}"`));
	// Splice into an existing `optimizeDeps` include array if there is one. Use
	// index walking, not one regex: the marketing template has a comment between
	// `optimizeDeps: {` and `include: [`, which a `\s*`-based pattern misses --
	// the old version then inserted a second `vite` key that silently shadowed
	// the real one. `optimizeDeps` precedes its own `include: [` and the
	// astro-iconset `include: {` (object, not array) comes later.
	let odIdx = output.indexOf("optimizeDeps");
	if (odIdx !== -1) {
		const incIdx = output.indexOf("include:", odIdx);
		const openIdx = incIdx === -1 ? -1 : output.indexOf("[", incIdx);
		if (openIdx !== -1 && missing.length > 0) {
			// Insert before any existing entries (comma-separate if there are any).
			const rest = output.slice(openIdx + 1);
			const sep = /^\s*\]/.test(rest) ? "" : ", ";
			output = `${output.slice(0, openIdx + 1)}${list}${sep}${rest}`;
		}

		odIdx = output.indexOf("optimizeDeps");
		const objectStart = output.indexOf("{", odIdx);
		if (objectStart !== -1) {
			const options = [
				!output.includes("noDiscovery:") ? "noDiscovery: true" : undefined,
				!output.includes("ignoreOutdatedRequests:") ? "ignoreOutdatedRequests: true" : undefined,
				missingExcludes.length > 0
					? `exclude: [${missingExcludes.map((d) => `"${d}"`).join(", ")}]`
					: undefined,
			].filter((option): option is string => option !== undefined);
			if (options.length > 0) {
				output = `${output.slice(0, objectStart + 1)} ${options.join(", ")},${output.slice(objectStart + 1)}`;
			}
		}
		return output;
	}
	const optimizeDeps = `{ noDiscovery: true, ignoreOutdatedRequests: true, exclude: [${missingExcludes.map((d) => `"${d}"`).join(", ")}], include: [${list}] }`;
	const viteObject = viteObjectStart(output);
	if (viteObject !== -1) {
		return `${output.slice(0, viteObject + 1)}\n\t\tssr: { optimizeDeps: ${optimizeDeps} },${output.slice(viteObject + 1)}`;
	}
	return output.replace(
		/defineConfig\(\s*\{/,
		`defineConfig({\n\tvite: { ssr: { optimizeDeps: ${optimizeDeps} } },`,
	);
}

/**
 * Make Vite's HMR client connect back through the public Sandbox preview URL
 * instead of trying the container-local `localhost:4321`. The preview URL is
 * supplied in `.dev.vars` before Astro starts and differs per session.
 */
function ensurePreviewHmr(src: string): string {
	if (src.includes("EMDASH_PREVIEW_URL")) return src;
	const declaration = [
		"const emdashPreviewUrl = process.env.EMDASH_PREVIEW_URL",
		"\t? new URL(process.env.EMDASH_PREVIEW_URL)",
		"\t: undefined;",
		"",
	].join("\n");
	let output = src.replace(
		"export default defineConfig(",
		`${declaration}export default defineConfig(`,
	);
	const objectStart = viteObjectStart(output);
	if (objectStart === -1) return output;
	const hmr = [
		"",
		"\t\tserver: emdashPreviewUrl",
		"\t\t\t? {",
		"\t\t\t\thmr: {",
		'\t\t\t\t\tprotocol: emdashPreviewUrl.protocol === "https:" ? "wss" : "ws",',
		"\t\t\t\t\thost: emdashPreviewUrl.hostname,",
		"\t\t\t\t\tclientPort: Number(",
		'\t\t\t\t\t\temdashPreviewUrl.port || (emdashPreviewUrl.protocol === "https:" ? 443 : 80),',
		"\t\t\t\t\t),",
		"\t\t\t\t},",
		"\t\t\t}",
		"\t\t\t: undefined,",
	].join("\n");
	return `${output.slice(0, objectStart + 1)}${hmr}${output.slice(objectStart + 1)}`;
}

const LEGACY_PREVIEW_URL_DECLARATION = [
	"const emdashPreviewUrl = process.env.EMDASH_PREVIEW_URL",
	"\t? new URL(process.env.EMDASH_PREVIEW_URL)",
	"\t: undefined;",
	"",
].join("\n");

const LEGACY_VITE_ENTRY = [
	"\tvite: {",
	"\t\tserver: emdashPreviewUrl",
	"\t\t\t? {",
	"\t\t\t\thmr: {",
	'\t\t\t\t\tprotocol: emdashPreviewUrl.protocol === "https:" ? "wss" : "ws",',
	"\t\t\t\t\thost: emdashPreviewUrl.hostname,",
	"\t\t\t\t\tclientPort: Number(",
	'\t\t\t\t\t\temdashPreviewUrl.port || (emdashPreviewUrl.protocol === "https:" ? 443 : 80),',
	"\t\t\t\t\t),",
	"\t\t\t\t},",
	"\t\t\t}",
	'\t\t\t: undefined, ssr: { optimizeDeps: { noDiscovery: true, ignoreOutdatedRequests: true, exclude: ["astro/app/manifest"], include: ["emdash > zod"] } } },',
	"",
].join("\n");

function dropLegacyViteEntry(src: string): string {
	if (!src.includes(LEGACY_VITE_ENTRY)) return src;
	return src.replace(LEGACY_VITE_ENTRY, "").replace(LEGACY_PREVIEW_URL_DECLARATION, "");
}

/** Reapply the builder's Vite settings that model-authored config edits must keep. */
export function ensureBuilderViteConfig(
	src: string,
	deps: string[],
	excludedDeps: string[],
): string {
	return ensurePreviewHmr(ensureSsrOptimizeDep(dropLegacyViteEntry(src), deps, excludedDeps));
}

/**
 * Drop the `PluginBridge` Durable Object re-export from the worker entry.
 * With the sandbox runner stripped the built worker never references it, and
 * exporting a DO class without a matching migration would fail `wrangler
 * deploy`.
 */
export function stripWorkerEntry(src: string): string {
	return src.replace(/export\s*{\s*default\s*,\s*PluginBridge\s*}/, "export { default }");
}

/** Told what a change replaces, just before it does: a file's text, or an entry's old values. */
export type Replacing = (at: string, was: unknown) => void;

interface ToolCallbacks {
	/** Kept while the owner may ask for a change back. Edits need none: the call holds the old text. */
	replacing?: Replacing;
	/** Refresh the durable HTML snapshot, then reload the preview iframe. */
	reloadPreview: () => Promise<void>;
	/** Wait for the preview render under way, if any: the dev server holds a page asked for meanwhile. */
	waitForRender?: (signal?: AbortSignal) => Promise<void>;
	/** Persist the site after a successful mutation, before another tool runs. */
	checkpointSite: () => Promise<void>;
	getRecentRenderErrors?: () => string[];
	/** Cleanly restart the dev server (e.g. after installing a dependency). */
	restartDevServer: () => Promise<{ success: boolean; error?: string }>;
	/** Reveal the "Clone locally" panel to the user (mints no secret). */
	offerClone: () => { success: boolean };
	/** Screenshot the live preview inside the Sandbox for visual QA. */
	capturePreview: () => Promise<
		{ ok: true; base64: string; mediaType: string } | { ok: false; error: string }
	>;
	savePreviewThumbnail?: (shotId: string, shot: { base64: string; mediaType: string }) => void;
	runSandboxRead?: <T>(operation: (sandbox: SandboxOps) => Promise<T>) => Promise<T>;
	validateBlockContracts?: (sandbox: SandboxOps) => Promise<BlockRendererValidationResult>;
	/** Fingerprint of the source that last passed `pnpm validate`, kept across turns. */
	typecheckCache?: {
		lastPassed: () => string | undefined;
		recordPassed: (fingerprint: string) => void;
	};
}

interface ToolOptions {
	/** Shared turn-local revision/evidence tracker. */
	convergence?: BuildConvergence;
	/** Cancellation for the build turn, including queued sandbox operations. */
	abortSignal?: AbortSignal;
	unsplashAccessKey?: string;
	/** Stock and random photos this turn may upload; only searched ones when absent. */
	imageSources?: ImageSources;
	/** Full-scope API token for the site's EmDash instance (Worker-side only). Read at call time: a first build's tools exist before setup has made it. */
	apiToken?: () => string | undefined;
	/** Public preview URL of the site (ends with `/`), used to reach the CMS API. Read at call time: a restore can move a quick-tunnel preview. */
	cmsBaseUrl?: () => string | undefined;
	/** Set on a site's first build: what the user asked for, and the direction its page follows. */
	firstBuild?: { brief: string; directions: readonly Direction[] };
	/** Deliver screenshot image bytes to the model for visual QA. */
	previewImagesEnabled?: boolean;
	/** Maximum exploratory screenshot images delivered before final validation. */
	maxPreviewImages?: number;
}

interface UnsplashPhoto {
	id: string;
	width?: number;
	height?: number;
	/** The photo's average colour, as a hex value. */
	color?: string | null;
	description: string | null;
	alt_description: string | null;
	urls: { raw: string; regular: string; small: string };
	user: { name: string; username: string };
	links: { html: string };
}

interface UnsplashSearchResponse {
	results: UnsplashPhoto[];
}

/** Crops `upload_media` can take from an Unsplash photo, in pixels wide enough for a sharp full-width frame. */
const PHOTO_SHAPES = {
	wide: [2400, 1200],
	landscape: [1800, 1200],
	square: [1400, 1400],
	portrait: [1200, 1600],
} as const;
type PhotoShape = keyof typeof PHOTO_SHAPES;

/** The photo's URL with its size and crop set. Images on other hosts are left as they are. */
export function shapedPhotoUrl(url: string, shape: PhotoShape | undefined): string {
	if (!shape) return url;
	try {
		const shaped = new URL(url);
		if (shaped.hostname !== "images.unsplash.com") return url;
		const [width, height] = PHOTO_SHAPES[shape];
		for (const [name, value] of Object.entries({
			w: String(width),
			h: String(height),
			fit: "crop",
			crop: "entropy",
			auto: "format",
			q: "75",
		})) {
			shaped.searchParams.set(name, value);
		}
		return shaped.href;
	} catch {
		return url;
	}
}

function photoOrientation({ width, height }: UnsplashPhoto): PhotoShape | undefined {
	if (!width || !height) return undefined;
	const ratio = width / height;
	return ratio > 1.8 ? "wide" : ratio > 1.15 ? "landscape" : ratio < 0.87 ? "portrait" : "square";
}

type PreviewModelOutput =
	| { type: "text"; value: string }
	| { type: "error-text"; value: string }
	| { type: "json"; value: JSONValue }
	| {
			type: "content";
			value: Array<
				| { type: "text"; text: string }
				| { type: "file"; mediaType: string; data: { type: "data"; data: string } }
			>;
	  };

type FileMutationResult =
	| { success: true; changed: boolean; path: string; message: string }
	| { success: false; changed: boolean; error: string };

type BatchFileMutationResult =
	| {
			success: true;
			changed: boolean;
			files: Array<{ path: string; changed: boolean }>;
			message: string;
	  }
	| { success: false; changed: boolean; error: string };

/**
 * Wait for the dev server to be responsive after a file change. Best-effort:
 * never throws, so it only gates the preview reload and never fails the edit
 * that triggered it. HMR is a brief blip, but an astro.config change triggers a
 * full server restart, so the poll budget is generous and each probe fails fast
 * and a probe that throws while the server is down is treated as "not ready
 * yet" rather than aborting. Probe TCP instead of `/`: local Astro SSR can take
 * several seconds per render even when the listener is healthy.
 */
async function waitForDevServer(sandbox: SandboxOps, retries = 20): Promise<boolean> {
	for (let i = 0; i < retries; i++) {
		try {
			const check = await sandbox.exec("timeout 1 bash -c 'echo > /dev/tcp/127.0.0.1/4321'", {
				timeout: 3000,
			});
			if (check.success) return true;
		} catch (error) {
			if (isSandboxInterruption(error)) throw error;
			// Server is mid-restart (exec/curl timed out); keep polling.
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	return false;
}

/** Files Vite picks up without restarting the managed Astro process. */
function isHotReloadFile(path: string): boolean {
	return /\.(?:astro|css|[cm]?[jt]sx?)$/i.test(path);
}

async function settleHotReload(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 250));
}

async function readResponseTextBounded(response: Response, maximumBytes: number): Promise<string> {
	const declaredLength = Number(response.headers.get("Content-Length"));
	if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
		await response.body?.cancel();
		throw new Error(`Response exceeds ${maximumBytes} bytes.`);
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maximumBytes) {
				await reader.cancel();
				throw new Error(`Response exceeds ${maximumBytes} bytes.`);
			}
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		reader.releaseLock();
	}
}

/** Generated type declarations as returned to the model, bounded for its context. */
export function typeDeclarationsForModel(declarations: string): {
	declarations: string;
	declarationsTruncated?: true;
	note?: string;
} {
	if (declarations.length <= TYPE_DECLARATIONS_MAX_CHARS) return { declarations };
	return {
		declarations: declarations.slice(0, TYPE_DECLARATIONS_MAX_CHARS),
		declarationsTruncated: true,
		note: "The declarations were shortened. Read emdash-env.d.ts for the rest before using names beyond this excerpt.",
	};
}

export async function refreshLiveTypes(
	sandbox: Pick<SandboxOps, "fetchPort" | "exec" | "writeFile">,
	abortSignal?: AbortSignal,
): Promise<{
	success: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
	generatedFile?: string;
	/** The generated declarations, when they came from the live expanded schema. */
	declarations?: string;
}> {
	let response: Response;
	try {
		response = await sandbox.fetchPort(4321, "http://localhost:4321/_emdash/api/typegen", {
			redirect: "manual",
		});
	} catch (error) {
		if (isSandboxInterruption(error)) throw error;
		return {
			success: false,
			exitCode: 1,
			stdout: "",
			stderr: `Live expanded type generation could not reach the dev server: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (response.status === 404) {
		await response.body?.cancel();
		const fallback = await sandbox.exec("pnpm exec emdash types", {
			cwd: SITE_PATH,
			timeout: 60_000,
			signal: abortSignal,
		});
		return {
			success: fallback.success,
			exitCode: fallback.exitCode,
			stdout: fallback.stdout,
			stderr: fallback.stderr,
			...(fallback.success ? { generatedFile: ".emdash/types.ts" } : {}),
		};
	}
	if (!response.ok) {
		let detail = "";
		try {
			detail = await readResponseTextBounded(response, 1000);
		} catch (error) {
			if (isSandboxInterruption(error)) throw error;
			detail = error instanceof Error ? error.message : String(error);
		}
		return {
			success: false,
			exitCode: 1,
			stdout: "",
			stderr: `Live expanded type generation failed with HTTP ${response.status}${detail ? `: ${detail}` : "."}`,
		};
	}
	let types: string;
	try {
		types = await readResponseTextBounded(response, TYPEGEN_MAX_BYTES);
	} catch (error) {
		if (isSandboxInterruption(error)) throw error;
		return {
			success: false,
			exitCode: 1,
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
		};
	}
	if (!types || !types.includes('declare module "emdash"')) {
		return {
			success: false,
			exitCode: 1,
			stdout: "",
			stderr: "Live expanded type generation returned malformed TypeScript.",
		};
	}
	const written = await sandbox.writeFile(`${SITE_PATH}/emdash-env.d.ts`, types);
	if (!written.success) {
		return {
			success: false,
			exitCode: 1,
			stdout: "",
			stderr: "Could not write emdash-env.d.ts.",
		};
	}
	return {
		success: true,
		exitCode: 0,
		stdout: "Generated emdash-env.d.ts from the live expanded schema.",
		stderr: "",
		generatedFile: "emdash-env.d.ts",
		declarations: types,
	};
}

/**
 * A digest of what `pnpm validate` can read: every file in the site except
 * installed dependencies (pinned by the hashed lockfile), build output, git
 * metadata, local CMS state and static assets. Anything else a check might
 * include, such as generated declarations or a root-level module, changes it.
 * Symlinks are followed, so a linked file's content counts, and a file it
 * cannot read fails the digest rather than drop out of it.
 */
export function typecheckInputsFingerprintCommand(): string {
	const skipped = ["node_modules", ".git", "dist", ".astro", ".wrangler", "public"]
		.map((dir) => `-path ./${dir}`)
		.join(" -o ");
	return (
		`set -o pipefail; find -L . \\( ${skipped} \\) -prune -o -type f -print0 | sort -z | xargs -0 -r sha256sum ` +
		"| sha256sum | cut -d ' ' -f 1"
	);
}

/**
 * True once every image in view has loaded or failed, or five seconds after
 * the first check. The viewport is set after the page loads, so responsive
 * images fetch another size, and a screenshot taken at once shows them empty.
 * Images hidden, below the fold or off to the side do not count.
 */
const IN_VIEW_IMAGES_SETTLED =
	"(window.__shotCheckedAt ??= Date.now()) && (Date.now() - window.__shotCheckedAt > 5000 || " +
	"[...document.images].every((image) => image.complete || !image.getClientRects().length || " +
	"image.getBoundingClientRect().top >= innerHeight || image.getBoundingClientRect().left >= innerWidth))";

/** As many pixels as 1024 by 640, whatever the width. */
const SHOT_PIXELS = 1024 * 640;

export interface PreviewView {
	path: string;
	width: number;
}

/** Screenshot a page of the dev server from inside the container, in a session of its own. */
export function previewScreenshotCommand(
	session: string,
	outPath: string,
	view: PreviewView = { path: "/", width: 1024 },
): string {
	const width = Math.min(1280, Math.max(320, Math.round(view.width)));
	const height = Math.min(900, Math.floor(SHOT_PIXELS / width));
	return (
		`AGENT_BROWSER_DEFAULT_TIMEOUT=45000 AGENT_BROWSER_ARGS=--disable-dev-shm-usage agent-browser --session ${session} ` +
		`--allowed-domains localhost,127.0.0.1 ` +
		`batch 'open http://127.0.0.1:4321${shotPath(view.path)}' 'set viewport ${width} ${height}' 'wait --fn "${IN_VIEW_IMAGES_SETTLED}"' ` +
		`'screenshot ${outPath}' 'close'`
	);
}

/**
 * A page's path as the screenshot's shell command can hold it. The browser sent
 * it, and from inside the container EmDash's own routes can reset the site.
 */
function shotPath(path: string): string {
	const page = previewDocumentPath(normalizePreviewPath(path) ?? "/");
	const route = siteRoutePath(new URL(`http://localhost${page}`));
	return !route || route.toLowerCase().startsWith("/_emdash") ? "/" : page.replaceAll("'", "%27");
}

/** Undefined when the digest cannot be computed. */
async function typecheckInputsFingerprint(sandbox: SandboxOps): Promise<string | undefined> {
	try {
		const result = await sandbox.exec(typecheckInputsFingerprintCommand(), {
			cwd: SITE_PATH,
			timeout: 15_000,
		});
		const digest = result.stdout.trim();
		return result.success && /^[0-9a-f]{64}$/.test(digest) ? digest : undefined;
	} catch (error) {
		if (isSandboxInterruption(error)) throw error;
		return undefined;
	}
}

/**
 * Print the source the design check reads as one JSON document: `{"skill":false}`
 * for a site without the site-design skill, so sites created before it are not
 * checked. Files over 256 KiB, and any past 768 KiB in total (the sandbox keeps
 * 1 MiB of output), are left out and listed as skipped.
 */
export function designSourcesCommand(): string {
	const script = `import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
// Mirrors isDesignSource in design-check.ts.
const isSource = (path) => /\.(astro|css|js|mjs|ts)$/.test(path) && !path.endsWith(".d.ts") && path !== "src/worker.ts" && path !== "src/live.config.ts";
const files = [];
const skipped = [];
let total = 0;
const walk = (dir) => {
	let entries;
	try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) walk(path);
		else if (entry.isFile() && isSource(path)) {
			try {
				const size = statSync(path).size;
				if (size > 262144 || total + size > 786432) { skipped.push(path); continue; }
				files.push({ path, text: readFileSync(path, "utf8") });
				total += size;
			} catch {}
		}
	}
};
walk("src");
let config = "";
try { config = readFileSync("astro.config.mjs", "utf8"); } catch {}
process.stdout.write(JSON.stringify({ skill: true, files, skipped, config }));`;
	return `if [ ! -f ${DESIGN_SKILL_PATH} ]; then echo '{"skill":false}'; exit 0; fi\nnode --input-type=module <<'DESIGN_SOURCES'\n${script}\nDESIGN_SOURCES`;
}

type DesignSourcesRead =
	| { skill: false }
	| { skill: true; input: DesignCheckInput; skipped: string[] }
	| { error: string };

/** The site's design source, or why it could not be read. */
async function readDesignSources(
	sandbox: SandboxOps,
	signal?: AbortSignal,
): Promise<DesignSourcesRead> {
	const result = await sandbox.exec(designSourcesCommand(), {
		cwd: SITE_PATH,
		timeout: 15_000,
		signal,
	});
	if (!result.success) {
		return {
			error: (result.stderr || result.stdout).trim().slice(0, 300) || `exit ${result.exitCode}`,
		};
	}
	let parsed: { skill?: unknown; files?: unknown; skipped?: unknown; config?: unknown };
	try {
		parsed = JSON.parse(result.stdout) as typeof parsed;
	} catch {
		return { error: "the site's source list could not be read" };
	}
	if (parsed.skill === false) return { skill: false };
	if (parsed.skill !== true || !Array.isArray(parsed.files)) {
		return { error: "the site's source list could not be read" };
	}
	const files = parsed.files.filter(
		(file): file is { path: string; text: string } =>
			typeof file?.path === "string" && typeof file?.text === "string",
	);
	const skipped = Array.isArray(parsed.skipped)
		? parsed.skipped.filter((path): path is string => typeof path === "string")
		: [];
	return {
		skill: true,
		input: { files, config: typeof parsed.config === "string" ? parsed.config : "" },
		skipped,
	};
}

async function auditSandboxPublicSite(sandbox: SandboxOps): Promise<PublicSiteAuditResult> {
	const fetchPage = (path: string) => {
		const url = new URL(path, "http://localhost:4321");
		return sandbox.fetchPort(4321, url.toString(), {
			headers: { Accept: "text/html" },
			redirect: "manual",
		});
	};
	const first = await auditPublicSite(fetchPage);
	if (
		!first.success &&
		first.issues.length > 0 &&
		first.issues.every((issue) => issue.reason === "truncated-html")
	) {
		return auditPublicSite(fetchPage);
	}
	return first;
}

function formatPublicSiteIssues(audit: PublicSiteAuditResult): string {
	return audit.issues
		.map((issue) => {
			const description =
				issue.reason === "scaffold-placeholder"
					? "still renders the blank-builder placeholder"
					: issue.reason === "missing-block-renderer"
						? `has no renderer for ${issue.detail ?? "a stored block"}`
						: issue.reason === "http-status"
							? `returned HTTP ${issue.status ?? "error"}${issue.detail ? `: ${issue.detail}` : ""}`
							: issue.reason === "request-failed"
								? `could not be loaded${issue.detail ? `: ${issue.detail}` : ""}`
								: issue.reason === "empty-html"
									? "returned an empty HTML document"
									: issue.reason === "truncated-html"
										? "returned a truncated HTML document"
										: issue.reason.replaceAll("-", " ");
			return `- ${issue.path}: ${description}`;
		})
		.join("\n");
}

/** Result of uploading a single image to the CMS. */
type UploadResult =
	| {
			url: string;
			success: true;
			mediaId: string;
			width?: number;
			height?: number;
			fieldValue: { id: string; provider: "local"; alt?: string };
	  }
	| { url: string; success: false; error: string };

/**
 * Download one image and register it as a CMS media item. Runs entirely in the
 * Worker so the API token never enters the sandbox. Always resolves (errors are
 * returned, not thrown) so a batch can report per-image outcomes.
 */
async function uploadOneMedia(
	url: string,
	shape: PhotoShape | undefined,
	filename: string | undefined,
	alt: string | undefined,
	token: string,
	base: string,
	abortSignal?: AbortSignal,
): Promise<UploadResult> {
	let bytes: ArrayBuffer;
	let contentType: string;
	try {
		const imgRes = await fetch(shapedPhotoUrl(url, shape), {
			signal: abortSignal
				? AbortSignal.any([abortSignal, AbortSignal.timeout(15_000)])
				: AbortSignal.timeout(15_000),
		});
		if (!imgRes.ok) {
			return { url, success: false, error: `Could not fetch image: HTTP ${imgRes.status}` };
		}
		contentType = imgRes.headers.get("content-type") ?? "application/octet-stream";
		bytes = await imgRes.arrayBuffer();
	} catch (err) {
		return {
			url,
			success: false,
			error: `Could not fetch image: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	if (abortSignal?.aborted) return { url, success: false, error: "Upload stopped." };
	const safeName = (filename ?? "image").replace(/[^A-Za-z0-9._-]/g, "_");
	const form = new FormData();
	form.append("file", new File([bytes], safeName, { type: contentType }));
	// EmDash 1.2 and later keep it as the media item's alt text; 1.1 ignores the field.
	if (alt) form.append("alt", alt);
	let upRes: Response;
	let text: string;
	try {
		upRes = await fetch(`${base}_emdash/api/media`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: form,
			signal: abortSignal
				? AbortSignal.any([abortSignal, AbortSignal.timeout(20_000)])
				: AbortSignal.timeout(20_000),
		});
		text = await upRes.text();
	} catch (err) {
		return {
			url,
			success: false,
			error: `Upload request failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	if (!upRes.ok) {
		return {
			url,
			success: false,
			error: `Upload failed: HTTP ${upRes.status} ${text.slice(0, 300)}`,
		};
	}
	try {
		const parsed = JSON.parse(text) as {
			item?: { id?: string; width?: number; height?: number };
			data?: { item?: { id?: string; width?: number; height?: number } };
		};
		const item = parsed.item ?? parsed.data?.item;
		const id = item?.id;
		if (!id) {
			return { url, success: false, error: `Unexpected upload response: ${text.slice(0, 300)}` };
		}
		return {
			url,
			success: true,
			mediaId: id,
			width: item?.width,
			height: item?.height,
			fieldValue: { id, provider: "local", ...(alt ? { alt } : {}) },
		};
	} catch {
		return { url, success: false, error: `Could not parse upload response: ${text.slice(0, 300)}` };
	}
}

/**
 * Photo search and media upload. Both run in the Worker, so the Unsplash key
 * and the CMS API token never enter the sandbox. A CMS program builds its own
 * copies against its mutation scope.
 */
export function createMediaTools(options: {
	mutations: MutationScope;
	/** Persist the site after a successful upload. */
	checkpoint: () => Promise<void>;
	abortSignal?: AbortSignal;
	unsplashAccessKey?: string;
	/** Searches add to it; uploads take stock and random photos only from it. */
	imageSources: ImageSources;
	apiToken?: () => string | undefined;
	cmsBaseUrl?: () => string | undefined;
}) {
	const unsourcedImage = options.unsplashAccessKey
		? "Not a photo search_unsplash returned or the user gave. Search for photos instead of writing photo URLs from memory, and do not put this URL in a page or an image field instead: remembered and random-photo URLs show the wrong subject or no longer exist. If the user linked a photo's page, ask them for the image itself. If search fails, design without photography."
		: "Not an image the user gave. There is no photo search in this session, so use images the user supplied, or design without photography; never write a photo URL from memory, and do not put this URL in a page or an image field instead. If the user linked a photo's page, ask them for the image itself.";
	const stockPage =
		"This is a stock photo's web page, not the image, and cannot be uploaded. The user chose this photo: ask them for the image itself rather than using another.";
	const refusal = (url: string) =>
		!URL.canParse(url) && !url.includes(".")
			? "No photo search in this session returned that id. Search again, and pass an `id` from the results."
			: options.imageSources.isLinkedStockPage(url)
				? stockPage
				: unsourcedImage;
	const allowed = (url: string) =>
		(URL.canParse(url) || url.includes(".")) && options.imageSources.allows(url);
	const tools = {
		search_unsplash: tool({
			description:
				"Search Unsplash for photos by keyword. Returns each photo's `id`, description, " +
				"photographer, own shape and average `colour` (use it to choose the " +
				"palette). Search one subject per query: the place, the work, a material, a close-up. " +
				"Pass an `id` to upload_media as `photo`. Always search rather than guessing ids.",
			inputSchema: z.object({
				query: z.string().describe("Search query (e.g. 'iceland landscape')"),
				count: z.number().optional().default(5).describe("Number of results (1-10, default 5)"),
				orientation: z
					.enum(["landscape", "portrait", "squarish"])
					.optional()
					.describe("Only photos of this shape, when the layout already fixes it"),
			}),
			execute: async ({ query, count, orientation }) => {
				options.abortSignal?.throwIfAborted();
				const n = Math.min(Math.max(count, 1), 10);
				const key = options.unsplashAccessKey;
				if (!key) {
					return {
						success: false as const,
						error: "UNSPLASH_ACCESS_KEY is not configured on the worker.",
					};
				}
				const url = new URL("https://api.unsplash.com/search/photos");
				url.searchParams.set("query", query);
				url.searchParams.set("per_page", String(n));
				if (orientation) url.searchParams.set("orientation", orientation);
				const res = await fetch(url, {
					headers: { Authorization: `Client-ID ${key}` },
					signal: options.abortSignal,
				});
				options.imageSources.searchFailed = !res.ok;
				if (!res.ok) {
					return {
						success: false as const,
						error: `Unsplash API error ${res.status}: ${await res.text()}`,
					};
				}
				const data = (await res.json()) as UnsplashSearchResponse;
				const photos = data.results.map((p) => ({
					id: p.id,
					description: p.description ?? p.alt_description ?? "",
					url: `${p.urls.raw}&w=2400&fit=max&auto=format&q=75`,
					thumb: `${p.urls.raw}&w=400&h=300&fit=crop&auto=format`,
					shape: photoOrientation(p),
					colour: p.color ?? undefined,
					photographer: p.user.name,
					photographerUrl: `https://unsplash.com/@${p.user.username}`,
				}));
				options.imageSources.recordSearch({ photos });
				return { success: true as const, query, count: photos.length, photos };
			},
			// The model names a photo by its id; the long addresses would only be retyped.
			toModelOutput: ({ output }) => ({
				type: "json" as const,
				value: (output.success
					? {
							...output,
							photos: output.photos.map(
								({ url: _, thumb: __, photographerUrl: ___, ...photo }) => photo,
							),
						}
					: output) as JSONValue,
			}),
		}),

		upload_media: tool({
			description:
				"Download one or more images, each a `photo` id search_unsplash returned or a `url`, and " +
				"register them as CMS media items. Pass ALL the images you need in a single call via the " +
				"`images` array -- do NOT call this once per image. Image/file fields do NOT accept raw " +
				"URLs: each result includes a `fieldValue` " +
				'({ "id": "<mediaId>", "provider": "local", "alt": "..." }) to put in the entry\'s image ' +
				"field when calling content_create/content_update. Results come back in input order and " +
				"echo each `url` so you can match them to the right entry. Stock, random and placeholder photo " +
				"URLs (Unsplash, Pexels, Pixabay, Picsum, LoremFlickr, placeholder services) upload only when " +
				"search_unsplash returned them or the user gave them; never write a photo URL from memory.",
			inputSchema: z.object({
				images: z
					.array(
						z.object({
							photo: z.string().optional().describe("The `id` of a photo search_unsplash returned"),
							url: z
								.string()
								.optional()
								.describe("Direct image URL to download, for any other image"),
							filename: z
								.string()
								.optional()
								.describe("Filename to store it as, e.g. 'hero.jpg' (default 'image')"),
							alt: z.string().optional().describe("Alt text describing the image"),
							shape: z
								.enum(["wide", "landscape", "square", "portrait"])
								.optional()
								.describe(
									"Crop an Unsplash photo for the frame it fills: wide 2:1 for a full-width band, " +
										"landscape 3:2, square, or portrait 3:4. Leave out to keep the photo's own shape.",
								),
						}),
					)
					.min(1)
					.describe("All images to upload in this call"),
			}),
			execute: async ({ images: requested }) => {
				const token = options.apiToken?.();
				const base = options.cmsBaseUrl?.();
				const images = requested.map(({ photo, ...image }) => ({
					...image,
					url: image.url ?? (photo && options.imageSources.photoUrl(photo)) ?? photo ?? "",
				}));
				if (!token || !base) {
					return {
						success: false as const,
						changed: false as const,
						error: "Media upload is unavailable (no CMS token/URL).",
					};
				}
				// Nothing to upload: leave the site's validation and preview evidence standing.
				if (!images.some((img) => allowed(img.url))) {
					return {
						success: false as const,
						changed: false as const,
						count: images.length,
						uploaded: 0,
						results: images.map((img) => ({
							url: img.url,
							success: false as const,
							error: refusal(img.url),
						})),
					};
				}
				return options.mutations.runMutation(
					async () => {
						// Bounded concurrency (not unbounded Promise.all): each upload
						// writes to D1 + R2 through the single dev server, and hammering
						// the media endpoint trips the Vite SSR reload. A small width
						// overlaps the fetch+upload latency without swamping it. Errors
						// are per-image, not fatal; `mapLimit` preserves input order.
						let uploaded = 0;
						try {
							const results = await mapLimit(images, 2, async (img) => {
								if (options.abortSignal?.aborted) {
									return { url: img.url, success: false as const, error: "Upload stopped." };
								}
								if (!allowed(img.url)) {
									return { url: img.url, success: false as const, error: refusal(img.url) };
								}
								const result = await uploadOneMedia(
									img.url,
									img.shape,
									img.filename,
									img.alt,
									token,
									base,
									options.abortSignal,
								);
								if (result.success) uploaded++;
								return result;
							});
							options.abortSignal?.throwIfAborted();
							for (const [index, result] of results.entries()) {
								const image = images[index]!;
								const identity = image.filename?.trim() || image.alt?.trim() || image.url;
								const failureKey = `media\0${identity}`;
								if (result.success) {
									options.mutations.resolveUnresolvedFailure(failureKey);
								} else if (allowed(image.url)) {
									// A refused URL is not an upload to retry: the model must find a real image first.
									options.mutations.recordUnresolvedFailure({
										key: failureKey,
										toolName: "upload_media",
										error: `${identity}: ${result.error}`,
									});
								}
							}
							return { success: uploaded > 0, count: results.length, uploaded, results };
						} finally {
							if (uploaded > 0) await options.checkpoint();
						}
					},
					{
						key: mutationKey("upload_media", { images }),
						cacheResult: (result) => result.success && result.uploaded === result.count,
					},
				);
			},
		}),
	};
	if (options.unsplashAccessKey) return tools;
	// Every search would fail, so the model is not offered one.
	const { search_unsplash: _, ...withoutSearch } = tools;
	return withoutSearch;
}

/**
 * Creates the tool set, closing over the sandbox instance.
 * Called once per onChatMessage invocation.
 */
export function createTools(
	sandboxSource: SandboxOps | (() => SandboxOps),
	callbacks: ToolCallbacks,
	options: ToolOptions = {},
) {
	const currentSandbox = () =>
		typeof sandboxSource === "function" ? sandboxSource() : sandboxSource;
	const runSandboxRead =
		callbacks.runSandboxRead ??
		(<T>(operation: (sandbox: SandboxOps) => Promise<T>) => operation(currentSandbox()));
	const convergence = options.convergence ?? new BuildConvergence(options.abortSignal);
	// AI SDK 7 converts a tool result for the model once, and hands the same
	// converted message to every later step. Retain each image until then, and
	// release it. The result itself only contains a UUID, so screenshot bytes
	// are never persisted in chat history. The optional callback keeps a
	// bounded copy separately for the details UI.
	const previewShots = new Map<
		string,
		{
			base64: string;
			mediaType: string;
			revision: number;
		}
	>();
	const previewAcknowledgements = new Set<string>();
	let exploratoryPreviewImagesDelivered = 0;
	const readFilesQueue = new SerialTaskQueue();
	const validationQueue = new SerialTaskQueue();
	const previewQueue = new SerialTaskQueue();
	/** Screenshot the observed revision and keep it for delivery to the model. */
	const capturePreviewShot = async (
		observation: BuildObservation,
	): Promise<{ shotId: string; revision: number } | { error: string; retryable?: true }> => {
		const shot = await callbacks.capturePreview();
		if (!shot.ok) return { error: shot.error };
		if (!convergence.recordPreviewCapture(observation)) {
			return {
				error: "The site changed during preview capture. Retry the current revision.",
				retryable: true,
			};
		}
		const shotId = crypto.randomUUID();
		try {
			callbacks.savePreviewThumbnail?.(shotId, {
				base64: shot.base64,
				mediaType: shot.mediaType,
			});
		} catch {
			console.warn("Could not retain preview thumbnail");
		}
		previewShots.set(shotId, {
			base64: shot.base64,
			mediaType: shot.mediaType,
			revision: observation.revision,
		});
		return { shotId, revision: observation.revision };
	};
	/** The model's view of a captured shot; the bytes go once the SDK has converted it. */
	const deliverPreviewShot = (shotId: string): PreviewModelOutput => {
		const shot = previewShots.get(shotId);
		if (!shot) {
			return {
				type: "error-text" as const,
				value: "The preview screenshot could not be attached. Capture the current revision again.",
			};
		}
		previewShots.delete(shotId);
		if (!convergence.isObservationCurrent({ revision: shot.revision })) {
			return {
				type: "error-text" as const,
				value: "The site changed before the screenshot could be attached. Capture it again.",
			};
		}
		const maxPreviewImages = options.maxPreviewImages ?? 1;
		const isFinalPreview = convergence.hasCurrentValidation();
		const canDeliverExploratory = exploratoryPreviewImagesDelivered < maxPreviewImages;
		if (!options.previewImagesEnabled || (!isFinalPreview && !canDeliverExploratory)) {
			return {
				type: "text" as const,
				value:
					"The exploratory screenshot budget is full. Validate the current revision, then call view_preview once for the final image.",
			};
		}
		if (!isFinalPreview) exploratoryPreviewImagesDelivered += 1;
		return {
			type: "content" as const,
			value: [
				{ type: "text" as const, text: PREVIEW_IMAGE_CAPTION },
				{
					type: "file" as const,
					mediaType: shot.mediaType,
					data: { type: "data" as const, data: shot.base64 },
				},
			],
		};
	};
	const trackedMutation = async <T>(
		operation: () => Promise<T>,
		key?: string,
		cacheResult: (result: T) => boolean = () => true,
	): Promise<T> => convergence.runMutation(operation, { key, cacheResult });
	/** The design check's result, or undefined for a site without the skill. */
	const designProblems = async (
		requireTypeface: boolean,
	): Promise<{ problems: string[]; skipped: string[] } | { error: string } | undefined> => {
		let read: DesignSourcesRead;
		try {
			read = await runSandboxRead((sandbox) => readDesignSources(sandbox, options.abortSignal));
		} catch (error) {
			if (isSandboxInterruption(error)) throw error;
			options.abortSignal?.throwIfAborted();
			return { error: error instanceof Error ? error.message : String(error) };
		}
		if ("error" in read) return read;
		if (!read.skill) return undefined;
		return { problems: checkSiteDesign(read.input, { requireTypeface }), skipped: read.skipped };
	};
	const imageSources = options.imageSources ?? new ImageSources();
	/** Revisions whose look was reported as failing; past the limit it no longer fails the build. */
	const lookFailures = new Set<number>();
	const lookFails = (revision: number) => {
		if (lookFailures.size < MAX_LOOK_FAILURES) lookFailures.add(revision);
		return lookFailures.has(revision);
	};
	/** How the built home page looks, on the first build of a site with the skill. */
	const pageLookProblems = async (): Promise<
		{ problems: string[] } | { error: string } | undefined
	> => {
		if (!options.firstBuild) return undefined;
		try {
			await callbacks.waitForRender?.(options.abortSignal);
			const result = await runSandboxRead((sandbox) =>
				sandbox.exec(pageLookCommand(`look-${crypto.randomUUID().slice(0, 8)}`), {
					timeout: 90_000,
					signal: options.abortSignal,
				}),
			);
			if (!result.success) return { error: (result.stderr || result.stdout).slice(-300) };
			const look = parsePageLook(result.stdout);
			if ("error" in look) return look;
			return {
				problems: checkPageLook(look, {
					brief: options.firstBuild.brief,
					directions: options.firstBuild.directions,
					photosAvailable:
						look.photos.length > 0 ||
						(Boolean(options.unsplashAccessKey) && !imageSources.searchFailed),
				}),
			};
		} catch (error) {
			if (isSandboxInterruption(error)) throw error;
			options.abortSignal?.throwIfAborted();
			return { error: error instanceof Error ? error.message : String(error) };
		}
	};
	/** The look of the revision last measured, so validate_site can use what a write measured. */
	let measured: { revision: number; look: ReturnType<typeof pageLookProblems> } | undefined;
	const measureLook = () => {
		const revision = convergence.currentRevision();
		if (measured?.revision === revision) return measured.look;
		const look = pageLookProblems();
		const current = { revision, look };
		measured = current;
		const forget = () => {
			if (measured === current) measured = undefined;
		};
		// Only a measurement is worth keeping: a page that failed to load is tried again.
		look.then((result) => {
			if (!result || "error" in result) forget();
		}, forget);
		return look;
	};
	const runTypecheck = (signal = options.abortSignal) =>
		runSandboxRead((sandbox) =>
			sandbox.exec("pnpm validate", { cwd: SITE_PATH, timeout: 120_000, signal }),
		);
	/** The typecheck a first build's last write started, for validate_site to join. */
	let earlyTypecheck:
		| {
				fingerprint: Promise<string | undefined>;
				result: ReturnType<typeof runTypecheck>;
				stop: AbortController;
		  }
		| undefined;
	let homeWritten = false;
	/**
	 * On a first build, check each source write while it is being saved: measure
	 * the home page, and start the typecheck validate_site will need. A later
	 * write replaces a typecheck still running.
	 */
	const checkEarly = (paths: string[]) => {
		if (!options.firstBuild || !paths.some(isDesignSource)) return;
		homeWritten ||= paths.includes("src/pages/index.astro");
		if (!homeWritten) return;
		void measureLook().catch(() => undefined);
		earlyTypecheck?.stop.abort();
		const stop = new AbortController();
		const fingerprint = runSandboxRead((sandbox) => typecheckInputsFingerprint(sandbox));
		const signal = options.abortSignal
			? AbortSignal.any([options.abortSignal, stop.signal])
			: stop.signal;
		const result = fingerprint.then(async () => {
			await callbacks.waitForRender?.(signal);
			signal.throwIfAborted();
			return runTypecheck(signal);
		});
		result.catch(() => undefined);
		earlyTypecheck = { fingerprint, result, stop };
	};
	const saveSource = async (paths: string[]) => {
		checkEarly(paths);
		await callbacks.checkpointSite();
	};
	/** The early typecheck, when it covers exactly the source as it is now. */
	const joinTypecheck = async (fingerprint: string | undefined) => {
		const early = earlyTypecheck;
		earlyTypecheck = undefined;
		if (!early) return undefined;
		try {
			if (fingerprint !== undefined && (await early.fingerprint) === fingerprint)
				return await early.result;
		} catch (error) {
			if (isSandboxInterruption(error)) throw error;
			options.abortSignal?.throwIfAborted();
		}
		early.stop.abort();
		return undefined;
	};
	/**
	 * After a write to the public source, report the design check's findings
	 * at once, like an editor's lint, so they are fixed before validate_site.
	 * A first build's writes also report how the home page now looks. A finding
	 * never fails the write.
	 */
	const withDesignNotes = async <T extends FileMutationResult | BatchFileMutationResult>(
		result: T,
	): Promise<T | (T & { designNotes: string })> => {
		if (!result.success || !result.changed) return result;
		const paths =
			"files" in result
				? result.files.filter((file) => file.changed).map((file) => file.path)
				: [result.path];
		const written = paths.filter(isDesignSource);
		if (written.length === 0) return result;
		const revision = convergence.currentRevision();
		let design: Awaited<ReturnType<typeof designProblems>>;
		let look: Awaited<ReturnType<typeof pageLookProblems>>;
		try {
			[design, look] = await Promise.all([
				designProblems(false),
				homeWritten ? measureLook() : undefined,
			]);
		} catch {
			return result;
		}
		if (!design || "error" in design) return result;
		// Notes cover what this write touched; validate_site reports the rest.
		const problems = design.problems.filter((problem) =>
			written.some((path) => problem.includes(`${path}:`)),
		);
		const looks =
			look && "problems" in look && look.problems.length > 0 && lookFails(revision)
				? look.problems
				: [];
		if (problems.length === 0 && looks.length === 0) {
			return look && "problems" in look && look.problems.length === 0
				? {
						...result,
						designNotes: "The home page passes the look check. Call validate_site next.",
					}
				: result;
		}
		return {
			...result,
			designNotes: `${formatDesignProblems([...problems, ...looks], looks.length > 0 ? VALIDATION_PROBLEMS_LIMIT : 2400)}\nvalidate_site fails until these are fixed. Fix them all in your next write${looks.length > 0 ? "; it measures the home page again, so don't call validate_site before that" : ""}.`,
		};
	};
	return {
		read_file: tool({
			description:
				"Read a file from the site. Path is relative to the site root " +
				"(e.g. 'src/styles/global.css', 'astro.config.mjs'). " +
				"Use this before edit_file, or read_files before edit_files, to see the current contents.",
			inputSchema: z.object({
				path: z.string().describe("File path relative to the site root"),
			}),
			execute: async ({ path }) => {
				options.abortSignal?.throwIfAborted();
				try {
					const canonical = canonicalizeSiteReadPath(path);
					if (isDevVarsPath(canonical.path)) {
						return {
							success: false as const,
							error: `${canonical.path} holds builder-managed runtime settings and is not readable.`,
						};
					}
					const file = await runSandboxRead((sandbox) =>
						sandbox.readFile(canonical.fullPath, { encoding: "utf-8" }),
					);
					if (!file.success) {
						return {
							success: false as const,
							error: `Could not read ${canonical.path}`,
						};
					}
					return {
						success: true as const,
						path: canonical.path,
						content: file.content,
					};
				} catch (err) {
					return {
						success: false as const,
						error: `Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			},
		}),

		read_files: tool({
			description:
				"Read several independent text source files concurrently. Paths are relative to the site " +
				"root. Use one call for source inspection that does not depend on earlier reads. Returns " +
				"per-file results in input order; runtime, generated, dependency, and secret paths are excluded.",
			inputSchema: z.object({
				paths: z
					.array(z.string())
					.min(1)
					.max(READ_FILES_MAX_PATHS)
					.describe("Unique site-relative source file paths"),
			}),
			execute: async ({ paths }, { abortSignal }) =>
				readFilesQueue.run(() => {
					if (abortSignal?.aborted) {
						return Promise.resolve(
							invalidBatch(paths, new Error("Read was stopped before it started.")),
						);
					}
					return runSandboxRead((sandbox) =>
						readFilesFromSandbox(sandbox, paths, { signal: abortSignal }),
					);
				}),
		}),

		write_file: tool({
			description:
				"Write or overwrite a file in the site. Path is relative to the site root. " +
				"The dev server picks up changes to .astro and .css files and the preview reloads. " +
				"Builder-managed files (src/worker.ts, src/live.config.ts, wrangler.jsonc, .dev.vars, AGENTS.md) are protected.",
			inputSchema: z.object({
				path: z.string().describe("File path relative to the site root"),
				content: z.string().describe("The full file content to write"),
			}),
			execute: async ({ path: requestedPath, content }) => {
				let path: string;
				let fullPath: string;
				try {
					({ path, fullPath } = canonicalizeSiteReadPath(requestedPath));
				} catch (err) {
					return {
						success: false as const,
						changed: false as const,
						error: `Could not write ${requestedPath}: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
				if (isProtectedSitePath(path)) {
					return {
						success: false as const,
						changed: false as const,
						error: protectedFileError(path),
					};
				}
				if (path === "astro.config.mjs") {
					return {
						success: false as const,
						changed: false as const,
						error:
							"Whole-file writes to astro.config.mjs are blocked because they can remove builder runtime settings. Read it, then use edit_file for targeted font/config changes; config edits restart and validate automatically.",
					};
				}
				const result = await convergence.runConditionalMutation<FileMutationResult>(
					async () => {
						try {
							const existing = await currentSandbox().readFile(fullPath, { encoding: "utf-8" });
							callbacks.replacing?.(path, existing.success ? existing.content : null);
							if (existing.success && existing.content === content) {
								return {
									changed: false as const,
									result: {
										success: true as const,
										changed: false as const,
										path,
										message: `${path} already has the requested content`,
									},
								};
							}
						} catch (error) {
							if (isSandboxInterruption(error)) throw error;
							// A missing/unreadable destination is handled by the write below.
							callbacks.replacing?.(path, isSandboxFileNotFound(error) ? null : "not known");
						}
						return {
							changed: true as const,
							operation: async () => {
								try {
									await currentSandbox().writeFile(fullPath, content);
									if (isHotReloadFile(path)) await settleHotReload();
									else await waitForDevServer(currentSandbox());
									await callbacks.reloadPreview();
									await saveSource([path]);
									return {
										success: true as const,
										changed: true as const,
										path,
										message: `Wrote ${path}`,
									};
								} catch (err) {
									return {
										success: false as const,
										changed: true as const,
										error: `Could not write ${path}: ${err instanceof Error ? err.message : String(err)}`,
									};
								}
							},
						};
					},
					{ key: mutationKey("write_file", { path, content }) },
				);
				return withDesignNotes(result);
			},
		}),

		write_files: tool({
			description:
				"Write or overwrite 2-12 independent source files as one coherent batch. Use this when several planned components, pages, layouts, or styles are ready together. All paths are validated before writing, then the preview reloads and Artifacts checkpoints once for the whole batch. Use write_file for one file and edit_file for targeted follow-up changes. Builder-managed files and astro.config.mjs are protected.",
			inputSchema: z.object({
				files: z
					.array(
						z.object({
							path: z.string().describe("File path relative to the site root"),
							content: z.string().describe("The full file content to write"),
						}),
					)
					.min(2)
					.max(WRITE_FILES_MAX_PATHS),
			}),
			execute: async ({ files: requestedFiles }) => {
				let files: Array<{ path: string; fullPath: string; content: string }>;
				try {
					const seen = new Set<string>();
					let bytes = 0;
					files = requestedFiles.map(({ path: requestedPath, content }) => {
						const { path, fullPath } = canonicalizeSiteReadPath(requestedPath);
						if (seen.has(path)) throw new Error(`Duplicate file path: ${path}`);
						seen.add(path);
						if (isProtectedSitePath(path)) throw new Error(protectedFileError(path));
						if (path === "astro.config.mjs") {
							throw new Error(
								"astro.config.mjs cannot be batch-written. Read it, then use edit_file for a targeted change.",
							);
						}
						bytes += new TextEncoder().encode(content).byteLength;
						if (bytes > WRITE_FILES_MAX_BYTES) {
							throw new Error("Batch content exceeds the 192 KiB limit.");
						}
						return { path, fullPath, content };
					});
				} catch (err) {
					return {
						success: false as const,
						changed: false as const,
						error: `Could not write file batch: ${err instanceof Error ? err.message : String(err)}`,
					};
				}

				const result = await convergence.runConditionalMutation<BatchFileMutationResult>(
					async () => {
						const originals: Array<{
							path: string;
							fullPath: string;
							content: string;
							existed: boolean;
							original?: string;
						}> = [];
						for (const file of files) {
							options.abortSignal?.throwIfAborted();
							let current: Awaited<ReturnType<SandboxOps["readFile"]>>;
							try {
								current = await currentSandbox().readFile(file.fullPath, {
									encoding: "utf-8",
								});
							} catch (err) {
								if (isSandboxFileNotFound(err)) {
									originals.push({ ...file, existed: false });
									continue;
								}
								return {
									changed: false as const,
									result: {
										success: false as const,
										changed: false as const,
										error: `Could not read ${file.path}: ${err instanceof Error ? err.message : String(err)}`,
									},
								};
							}
							originals.push({
								...file,
								existed: current.success,
								...(current.success ? { original: current.content } : {}),
							});
						}
						const changed = originals.filter(
							(file) => !file.existed || file.original !== file.content,
						);
						if (changed.length === 0) {
							return {
								changed: false as const,
								result: {
									success: true as const,
									changed: false as const,
									files: originals.map(({ path }) => ({ path, changed: false })),
									message: "All files already have the requested content",
								},
							};
						}

						for (const file of changed) callbacks.replacing?.(file.path, file.original ?? null);
						return {
							changed: true as const,
							operation: async () => {
								const attempted: typeof changed = [];
								try {
									for (const file of changed) {
										options.abortSignal?.throwIfAborted();
										attempted.push(file);
										const result = await currentSandbox().writeFile(file.fullPath, file.content);
										if (!result.success) throw new Error(`Could not write ${file.path}`);
									}
								} catch (err) {
									// The site is its checkpoint now, or gone: nothing of the batch is left to undo.
									if (isSandboxInterruption(err)) {
										return {
											success: false as const,
											changed: true as const,
											error: `Could not write file batch: ${(err as Error).message}`,
										};
									}
									const rollbackErrors: string[] = [];
									for (const file of attempted.reverse()) {
										try {
											if (file.existed) {
												const result = await currentSandbox().writeFile(
													file.fullPath,
													file.original ?? "",
												);
												if (!result.success) throw new Error("restore failed");
											} else {
												const result = await currentSandbox().deleteFile(file.fullPath);
												if (!result.success) throw new Error("delete failed");
											}
										} catch {
											rollbackErrors.push(file.path);
										}
									}
									return {
										success: false as const,
										changed: true as const,
										error: `Could not write file batch: ${err instanceof Error ? err.message : String(err)}${rollbackErrors.length > 0 ? `. Rollback failed for: ${rollbackErrors.join(", ")}` : ". Earlier writes were rolled back."}`,
									};
								}

								try {
									if (changed.every((file) => isHotReloadFile(file.path))) await settleHotReload();
									else await waitForDevServer(currentSandbox());
									await callbacks.reloadPreview();
									await saveSource(changed.map((file) => file.path));
									return {
										success: true as const,
										changed: true as const,
										files: originals.map(({ path, content, original, existed }) => ({
											path,
											changed: !existed || original !== content,
										})),
										message: `Wrote ${changed.length} files`,
									};
								} catch (err) {
									return {
										success: false as const,
										changed: true as const,
										error: `Files were written, but preview refresh or checkpoint failed: ${err instanceof Error ? err.message : String(err)}`,
									};
								}
							},
						};
					},
					{ key: mutationKey("write_files", { files }) },
				);
				return withDesignNotes(result);
			},
		}),

		edit_file: tool({
			description:
				"Apply a search-and-replace edit to a file. Read it first unless you read or wrote its current " +
				"contents earlier in this turn. Provide the exact text to find (oldText) and the replacement (newText); " +
				"oldText must match exactly one place, so include enough surrounding text. " +
				"This is much faster than rewriting entire files -- use it for CSS variable changes, " +
				"config tweaks, or any targeted edit. The oldText must match exactly (including whitespace). " +
				"Editing astro.config.mjs restarts and validates the dev server automatically; do not call restart_dev_server too.",
			inputSchema: z.object({
				path: z.string().describe("File path relative to the site root"),
				oldText: z.string().describe("Exact text to find in the file"),
				newText: z.string().describe("Text to replace it with"),
			}),
			execute: async ({ path: requestedPath, oldText, newText }) => {
				let path: string;
				let fullPath: string;
				try {
					({ path, fullPath } = canonicalizeSiteReadPath(requestedPath));
				} catch (err) {
					return {
						success: false as const,
						changed: false as const,
						error: `Could not edit ${requestedPath}: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
				if (isProtectedSitePath(path)) {
					return {
						success: false as const,
						changed: false as const,
						error: protectedFileError(path),
					};
				}
				if (oldText.length === 0) {
					return {
						success: false as const,
						changed: false as const,
						error:
							"oldText must not be empty. Include the exact text to replace, or use write_file for a whole file.",
					};
				}
				const result = await convergence.runConditionalMutation<FileMutationResult>(
					async () => {
						let file: Awaited<ReturnType<SandboxOps["readFile"]>>;
						try {
							file = await currentSandbox().readFile(fullPath, { encoding: "utf-8" });
						} catch (err) {
							return {
								changed: false as const,
								result: {
									success: false as const,
									changed: false as const,
									error: `Could not edit ${path}: ${err instanceof Error ? err.message : String(err)}`,
								},
							};
						}
						const start = file.success ? file.content.indexOf(oldText) : -1;
						if (!file.success || start === -1 || hasSecondMatch(file.content, start, oldText)) {
							return {
								changed: false as const,
								result: {
									success: false as const,
									changed: false as const,
									error: !file.success
										? `Could not read ${path}. Use read_file first to verify it exists.`
										: start === -1
											? `Could not find the specified text in ${path}. Use read_file to check the current contents.`
											: `The specified text matches more than one place in ${path}. Include more surrounding text so it matches exactly one.`,
								},
							};
						}
						// Splice rather than String#replace, which expands `$&`, `$$`, etc.
						const updated =
							file.content.slice(0, start) + newText + file.content.slice(start + oldText.length);
						if (updated === file.content) {
							return {
								changed: false as const,
								result: {
									success: true as const,
									changed: false as const,
									path,
									message: `${path} already has the requested edit`,
								},
							};
						}
						return {
							changed: true as const,
							operation: async () => {
								try {
									await currentSandbox().writeFile(fullPath, updated);
									if (path === "astro.config.mjs") {
										const restarted = await callbacks.restartDevServer();
										if (!restarted.success) {
											await currentSandbox().writeFile(fullPath, file.content);
											const restored = await callbacks.restartDevServer();
											return {
												success: false as const,
												changed: true as const,
												error: restored.success
													? `The config edit failed to start the preview and was rolled back: ${restarted.error ?? "unknown error"}`
													: `The config edit failed and rollback could not restart the preview: ${restarted.error ?? "unknown error"}; rollback: ${restored.error ?? "unknown error"}`,
											};
										}
									} else {
										if (isHotReloadFile(path)) await settleHotReload();
										else await waitForDevServer(currentSandbox());
									}
									if (path !== "astro.config.mjs") await callbacks.reloadPreview();
									await saveSource([path]);
									return {
										success: true as const,
										changed: true as const,
										path,
										message: `Edited ${path}`,
									};
								} catch (err) {
									return {
										success: false as const,
										changed: true as const,
										error: `Could not edit ${path}: ${err instanceof Error ? err.message : String(err)}`,
									};
								}
							},
						};
					},
					{ key: mutationKey("edit_file", { path, oldText, newText }) },
				);
				return withDesignNotes(result);
			},
		}),

		edit_files: tool({
			description:
				"Apply 2-12 independent exact replacements across one or more current source files as one atomic batch. " +
				"Read first any affected file you have not read or written in this turn. Multiple replacements may target the same path and are preflighted in order. Every oldText is validated before any file is written; a write failure rolls the batch back. " +
				"The preview reloads and Artifacts checkpoints once for the whole batch. Use edit_file for one file or astro.config.mjs, and do not batch edits whose contents depend on an earlier mutation.",
			inputSchema: z.object({
				edits: z
					.array(
						z.object({
							path: z.string().describe("File path relative to the site root"),
							oldText: z.string().describe("Exact text to find once in the current file"),
							newText: z.string().describe("Text to replace it with"),
						}),
					)
					.min(2)
					.max(EDIT_FILES_MAX_EDITS),
			}),
			execute: async ({ edits: requestedEdits }) => {
				let edits: Array<{
					path: string;
					fullPath: string;
					oldText: string;
					newText: string;
				}>;
				try {
					let bytes = 0;
					edits = requestedEdits.map(({ path: requestedPath, oldText, newText }) => {
						const { path, fullPath } = canonicalizeSiteReadPath(requestedPath);
						if (isProtectedSitePath(path)) throw new Error(protectedFileError(path));
						if (path === "astro.config.mjs") {
							throw new Error(
								"astro.config.mjs cannot be batch-edited. Use edit_file so the preview restart is validated.",
							);
						}
						if (oldText.length === 0) {
							throw new Error(`oldText must not be empty for ${path}.`);
						}
						bytes += new TextEncoder().encode(oldText).byteLength;
						bytes += new TextEncoder().encode(newText).byteLength;
						if (bytes > EDIT_FILES_MAX_BYTES) {
							throw new Error("Batch replacements exceed the 192 KiB limit.");
						}
						return { path, fullPath, oldText, newText };
					});
				} catch (err) {
					return {
						success: false as const,
						changed: false as const,
						error: `Could not edit file batch: ${err instanceof Error ? err.message : String(err)}`,
					};
				}

				const result = await convergence.runConditionalMutation<BatchFileMutationResult>(
					async () => {
						const prepared = new Map<
							string,
							{
								path: string;
								fullPath: string;
								original: string;
								updated: string;
							}
						>();
						for (const edit of edits) {
							options.abortSignal?.throwIfAborted();
							let file = prepared.get(edit.path);
							if (!file) {
								let current: Awaited<ReturnType<SandboxOps["readFile"]>>;
								try {
									current = await currentSandbox().readFile(edit.fullPath, { encoding: "utf-8" });
								} catch (err) {
									return {
										changed: false as const,
										result: {
											success: false as const,
											changed: false as const,
											error: `Could not edit ${edit.path}: ${err instanceof Error ? err.message : String(err)}`,
										},
									};
								}
								if (!current.success) {
									return {
										changed: false as const,
										result: {
											success: false as const,
											changed: false as const,
											error: `Could not read ${edit.path}. Use read_files first to verify it exists.`,
										},
									};
								}
								file = {
									path: edit.path,
									fullPath: edit.fullPath,
									original: current.content,
									updated: current.content,
								};
								prepared.set(edit.path, file);
							}
							const start = file.updated.indexOf(edit.oldText);
							if (start === -1 || hasSecondMatch(file.updated, start, edit.oldText)) {
								return {
									changed: false as const,
									result: {
										success: false as const,
										changed: false as const,
										error:
											start === -1
												? `Could not find the specified text in ${edit.path}. Use read_files to check the current contents.`
												: `The specified text matches more than one place in ${edit.path}. Include more surrounding text so it matches exactly one.`,
									},
								};
							}
							file.updated =
								file.updated.slice(0, start) +
								edit.newText +
								file.updated.slice(start + edit.oldText.length);
						}

						const preparedFiles = [...prepared.values()];
						const changed = preparedFiles.filter((file) => file.updated !== file.original);
						if (changed.length === 0) {
							return {
								changed: false as const,
								result: {
									success: true as const,
									changed: false as const,
									files: preparedFiles.map(({ path }) => ({ path, changed: false })),
									message: "All files already have the requested edits",
								},
							};
						}

						return {
							changed: true as const,
							operation: async () => {
								const attempted: typeof changed = [];
								try {
									for (const file of changed) {
										options.abortSignal?.throwIfAborted();
										attempted.push(file);
										const result = await currentSandbox().writeFile(file.fullPath, file.updated);
										if (!result.success) throw new Error(`Could not write ${file.path}`);
									}
								} catch (err) {
									// The site is its checkpoint now, or gone: nothing of the batch is left to undo.
									if (isSandboxInterruption(err)) {
										return {
											success: false as const,
											changed: true as const,
											error: `Could not edit file batch: ${(err as Error).message}`,
										};
									}
									const rollbackErrors: string[] = [];
									for (const file of attempted.reverse()) {
										try {
											const result = await currentSandbox().writeFile(file.fullPath, file.original);
											if (!result.success) throw new Error("restore failed");
										} catch {
											rollbackErrors.push(file.path);
										}
									}
									return {
										success: false as const,
										changed: true as const,
										error: `Could not edit file batch: ${err instanceof Error ? err.message : String(err)}${rollbackErrors.length > 0 ? `. Rollback failed for: ${rollbackErrors.join(", ")}` : ". Earlier edits were rolled back."}`,
									};
								}

								try {
									if (changed.every((file) => isHotReloadFile(file.path))) await settleHotReload();
									else await waitForDevServer(currentSandbox());
									await callbacks.reloadPreview();
									await saveSource(changed.map((file) => file.path));
									return {
										success: true as const,
										changed: true as const,
										files: preparedFiles.map(({ path, original, updated }) => ({
											path,
											changed: original !== updated,
										})),
										message: `Edited ${changed.length} files`,
									};
								} catch (err) {
									return {
										success: false as const,
										changed: true as const,
										error: `Files were edited, but preview refresh or checkpoint failed: ${err instanceof Error ? err.message : String(err)}`,
									};
								}
							},
						};
					},
					{ key: mutationKey("edit_files", { edits }) },
				);
				return withDesignNotes(result);
			},
		}),

		exec: tool({
			description:
				"Run a shell command in the sandbox. Working directory is the site root. " +
				"Use for: checking the site (curl localhost:4321), debugging, inspecting files, etc. " +
				"Commands are terminated after 12 seconds so a hung process cannot block later tools; " +
				"`pnpm add` and other pnpm commands that change packages get 60 seconds. " +
				"Builder-managed files are restored if a command changes them.",
			inputSchema: z.object({
				command: z.string().describe("The shell command to execute"),
			}),
			execute: async ({ command }) => {
				// The step's allowed tools already exclude exec here; refuse too in case
				// the provider ignored them, since the command would void validation.
				if (convergence.hasCurrentValidation()) {
					return {
						success: false as const,
						error:
							"The current revision already passed validation, and a shell command would void it. Make a real source or CMS change, or finish.",
					};
				}
				return trackedMutation(async () => {
					const result = await currentSandbox().exec(modelCommand(command), {
						cwd: SITE_PATH,
						timeout: modelCommandTimeout(command),
						signal: options.abortSignal,
					});
					const notices = protectedFileNotices(result.stderr);
					return {
						success: result.success,
						exitCode: result.exitCode,
						stdout: result.stdout.slice(0, 3000),
						stderr: result.stderr.slice(0, 1000),
						...(notices.length > 0 && {
							protectedFiles: notices,
							note: "Builder-managed files must not be modified; see protectedFiles.",
						}),
					};
				});
			},
		}),

		refresh_types: tool({
			description:
				"Regenerate emdash-env.d.ts from the live expanded schema after creating or changing collections, fields, or block types, " +
				"and return its declarations. Call this once after a coherent schema pass; apply_schema_plan already does it. " +
				"Use the returned names exactly and never hand-author replacement block unions.",
			inputSchema: z.object({}),
			execute: async () =>
				trackedMutation(async () => {
					const result = await runSandboxRead((sandbox) =>
						refreshLiveTypes(sandbox, options.abortSignal),
					);
					if (result.success) await callbacks.checkpointSite();
					return {
						success: result.success,
						exitCode: result.exitCode,
						stdout: result.stdout.slice(0, 4000),
						stderr: result.stderr.slice(0, 2000),
						...(result.generatedFile ? { generatedFile: result.generatedFile } : {}),
						...(result.success && result.declarations
							? typeDeclarationsForModel(result.declarations)
							: {}),
					};
				}),
		}),

		validate_site: tool({
			description:
				"Validate the generated public site before completion. Runs the template's frontend boundary " +
				"check (no React/JSX/client hydration on public routes), Astro typecheck, the site-design skill's " +
				"design check when the site has the skill (on a first build it also measures the home page's pictures, " +
				"layouts and colour in a browser), and a rendered crawl that rejects the blank scaffold and " +
				"broken internal links, and reports every failure together. Fix every reported problem, then call " +
				"this again until it succeeds. A passing result includes the final preview " +
				"screenshot of the validated revision; review it instead of calling view_preview.",
			inputSchema: z.object({}),
			execute: async () =>
				validationQueue.run(async () => {
					options.abortSignal?.throwIfAborted();
					const cached = convergence.currentValidationResult<{
						success: boolean;
						exitCode: number;
						stdout: string;
						stderr: string;
						publicSiteAudit?: PublicSiteAuditResult;
						blockRendererValidation?: BlockRendererValidationResult;
					}>();
					if (cached) {
						return {
							...cached,
							cached: true as const,
							message: cached.success
								? "The current site revision already passed validation."
								: "The current site revision has the same validation errors. Change the site before validating again.",
						};
					}

					const observation = convergence.beginObservation();
					if (!observation) {
						return {
							success: false as const,
							retryable: true as const,
							error: "The site is still changing. Retry validation after the mutation finishes.",
						};
					}

					// A write already reported this revision's look: say so at once, rather
					// than after a typecheck and a crawl that the fix will need again.
					const known =
						measured?.revision === observation.revision
							? await measured.look.catch(() => undefined)
							: undefined;
					if (known && "problems" in known && known.problems.length > 0) {
						if (lookFails(observation.revision)) {
							const output = {
								success: false as const,
								exitCode: 1,
								stdout: "",
								stderr: `${formatDesignProblems(known.problems, VALIDATION_PROBLEMS_LIMIT)}\nThe last write reported these and nothing has changed since. Fix them, then validate: the typecheck and the crawl have not run yet.`,
							};
							convergence.recordValidationResult(observation, output, false);
							return output;
						}
					}

					// A content-only change leaves the typecheck's inputs as they were
					// when it last passed; skip it and keep the content-dependent checks.
					const fingerprint = callbacks.typecheckCache
						? await runSandboxRead((sandbox) => typecheckInputsFingerprint(sandbox))
						: undefined;
					const typecheckSkipped =
						fingerprint !== undefined && fingerprint === callbacks.typecheckCache?.lastPassed();
					if (typecheckSkipped) earlyTypecheck?.stop.abort();
					// A first build's page is new, so its crawl runs beside the typecheck
					// rather than after it. The result counts only if the typecheck passes.
					const checkContracts = async () =>
						callbacks.validateBlockContracts
							? runSandboxRead((sandbox) => callbacks.validateBlockContracts!(sandbox))
							: undefined;
					const audit = () => runSandboxRead((sandbox) => auditSandboxPublicSite(sandbox));
					const beside = options.firstBuild
						? { contracts: checkContracts(), audit: audit() }
						: undefined;
					beside?.contracts.catch(() => undefined);
					beside?.audit.catch(() => undefined);
					const [result, design, pageLook] = await Promise.all([
						typecheckSkipped
							? {
									success: true,
									exitCode: 0,
									stdout:
										"Source, generated types and config are unchanged since they last passed the frontend check and Astro typecheck, so those were skipped.",
									stderr: "",
								}
							: joinTypecheck(fingerprint).then((early) => early ?? runTypecheck()),
						designProblems(true),
						measureLook(),
					]);
					const lookProblems =
						design && pageLook && "problems" in pageLook ? pageLook.problems : [];
					const lookFailed = lookProblems.length > 0 && lookFails(observation.revision);
					const sourceProblems = design && "problems" in design ? design.problems : [];
					const designFailed = sourceProblems.length > 0 || lookFailed;
					const blockRendererValidation = result.success
						? await (beside?.contracts ?? checkContracts())
						: undefined;
					const publicSiteAudit =
						result.success && blockRendererValidation?.success !== false
							? await (beside?.audit ?? audit())
							: undefined;
					const success =
						result.success &&
						!designFailed &&
						blockRendererValidation?.success !== false &&
						publicSiteAudit?.success === true;
					const renderErrors =
						publicSiteAudit && !publicSiteAudit.success
							? (callbacks.getRecentRenderErrors?.() ?? [])
							: [];
					const output = {
						success,
						exitCode: success ? 0 : result.exitCode || 1,
						stdout: [
							result.stdout.slice(0, 6000),
							design && "problems" in design && !designFailed ? DESIGN_CHECK_PASSED : "",
							design && "error" in design ? `Design check could not run: ${design.error}` : "",
							design && pageLook && "error" in pageLook
								? `The home page's look could not be measured: ${pageLook.error}`
								: "",
							lookProblems.length > 0 && !lookFailed
								? `The home page's look still has these problems. They no longer fail validation:\n${lookProblems.map((problem) => `- ${problem}`).join("\n")}`
								: "",
							design && "skipped" in design && design.skipped.length > 0
								? `Design check left out ${design.skipped.length} large file(s): ${design.skipped.slice(0, 5).join(", ")}.`
								: "",
							publicSiteAudit?.success
								? `Rendered public-site audit passed for ${publicSiteAudit.checkedPaths.length} route(s).`
								: "",
						]
							.filter(Boolean)
							.join("\n"),
						stderr: [
							designFailed
								? formatDesignProblems(
										[...sourceProblems, ...(lookFailed ? lookProblems : [])],
										VALIDATION_PROBLEMS_LIMIT,
									)
								: "",
							result.stderr.slice(0, 4000),
							blockRendererValidation && !blockRendererValidation.success
								? `Block renderer validation failed:\n${blockRendererValidation.issues.map((issue) => `- ${issue}`).join("\n")}`
								: "",
							publicSiteAudit && !publicSiteAudit.success
								? `Rendered public-site audit failed:\n${formatPublicSiteIssues(publicSiteAudit)}`
								: "",
							renderErrors.length > 0
								? `Recent dev-server render error (confirm it still applies):\n${renderErrors.join("\n")}`
								: "",
						]
							.filter(Boolean)
							.join("\n"),
						...(publicSiteAudit ? { publicSiteAudit } : {}),
						...(blockRendererValidation ? { blockRendererValidation } : {}),
						...(typecheckSkipped ? { typecheckSkipped: true as const } : {}),
					};
					if (!convergence.recordValidationResult(observation, output, success)) {
						return {
							success: false as const,
							retryable: true as const,
							error: "The site changed during validation. Retry against the current revision.",
						};
					}
					// The revision held still through the typecheck; a change the builder does
					// not track (such as types regenerated after an Admin schema edit) would
					// still change the digest, so the pass is recorded only if it matches.
					if (fingerprint !== undefined && result.success && !typecheckSkipped) {
						const after = await runSandboxRead((sandbox) => typecheckInputsFingerprint(sandbox));
						if (after === fingerprint) callbacks.typecheckCache?.recordPassed(fingerprint);
					}
					if (!success || !options.previewImagesEnabled) return output;
					// The completion gate needs a final look at the validated revision.
					// Capturing it here spares the model a separate view_preview step.
					convergence.clearPreviewCapture();
					const preview = await previewQueue.run(() => capturePreviewShot(observation));
					return "shotId" in preview
						? { ...output, preview }
						: { ...output, previewError: preview.error };
				}),
			toModelOutput: ({ output }) => {
				const o = output as { preview?: { shotId?: unknown; revision?: unknown } };
				const { preview, ...rest } = o;
				const text = { type: "text" as const, text: JSON.stringify(rest) };
				if (typeof preview?.shotId !== "string") {
					return { type: "json" as const, value: output as JSONValue };
				}
				const image = deliverPreviewShot(preview.shotId);
				if (image.type === "content") {
					return { type: "content" as const, value: [text, ...image.value] };
				}
				const note = image.type === "json" ? JSON.stringify(image.value) : image.value;
				return { type: "content" as const, value: [text, { type: "text" as const, text: note }] };
			},
		}),

		...createMediaTools({
			mutations: convergence,
			checkpoint: callbacks.checkpointSite,
			abortSignal: options.abortSignal,
			unsplashAccessKey: options.unsplashAccessKey,
			imageSources,
			apiToken: options.apiToken,
			cmsBaseUrl: options.cmsBaseUrl,
		}),

		restart_dev_server: tool({
			description:
				"Cleanly restart the site's dev server. Use this ONLY after installing a new dependency " +
				"with `pnpm add` that the running server needs to pick up, or if the preview is genuinely " +
				"stuck. Config edits restart automatically, so do not call this after editing astro.config.mjs. " +
				"It takes a few seconds. Do NOT use it for transient tool errors (those self-heal) " +
				"and never start or kill the dev server yourself with `exec`.",
			inputSchema: z.object({}),
			execute: async () =>
				trackedMutation(async () => {
					options.abortSignal?.throwIfAborted();
					const restarted = await callbacks.restartDevServer();
					options.abortSignal?.throwIfAborted();
					if (restarted.success) await callbacks.checkpointSite();
					return restarted;
				}),
		}),

		view_preview: tool({
			description:
				"Look at the live preview: capture a screenshot of the site as it renders right now and " +
				"see it yourself. Use this after making design or content changes to check your work -- " +
				"verify layout, spacing and alignment, colour and contrast, that images actually loaded, " +
				"that no section is empty or broken, and that the result matches the brief. A passing validate_site " +
				"already returns the final screenshot, so call this for a look before validation or when " +
				"validation could not capture one. Fix anything that looks off, then look again.",
			inputSchema: z.object({}),
			execute: async () =>
				previewQueue.run(async () => {
					options.abortSignal?.throwIfAborted();
					const observation = convergence.beginObservation();
					if (!observation) {
						return {
							success: false as const,
							retryable: true as const,
							error: "The site is still changing. Retry the preview after the mutation finishes.",
						};
					}
					if (convergence.hasCurrentPreviewCapture()) {
						return {
							success: true as const,
							cached: true as const,
							revision: observation.revision,
							acknowledgementId: crypto.randomUUID(),
							message: "The current site revision already has a preview capture.",
						};
					}
					const maxPreviewImages = options.maxPreviewImages ?? 1;
					if (
						!convergence.hasCurrentValidation() &&
						exploratoryPreviewImagesDelivered >= maxPreviewImages
					) {
						return {
							success: true as const,
							skipped: true as const,
							message:
								"The exploratory screenshot budget is full. Validate first, then request the final preview.",
						};
					}
					const captured = await capturePreviewShot(observation);
					if ("error" in captured) {
						return {
							success: false as const,
							...(captured.retryable ? { retryable: true as const } : {}),
							error: captured.error,
						};
					}
					return { success: true as const, ...captured };
				}),
			// Hand the first-build screenshot to the multimodal coordinator,
			// not as JSON. The `file` part carries base64 image bytes inline.
			toModelOutput: ({ output }) => {
				const o = output as
					| { success: true; shotId: string; revision: number }
					| { success: true; skipped: true; message: string }
					| {
							success: true;
							cached: true;
							revision: number;
							acknowledgementId: string;
							message: string;
					  }
					| { success: false; error: string };
				if (!o.success) {
					return { type: "error-text" as const, value: o.error };
				}
				if ("skipped" in o) {
					return { type: "text" as const, value: o.message };
				}
				if ("cached" in o) {
					if (!convergence.isObservationCurrent({ revision: o.revision })) {
						return {
							type: "error-text" as const,
							value: "The site changed before the cached preview could be used. Capture it again.",
						};
					}
					if (!previewAcknowledgements.has(o.acknowledgementId)) {
						previewAcknowledgements.add(o.acknowledgementId);
						if (convergence.hasCurrentPreviewDelivery()) {
							convergence.recordPreviewDelivery(o.revision);
						}
					}
					return {
						type: "text" as const,
						value:
							"No new screenshot was captured because the site has not changed. Use the current preview; do not call view_preview again unless you make a real change.",
					};
				}
				return deliverPreviewShot(o.shotId);
			},
		}),

		offer_clone: tool({
			description:
				"Reveal the 'Clone locally' panel in the UI, which shows the user a git command to " +
				"download the site's source and run it on their own machine. Call this when the user " +
				"wants to get the code, edit the site themselves, run or host it elsewhere, add custom " +
				"code the builder cannot do, or otherwise take the project with them. It exposes no " +
				"secret to you and persists nothing. After calling it, briefly tell the user the panel " +
				"is now available, that the local copy includes their content and media, and that they " +
				"need Node and pnpm installed to run it.",
			inputSchema: z.object({}),
			execute: async () => {
				options.abortSignal?.throwIfAborted();
				return callbacks.offerClone();
			},
		}),
	};
}
