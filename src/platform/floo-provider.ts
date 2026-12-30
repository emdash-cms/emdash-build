import {
	PROVIDER_CONTRACT_VERSION,
	type DeployReleaseRequest,
	type EnsureSiteRequest,
	type ProviderAdapter,
	ProviderContractError,
	releaseBundleSchema,
	type ProviderOperation,
	type ProviderOperationReference,
	type ReleaseMutationRequest,
	type SetHostnameRequest,
	providerRequestFingerprint,
} from "./contracts.js";

export interface FlooProviderOptions {
	/** Floo API key, sent as a bearer token. Operators supply it as `FLOO_KEY`. */
	apiKey: string;
	/** Defaults to the public Floo API. */
	baseUrl?: string;
	/** Optional organization selector, sent as `X-Floo-Org-Id`. */
	orgId?: string;
	/** Injectable for tests; defaults to the global `fetch`. */
	fetch?: typeof fetch;
	now?: () => string;
}

class FlooOperationError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly retryable: boolean,
		readonly status?: number,
	) {
		super(message);
	}
}

interface FlooSite {
	appId?: string;
	candidateReleaseId?: string;
	deployIdByReleaseId: Map<string, string>;
	fingerprintByReleaseId: Map<string, string>;
}

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Publishing provider backed by Floo hosting (https://getfloo.com).
 *
 * Floo runs production web apps with managed Postgres, sign-in, scheduled
 * jobs, and storage, managed through its API and MCP server. This adapter maps
 * the provider contract onto that API: one Floo app per site, a release is a
 * deploy of the bundle's `sourceRevision` commit in the app's Floo-hosted
 * repository, promotion publishes the latest live dev deploy to prod, and
 * rollback restores an earlier deploy's image.
 *
 * Two contract details follow from Floo's model and are worth knowing:
 *
 * - `deployRelease` needs `bundle.sourceRevision` to be a full commit SHA
 *   already pushed to the site app's repository; Floo deploys commits, not
 *   uploaded worker bundles, so the bundle artifacts are recorded by digest
 *   only and a CMS artifact cannot be transferred through this adapter.
 * - Custom domains are declared in `floo.app.toml` and applied on deploy, so
 *   `setHostname` verifies the hostname is declared for the app instead of
 *   creating it.
 *
 * Operation and idempotency records live in this instance, like the in-memory
 * provider; callers that need them across restarts should persist the
 * returned operation references alongside their own release state.
 */
export class FlooProviderAdapter implements ProviderAdapter {
	private nextOperation = 1;
	private readonly operations = new Map<string, ProviderOperation>();
	private readonly idempotency = new Map<
		string,
		{ fingerprint: string; reference: ProviderOperationReference }
	>();
	private readonly sites = new Map<string, FlooSite>();
	private readonly baseUrl: string;
	private readonly fetchImpl: typeof fetch;

	constructor(private readonly options: FlooProviderOptions) {
		if (!options.apiKey.trim()) throw new Error("A Floo API key (FLOO_KEY) is required.");
		this.baseUrl = (options.baseUrl ?? "https://api.getfloo.com").replace(/\/$/, "");
		this.fetchImpl = options.fetch ?? fetch;
	}

	async getCapabilities() {
		return {
			contractVersion: PROVIDER_CONTRACT_VERSION,
			features: ["candidate-releases", "rollback"],
		};
	}

	async ensureSite(request: EnsureSiteRequest) {
		return this.mutate("ensure-site", request, undefined, async () => {
			await this.resolveAppId(request.siteId, true);
		});
	}

	async deployRelease(request: DeployReleaseRequest) {
		const canonicalRequest = { ...request, bundle: releaseBundleSchema.parse(request.bundle) };
		const fingerprint = await providerRequestFingerprint("deploy-release", canonicalRequest);
		const existing = this.resolveExisting(
			"deploy-release",
			canonicalRequest.siteId,
			canonicalRequest.idempotencyKey,
			fingerprint,
		);
		if (existing) return existing;
		const site = this.site(canonicalRequest.siteId);
		const knownFingerprint = site.fingerprintByReleaseId.get(canonicalRequest.releaseId);
		if (knownFingerprint && knownFingerprint !== fingerprint) {
			throw new ProviderContractError(
				"RELEASE_IMMUTABLE",
				"A release ID cannot identify more than one bundle.",
			);
		}
		return this.mutateWithFingerprint(
			"deploy-release",
			canonicalRequest,
			canonicalRequest.releaseId,
			fingerprint,
			async () => {
				if (canonicalRequest.bundle.cms) {
					throw new FlooOperationError(
						"CMS_TRANSFER_UNSUPPORTED",
						"CMS transfer is not supported by this provider slice.",
						false,
					);
				}
				const commitSha = canonicalRequest.bundle.sourceRevision;
				if (!COMMIT_SHA.test(commitSha)) {
					throw new FlooOperationError(
						"INVALID_SOURCE_REVISION",
						"Floo deploys commits: bundle.sourceRevision must be a full commit SHA pushed to the site app's repository.",
						false,
					);
				}
				const appId = await this.resolveAppId(canonicalRequest.siteId, false);
				const deploy = await this.request<{ id?: string; deploy_id?: string }>(
					"POST",
					`/v1/apps/${appId}/deploys`,
					{ commit_sha: commitSha },
				);
				const deployId = deploy.id ?? deploy.deploy_id;
				if (!deployId) {
					throw new FlooOperationError(
						"FLOO_DEPLOY_UNIDENTIFIED",
						"Floo accepted the deploy but returned no deploy identifier.",
						true,
					);
				}
				site.deployIdByReleaseId.set(canonicalRequest.releaseId, deployId);
				site.fingerprintByReleaseId.set(canonicalRequest.releaseId, fingerprint);
				site.candidateReleaseId = canonicalRequest.releaseId;
			},
		);
	}

	async promoteRelease(request: ReleaseMutationRequest) {
		return this.mutate("promote-release", request, request.releaseId, async () => {
			const site = this.site(request.siteId);
			// Floo promotes the latest live dev deploy, so only the current
			// candidate can be promoted through this adapter.
			if (site.candidateReleaseId !== request.releaseId) {
				throw new Error("Only the validated candidate can be promoted.");
			}
			const appId = await this.resolveAppId(request.siteId, false);
			await this.request("POST", `/v1/apps/${appId}/promote`, {});
			site.candidateReleaseId = undefined;
		});
	}

	async rollbackRelease(request: ReleaseMutationRequest) {
		return this.mutate("rollback-release", request, request.releaseId, async () => {
			const site = this.site(request.siteId);
			const deployId = site.deployIdByReleaseId.get(request.releaseId);
			if (!deployId) throw new Error("Rollback release was never deployed by this provider.");
			const appId = await this.resolveAppId(request.siteId, false);
			await this.request("POST", `/v1/apps/${appId}/rollback`, { deploy_id: deployId });
		});
	}

	async setHostname(request: SetHostnameRequest) {
		return this.mutate("set-hostname", request, undefined, async () => {
			const appId = await this.resolveAppId(request.siteId, false);
			try {
				await this.request(
					"GET",
					`/v1/apps/${appId}/domains/${encodeURIComponent(request.hostname)}`,
				);
			} catch (error) {
				if (error instanceof FlooOperationError && error.status === 404) {
					throw new FlooOperationError(
						"HOSTNAME_NOT_DECLARED",
						`Declare ${request.hostname} in floo.app.toml and deploy before setting it as the site hostname.`,
						false,
					);
				}
				throw error;
			}
		});
	}

	async getOperation(operationId: string) {
		const operation = this.operations.get(operationId);
		if (!operation) throw new Error(`Unknown operation: ${operationId}`);
		return operation;
	}

	/** Deterministic Floo app name for a site, within Floo's 40-character limit. */
	static appNameForSite(siteId: string): string {
		return `emdash-${siteId.replace(/-/g, "").toLowerCase().slice(0, 32)}`;
	}

	private site(siteId: string): FlooSite {
		let site = this.sites.get(siteId);
		if (!site) {
			site = { deployIdByReleaseId: new Map(), fingerprintByReleaseId: new Map() };
			this.sites.set(siteId, site);
		}
		return site;
	}

	private async resolveAppId(siteId: string, create: boolean): Promise<string> {
		const site = this.site(siteId);
		if (site.appId) return site.appId;
		const name = FlooProviderAdapter.appNameForSite(siteId);
		const list = await this.request<{ apps?: { id: string; name: string }[] }>(
			"GET",
			"/v1/apps?per_page=100",
		);
		const existing = list.apps?.find((app) => app.name === name);
		if (existing) {
			site.appId = existing.id;
			return existing.id;
		}
		if (!create) throw new Error(`Site is not provisioned: ${siteId}`);
		const app = await this.request<{ id: string }>("POST", "/v1/apps", {
			name,
			access_mode: "public",
			source: { kind: "floo" },
		});
		site.appId = app.id;
		return app.id;
	}

	private async request<T = unknown>(method: string, path: string, body?: object): Promise<T> {
		const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${this.options.apiKey}`,
				...(body ? { "Content-Type": "application/json" } : {}),
				...(this.options.orgId ? { "X-Floo-Org-Id": this.options.orgId } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		const payload: unknown = await response.json().catch(() => undefined);
		if (!response.ok) {
			const detail =
				payload && typeof payload === "object" && "detail" in payload
					? (payload as { detail?: { code?: string; message?: string } }).detail
					: undefined;
			throw new FlooOperationError(
				detail?.code ?? `FLOO_HTTP_${response.status}`,
				detail?.message ?? `Floo API request failed with HTTP ${response.status}.`,
				response.status >= 500 || response.status === 429,
				response.status,
			);
		}
		return payload as T;
	}

	private resolveExisting(
		kind: ProviderOperation["kind"],
		siteId: string,
		idempotencyKey: string,
		fingerprint: string,
	): ProviderOperationReference | undefined {
		const existing = this.idempotency.get(JSON.stringify([kind, siteId, idempotencyKey]));
		if (!existing) return undefined;
		if (existing.fingerprint !== fingerprint) {
			throw new ProviderContractError(
				"IDEMPOTENCY_KEY_REUSED",
				"An idempotency key cannot be reused for another request.",
			);
		}
		return existing.reference;
	}

	private async mutate(
		kind: ProviderOperation["kind"],
		request: EnsureSiteRequest | DeployReleaseRequest | ReleaseMutationRequest | SetHostnameRequest,
		releaseId: string | undefined,
		mutation: () => Promise<void>,
	): Promise<ProviderOperationReference> {
		const fingerprint = await providerRequestFingerprint(kind, request);
		return this.mutateWithFingerprint(kind, request, releaseId, fingerprint, mutation);
	}

	private async mutateWithFingerprint(
		kind: ProviderOperation["kind"],
		request: EnsureSiteRequest | DeployReleaseRequest | ReleaseMutationRequest | SetHostnameRequest,
		releaseId: string | undefined,
		fingerprint: string,
		mutation: () => Promise<void>,
	): Promise<ProviderOperationReference> {
		const key = JSON.stringify([kind, request.siteId, request.idempotencyKey]);
		const existing = this.resolveExisting(
			kind,
			request.siteId,
			request.idempotencyKey,
			fingerprint,
		);
		if (existing) return existing;

		const id = `operation-${this.nextOperation++}`;
		const now = this.options.now?.() ?? new Date().toISOString();
		let failure: Error | undefined;
		try {
			await mutation();
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
		}
		const operation: ProviderOperation = {
			id,
			kind,
			status: failure ? "failed" : "succeeded",
			siteId: request.siteId,
			...(releaseId ? { releaseId } : {}),
			...(failure
				? {
						error: {
							code: failure instanceof FlooOperationError ? failure.code : "floo-operation-failed",
							message: failure.message,
							retryable: failure instanceof FlooOperationError ? failure.retryable : true,
						},
					}
				: {}),
			createdAt: now,
			updatedAt: now,
		};
		const reference = { operationId: id };
		this.operations.set(id, operation);
		this.idempotency.set(key, { fingerprint, reference });
		return reference;
	}
}

/** Build the adapter from operator environment: `FLOO_KEY`, optional `FLOO_ORG_ID`. */
export function flooProviderFromEnv(
	env: Record<string, string | undefined>,
	options: Omit<FlooProviderOptions, "apiKey" | "orgId"> = {},
): FlooProviderAdapter {
	const apiKey = env.FLOO_KEY;
	if (!apiKey) throw new Error("FLOO_KEY is not set.");
	return new FlooProviderAdapter({ ...options, apiKey, orgId: env.FLOO_ORG_ID });
}
