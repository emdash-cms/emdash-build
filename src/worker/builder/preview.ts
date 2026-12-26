import {
	isAdminPreviewPath,
	normalizePreviewPath,
	previewDocumentPath,
} from "../../shared/preview-navigation.js";
import { settleWithin } from "../preview-cache.js";
import type { PreviewRefreshResult, PreviewSnapshotState } from "../preview-snapshots.js";
import type { Sandbox } from "../sandbox.js";

const THUMBNAIL_MAX_BASE64_LENGTH = 1_800_000;
const THUMBNAIL_LIMIT = 6;
const MAX_VIEWED_PATHS = 2;
const MAX_TRACKED_CLIENTS = 4;
// The toolbar releases its lock after 8s, then reloads again when a slow render resolves.
const ROUTE_REFRESH_TIMEOUT_MS = 60_000;

interface PreviewPorts {
	sql: <Row>(strings: TemplateStringsArray, ...values: (string | number)[]) => Row[];
	sandbox: () => Pick<
		DurableObjectStub<Sandbox>,
		| "hasCachedPreview"
		| "invalidatePreviewSnapshots"
		| "previewSnapshotState"
		| "refreshPreview"
		| "refreshPreviews"
	>;
	waitUntil: (work: Promise<void>) => void;
	reload: (initialBuild: boolean, refreshed: boolean) => void;
	log: (line: string) => void;
}

interface PendingRender {
	initialBuild: boolean;
}

interface ActiveRender {
	completion: Promise<void>;
	waitExpired: boolean;
}

function publicDocumentPath(path: unknown): string | null {
	const normalized = normalizePreviewPath(path);
	if (!normalized) return null;
	const documentPath = previewDocumentPath(normalized);
	return isAdminPreviewPath(documentPath) ? null : documentPath;
}

/** Keeps the builder's preview current after mutations and stores its viewed routes and shots. */
export class BuilderPreview {
	private pending?: PendingRender;
	private active?: ActiveRender;
	private readonly renderWaitMs = 5_000;

	constructor(private readonly ports: PreviewPorts) {}

	/** Refresh the last-known-good public HTML without routing through the slow preview path. */
	async refreshSnapshot(path = "/", ensureOnly = false): Promise<boolean> {
		try {
			const sandbox = this.ports.sandbox();
			if (ensureOnly && (await sandbox.hasCachedPreview(path))) return true;
			return this.reportRender(await sandbox.refreshPreview(path));
		} catch (error) {
			this.reportFailure(error);
			return false;
		}
	}

	async refreshSnapshots({ invalidate = true }: { invalidate?: boolean } = {}): Promise<boolean> {
		try {
			const [home] = await this.ports
				.sandbox()
				.refreshPreviews(["/", ...this.viewedPaths()], invalidate ? { invalidate: true } : {});
			return this.reportRender(home);
		} catch (error) {
			this.reportFailure(error);
			return false;
		}
	}

	/** Invalidate before returning, then coalesce renders of the newest revision in the background. */
	async refreshAfterMutation(initialBuild = false): Promise<void> {
		try {
			await this.ports.sandbox().invalidatePreviewSnapshots();
		} catch (error) {
			this.reportFailure(error);
		}
		this.pending = { initialBuild: initialBuild || (this.pending?.initialBuild ?? false) };
		if (!this.active) this.ports.waitUntil(this.renderPending());
	}

	/**
	 * The dev server stalls during concurrent renders and CMS calls. Wait once per
	 * slow render, or up to `waitMs` for a caller that would otherwise hang behind it.
	 */
	async waitForRender(signal?: AbortSignal, waitMs?: number): Promise<void> {
		const render = this.active;
		if (!render || signal?.aborted || (waitMs === undefined && render.waitExpired)) return;
		let stop: (() => void) | undefined;
		const stopped = new Promise<void>((resolve) => {
			stop = resolve;
			signal?.addEventListener("abort", stop, { once: true });
		});
		try {
			const settled = await Promise.race([
				settleWithin(render.completion, waitMs ?? this.renderWaitMs),
				stopped,
			]);
			if (waitMs === undefined && settled?.status === "timeout") render.waitExpired = true;
		} finally {
			if (stop) signal?.removeEventListener("abort", stop);
		}
	}

	private async renderPending(): Promise<void> {
		try {
			while (this.pending) {
				const { initialBuild } = this.pending;
				this.pending = undefined;
				const completion = this.refreshSnapshots({ invalidate: false }).then((refreshed) =>
					this.ports.reload(initialBuild, refreshed),
				);
				this.active = { completion, waitExpired: false };
				try {
					await completion;
				} catch (error) {
					console.warn("[BuilderAgent] background preview refresh failed:", error);
				}
			}
		} finally {
			this.active = undefined;
		}
	}

