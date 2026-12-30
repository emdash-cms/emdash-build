import { expect } from "vitest";

const ACCOUNT_ID = "0".repeat(32);
const API_TOKEN = "local-wfp-rehearsal-token";
const NAMESPACE = "local-wfp-rehearsal";
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers`;
const SCRIPTS = `${API}/dispatch/namespaces/${NAMESPACE}/scripts/`;

type AssetManifest = Record<string, { hash: string; size: number }>;
type UploadedAsset = { base64: string; contentType: string };
type UploadSession = {
	script: string;
	manifest: AssetManifest;
	assets: Record<string, UploadedAsset>;
};

interface ScriptMetadata {
	main_module: string;
	compatibility_date: string;
	compatibility_flags: string[];
	bindings: Array<{ name: string; type: string; text?: string }>;
	assets: { jwt: string; config: { run_worker_first: boolean } };
}

function assetBindingModule(mainModule: string) {
	return `import uploaded from ${JSON.stringify("./" + mainModule)};
export default {
	fetch(request, { assets, unavailable, ...bindings }, ctx) {
		return uploaded.fetch(request, {
			...bindings,
			ASSETS: {
				fetch(request) {
					if (unavailable) return new Response(null, { status: 503 });
					const asset = assets[new URL(request.url).pathname];
					if (!asset) return new Response(null, { status: 404 });
					const body = request.method === "HEAD"
						? null
						: Uint8Array.from(atob(asset.base64), character => character.charCodeAt(0));
					return new Response(body, { headers: { "content-type": asset.contentType } });
				}
			}
		}, ctx);
	}
};
`;
}

export function localWfpUpload(loader: WorkerLoader) {
	const sessions = new Map<string, UploadSession>();
	const completed = new Map<string, UploadSession>();
	const scripts = new Map<string, WorkerLoaderWorkerCode>();
	const uploadedScripts: string[] = [];
	const unavailableAssets = new Set<string>();

	const dispatcher: DispatchNamespace = {
		get(script) {
			const code = scripts.get(script);
			if (!code) throw new Error(`Unknown local dispatch script: ${script}`);
			return loader.load(code).getEntrypoint();
		},
	};

	async function uploadFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const request = new Request(input, init);
		const authorization = request.headers.get("authorization");
		if (request.url.startsWith(SCRIPTS) && request.url.endsWith("/assets-upload-session")) {
			expect(request.method).toBe("POST");
			expect(authorization).toBe(`Bearer ${API_TOKEN}`);
			const script = request.url.slice(SCRIPTS.length, -"/assets-upload-session".length);
			const { manifest } = await request.json<{ manifest: AssetManifest }>();
			const jwt = `session-${sessions.size + 1}`;
			sessions.set(`Bearer ${jwt}`, { script, manifest, assets: {} });
			return Response.json({
				success: true,
				result: { jwt, buckets: [[...new Set(Object.values(manifest).map(({ hash }) => hash))]] },
			});
		}
		if (request.url === `${API}/assets/upload?base64=true`) {
			expect(request.method).toBe("POST");
			const session = sessions.get(authorization ?? "");
			if (!session) throw new Error("Asset upload lacked an issued local session token.");
			const files = await request.formData();
			expect([...files.keys()].sort()).toEqual(
				[...new Set(Object.values(session.manifest).map(({ hash }) => hash))].sort(),
			);
			for (const [path, { hash, size }] of Object.entries(session.manifest)) {
				const file = files.get(hash);
				if (!(file instanceof File)) throw new Error(`Missing asset upload for ${path}.`);
				expect(file.name).toBe(hash);
				const base64 = await file.text();
				expect(atob(base64)).toHaveLength(size);
				session.assets[path] = { base64, contentType: file.type };
			}
			const jwt = `completion-${completed.size + 1}`;
			completed.set(jwt, session);
			return Response.json({ success: true, result: { jwt } }, { status: 201 });
		}
		if (request.url.startsWith(SCRIPTS) && request.method === "PUT") {
			expect(authorization).toBe(`Bearer ${API_TOKEN}`);
			const script = request.url.slice(SCRIPTS.length);
			const form = await request.formData();
			const metadataFile = form.get("metadata");
			if (!(metadataFile instanceof File)) throw new Error("Missing multipart Worker metadata.");
			expect(metadataFile.type).toBe("application/json");
			const metadata = JSON.parse(await metadataFile.text()) as ScriptMetadata;
			expect(metadata.bindings).toEqual([
				{ type: "plain_text", name: "EMDASH_RELEASE_ID", text: expect.any(String) },
				{ type: "plain_text", name: "EMDASH_UPLOAD_DIGEST", text: expect.any(String) },
				{ type: "assets", name: "ASSETS" },
			]);
			expect(metadata.assets.config.run_worker_first).toBe(true);
			const session = completed.get(metadata.assets.jwt);
			if (session?.script !== script) throw new Error("Worker upload lacked matching asset bytes.");

			const modules: Record<string, WorkerLoaderModule> = {};
			for (const [name, file] of form) {
				if (name === "metadata") continue;
				if (!(file instanceof File)) throw new Error(`Missing Worker module ${name}.`);
				expect(file.type).toBe("application/javascript+module");
				modules[name] = { js: await file.text() };
			}
			const textBindings = metadata.bindings
				.filter(({ type }) => type === "plain_text")
				.map(({ name, text }) => [name, text]);
			uploadedScripts.push(script);
			scripts.set(script, {
				mainModule: "local-asset-binding.js",
				modules: { ...modules, "local-asset-binding.js": assetBindingModule(metadata.main_module) },
				compatibilityDate: metadata.compatibility_date,
				compatibilityFlags: metadata.compatibility_flags,
				env: {
					...Object.fromEntries(textBindings),
					assets: session.assets,
					unavailable: unavailableAssets.has(script),
				},
				globalOutbound: null,
			});
			return Response.json({ success: true });
		}
		throw new Error(
			`Unexpected outbound request in WfP rehearsal: ${request.method} ${request.url}`,
		);
	}

	return {
		bindings: {
			WFP_RUNTIME: undefined,
			WFP_ACCOUNT_ID: ACCOUNT_ID,
			WFP_API_TOKEN: API_TOKEN,
			WFP_DISPATCH_NAMESPACE: NAMESPACE,
			WFP_DISPATCHER: dispatcher,
		},
		uploadFetch,
		uploadedScripts,
		unavailableAssets,
	};
}
