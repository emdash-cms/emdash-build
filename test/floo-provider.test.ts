import { describe, expect, it } from "vitest";
import { RELEASE_BUNDLE_VERSION, type ReleaseBundle } from "../src/platform/contracts.js";
import { FlooProviderAdapter, flooProviderFromEnv } from "../src/platform/floo-provider.js";
import { providerContractTests } from "./provider-contract-harness.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const NOW = "2026-09-13T12:00:00.000Z";
const SITE_ID = "00000000-0000-4000-8000-000000000001";
const RELEASE_1 = "00000000-0000-4000-8000-000000000011";
const APP_ID = "00000000-0000-4000-8000-0000000000aa";

const bundle: ReleaseBundle = {
	version: RELEASE_BUNDLE_VERSION,
	// Floo deploys commits, so the source revision is a full commit SHA.
	sourceRevision: "b".repeat(40),
	worker: {
		kind: "worker-bundle",
		artifactId: "worker-1",
		formatVersion: "worker-bundle-v1",
		digest: DIGEST,
		byteLength: 1024,
	},
};

interface RecordedCall {
	method: string;
	path: string;
	authorization: string | null;
	body: unknown;
}

/** Stateful fake of the Floo API surface the adapter uses. */
function fakeFlooApi(
	calls: RecordedCall[] = [],
	declaredHostnames = new Set(["site.example.test"]),
) {
	let nextDeploy = 1;
	const apps: { id: string; name: string }[] = [];
	const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const headers = new Headers(init?.headers);
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({
			method,
			path: url.pathname,
			authorization: headers.get("authorization"),
			body,
		});
		const json = (status: number, payload: unknown) =>
			new Response(JSON.stringify(payload), {
				status,
				headers: { "Content-Type": "application/json" },
			});
		if (method === "GET" && url.pathname === "/v1/apps") return json(200, { apps });
		if (method === "POST" && url.pathname === "/v1/apps") {
			const app = { id: APP_ID, name: body.name };
			apps.push(app);
			return json(201, app);
		}
		if (method === "POST" && url.pathname === `/v1/apps/${APP_ID}/deploys`) {
			return json(201, { id: `deploy-${nextDeploy++}`, commit_sha: body.commit_sha });
		}
		if (method === "POST" && url.pathname === `/v1/apps/${APP_ID}/promote`) {
			return json(202, { deploy_id: "deploy-prod", tag: "v1", services: [], message: "ok" });
		}
		if (method === "POST" && url.pathname === `/v1/apps/${APP_ID}/rollback`) {
			return json(201, { id: "deploy-rollback", rollback_of: body.deploy_id });
		}
		const domain = new RegExp(`^/v1/apps/${APP_ID}/domains/(.+)$`).exec(url.pathname);
		if (method === "GET" && domain) {
			const hostname = decodeURIComponent(domain[1]!);
			if (declaredHostnames.has(hostname)) return json(200, { hostname, status: "active" });
			return json(404, { detail: { code: "DOMAIN_NOT_FOUND", message: "No such domain." } });
		}
		return json(404, {
			detail: { code: "NOT_FOUND", message: `No route ${method} ${url.pathname}` },
		});
	};
	return fetchImpl as typeof fetch;
}

function createProvider(calls?: RecordedCall[], declaredHostnames?: Set<string>) {
	return new FlooProviderAdapter({
		apiKey: "test-floo-key",
		fetch: fakeFlooApi(calls, declaredHostnames),
		now: () => NOW,
	});
}

providerContractTests("floo", () => ({
	provider: createProvider(),
	siteId: SITE_ID,
	releaseId: RELEASE_1,
	bundle,
}));

describe("floo provider", () => {
	it("creates one Floo-hosted app per site and reuses it", async () => {
		const calls: RecordedCall[] = [];
		const provider = createProvider(calls);
		await provider.ensureSite({ siteId: SITE_ID, idempotencyKey: "ensure-1" });
		await provider.ensureSite({ siteId: SITE_ID, idempotencyKey: "ensure-2" });
		const creates = calls.filter((call) => call.method === "POST" && call.path === "/v1/apps");
		expect(creates).toHaveLength(1);
		expect(creates[0]?.body).toEqual({
			name: FlooProviderAdapter.appNameForSite(SITE_ID),
			access_mode: "public",
			source: { kind: "floo" },
		});
		expect(calls.every((call) => call.authorization === "Bearer test-floo-key")).toBe(true);
	});

	it("fails setHostname until the domain is declared in floo.app.toml", async () => {
		const provider = createProvider([], new Set());
		await provider.ensureSite({ siteId: SITE_ID, idempotencyKey: "ensure" });
		const reference = await provider.setHostname({
			siteId: SITE_ID,
			hostname: "site.example.test",
			idempotencyKey: "hostname",
		});
		expect(await provider.getOperation(reference.operationId)).toMatchObject({
			status: "failed",
			error: { code: "HOSTNAME_NOT_DECLARED", retryable: false },
		});
	});

	it("rejects a bundle whose source revision is not a commit SHA", async () => {
		const provider = createProvider();
		await provider.ensureSite({ siteId: SITE_ID, idempotencyKey: "ensure" });
		const reference = await provider.deployRelease({
			siteId: SITE_ID,
			releaseId: RELEASE_1,
			bundle: { ...bundle, sourceRevision: "source-revision-1" },
			idempotencyKey: "deploy",
		});
		expect(await provider.getOperation(reference.operationId)).toMatchObject({
			status: "failed",
			error: { code: "INVALID_SOURCE_REVISION", retryable: false },
		});
	});

	it("reads the API key from FLOO_KEY", () => {
		expect(() => flooProviderFromEnv({})).toThrow("FLOO_KEY is not set.");
		expect(flooProviderFromEnv({ FLOO_KEY: "key" })).toBeInstanceOf(FlooProviderAdapter);
	});
});