	private reportRender(result?: Omit<PreviewRefreshResult, "path">): boolean {
		// Negotiated responses are served live even when the route rendered successfully.
		if (result?.success || result?.rendered) return true;
		this.ports.log(
			result?.error
				? `Warning: preview snapshot failed: ${result.error}`
				: `Warning: preview snapshot returned HTTP ${result?.status ?? "unknown"}.`,
		);
		return false;
	}

	private reportFailure(error: unknown): void {
		this.ports.log(
			`Warning: preview snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	setPath(path: unknown, client: string): void {
		const documentPath = publicDocumentPath(path);
		if (documentPath) this.recordPath(documentPath, client);
	}

	/** Re-render one route on demand, for the preview toolbar's Reload button. */
	async refreshRoute(path: unknown, client: string): Promise<{ refreshed: boolean }> {
		const documentPath = publicDocumentPath(path);
		if (!documentPath) return { refreshed: false };
		this.setPath(documentPath, client);
		const settled = await settleWithin(
			this.ports.sandbox().refreshPreview(documentPath),
			ROUTE_REFRESH_TIMEOUT_MS,
		);
		return {
			refreshed:
				settled.status === "fulfilled" &&
				(settled.value.success || settled.value.rendered === true),
		};
	}

	/** A cheap read for the toolbar to tell when a late render reaches a stale page. */
	async snapshotState(path: unknown): Promise<PreviewSnapshotState> {
		const documentPath = publicDocumentPath(path);
		if (!documentPath) return "missing";
		try {
			return await this.ports.sandbox().previewSnapshotState(documentPath);
		} catch {
			return "stale";
		}
	}

	private recordPath(path: string, client: string): void {
		const { sql } = this.ports;
		this.ensureRoutesTable();
		// One row per tab. The home route always renders, so a tab viewing it needs no row.
		if (path === "/") {
			sql`DELETE FROM builder_preview_routes WHERE client = ${client}`;
			return;
		}
		sql`INSERT OR REPLACE INTO builder_preview_routes (client, path, viewed_at)
			VALUES (${client}, ${path}, ${Date.now()})`;
		sql`DELETE FROM builder_preview_routes WHERE client NOT IN (
			SELECT client FROM builder_preview_routes ORDER BY viewed_at DESC, rowid DESC
			LIMIT ${MAX_TRACKED_CLIENTS}
		)`;
	}

	private viewedPaths(): string[] {
		this.ensureRoutesTable();
		const rows = this.ports.sql<{ path: string }>`SELECT path FROM builder_preview_routes
			ORDER BY viewed_at DESC, rowid DESC`;
		return [...new Set(rows.map((row) => row.path))].slice(0, MAX_VIEWED_PATHS);
	}

	/** Durable so hibernation does not silently drop the routes to keep fresh. */
	private ensureRoutesTable(): void {
		this.ports.sql`CREATE TABLE IF NOT EXISTS builder_preview_routes (
			client TEXT PRIMARY KEY,
			path TEXT NOT NULL,
			viewed_at INTEGER NOT NULL
		)`;
	}

	saveThumbnail(
		shotId: string,
		shot: { base64: string; mediaType: string },
		pinnedShotId = "",
	): void {
		if (shot.mediaType !== "image/png" || shot.base64.length > THUMBNAIL_MAX_BASE64_LENGTH) return;
		const { sql } = this.ports;
		try {
			this.ensureThumbnailsTable();
			sql`INSERT OR REPLACE INTO builder_preview_thumbnails (shot_id, base64, created_at)
				VALUES (${shotId}, ${shot.base64}, ${Date.now()})`;
			sql`DELETE FROM builder_preview_thumbnails WHERE shot_id != ${pinnedShotId} AND shot_id NOT IN (
				SELECT shot_id FROM builder_preview_thumbnails WHERE shot_id != ${pinnedShotId} ORDER BY created_at DESC, rowid DESC LIMIT ${THUMBNAIL_LIMIT}
			)`;
		} catch {
			console.warn("[BuilderAgent] Could not retain preview thumbnail");
		}
	}

	getThumbnail(shotId: string): { base64: string; mediaType: "image/png" } | null {
		if (!/^[0-9a-f-]{36}$/i.test(shotId)) return null;
		this.ensureThumbnailsTable();
		const [row] = this.ports.sql<{
			base64: string;
		}>`SELECT base64 FROM builder_preview_thumbnails WHERE shot_id = ${shotId}`;
		return row ? { base64: row.base64, mediaType: "image/png" } : null;
	}

	private ensureThumbnailsTable(): void {
		this.ports.sql`CREATE TABLE IF NOT EXISTS builder_preview_thumbnails (
			shot_id TEXT PRIMARY KEY,
			base64 TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`;
	}
}
