import { describe, expect, it, vi } from "vitest";
import {
	parsePreviewHost,
	publicPreviewLocation,
	routePreviewRequest,
} from "../src/worker/preview-router.js";
import { SITE_DEV_ONLY_ROUTES } from "../src/worker/site-dev-routes.js";

const ID = "77777777-7777-4777-8777-777777777777";
const HOST = "build.emdashcms.com";

describe("preview hosts", () => {
	it("names the port, project and token of a preview URL", () => {
		expect(
			parsePreviewHost(new URL(`https://4321-${ID}-a1b2c3d4e5f60718.${HOST}/work`), HOST),
		).toEqual({
			port: 4321,
			sandboxId: ID,
			token: "a1b2c3d4e5f60718",
		});
		// Hostnames are case-insensitive.
		expect(
			parsePreviewHost(
				new URL(`https://4321-${ID.toUpperCase()}-TOKEN.BUILD.emdashcms.com/`),
				HOST,
			),
		).toMatchObject({
			sandboxId: ID,
			token: "token",
		});
		// Local development serves previews under localhost names.
		expect(parsePreviewHost(new URL(`http://4321-${ID}-tok.localhost:5173/`), HOST)).toMatchObject({
			port: 4321,
		});
		expect(
			parsePreviewHost(new URL(`http://4321-${ID}-tok.emdash.localhost:5173/`), HOST),
		).toMatchObject({ port: 4321 });
	});

	it.each([
		["another zone", `https://4321-${ID}-tok.example.com/`],
		["a nested subdomain", `https://x.4321-${ID}-tok.${HOST}/`],
		["the app host itself", `https://${HOST}/`],
		["an id that is not a project id", `https://4321-project-tok.${HOST}/`],
		["the control-plane port", `https://3000-${ID}-tok.${HOST}/`],
		["a privileged port", `https://0080-${ID}-tok.${HOST}/`],
		["a token longer than 16 characters", `https://4321-${ID}-${"a".repeat(17)}.${HOST}/`],
		["a token with other characters", `https://4321-${ID}-to-k.${HOST}/`],
		["a port with a leading zero", `https://04321-${ID}-tok.${HOST}/`],
	])("ignores %s", (_, url) => {
		expect(parsePreviewHost(new URL(url), HOST)).toBeUndefined();
	});

	it("reads a fully qualified host with its trailing dot", () => {
		expect(parsePreviewHost(new URL(`https://4321-${ID}-tok.${HOST}./`), HOST)).toMatchObject({
			port: 4321,
			token: "tok",
		});
	});

	it("still serves local previews and leaves other hosts alone without a preview hostname", () => {
		expect(
			parsePreviewHost(new URL(`http://4321-${ID}-tok.localhost:5173/`), undefined as never),
		).toMatchObject({ port: 4321 });
		expect(
			parsePreviewHost(new URL("https://build.example.com/"), undefined as never),
		).toBeUndefined();
	});
});

describe("preview routing", () => {
	function sandbox(response: Response | Error = new Response("ok")) {
		const fetch = vi.fn(async (_request: Request) => {
			if (response instanceof Error) throw response;
			return response;
		});
		const getByName = vi.fn(() => ({ fetch }));
		return { fetch, getByName, env: { PREVIEW_HOSTNAME: HOST, Sandbox: { getByName } } as never };
	}

	it("forwards a preview request to its Sandbox with trusted routing headers", async () => {
		const { fetch, getByName, env } = sandbox();
		const response = await routePreviewRequest(
			new Request(`https://4321-${ID}-tok.${HOST}/about?x=1`, {
				headers: {
					Accept: "text/html",
					"x-sandbox-preview-port": "3000",
					"x-sandbox-preview-token": "forged",
					"x-sandbox-preview-sandbox-id": "someone-else",
				},
			}),
			env,
		);

		expect(await response?.text()).toBe("ok");
		expect(getByName).toHaveBeenCalledWith(ID);
		const forwarded = fetch.mock.calls[0]![0];
		expect(forwarded.url).toBe(`https://4321-${ID}-tok.${HOST}/about?x=1`);
		expect(Object.fromEntries(forwarded.headers)).toMatchObject({
			accept: "text/html",
			"x-sandbox-preview-proxy": "1",
			"x-sandbox-preview-port": "4321",
			"x-sandbox-preview-token": "tok",
			"x-sandbox-preview-sandbox-id": ID,
		});
	});

	it.each(
		[...SITE_DEV_ONLY_ROUTES, "/_emdash/api/auth/dev-bypass"].flatMap((route) => {
			const cut = route.lastIndexOf("/");
			const [head, tail] = [route.slice(0, cut), route.slice(cut + 1)];
			return [
				route,
				`/${route}`,
				`${head}%5C${tail}`,
				`${head}/%252e/${tail}/`,
				route.toUpperCase(),
				`${route}.html`,
				`${route}/index.html`,
				`${route}.htm%6c`,
			];
		}),
	)("refuses %s without waking the Sandbox", async (path) => {
		const { getByName, env } = sandbox();
		for (const method of ["GET", "POST"]) {
			const response = await routePreviewRequest(
				new Request(`https://4321-${ID}-tok.${HOST}${path}?token=1`, { method }),
				env,
			);
			expect(response?.status).toBe(404);
		}
		expect(getByName).not.toHaveBeenCalled();
	});

	it("refuses a path that will not decode without waking the Sandbox", async () => {
		const { getByName, env } = sandbox();
		const response = await routePreviewRequest(
			new Request(`https://4321-${ID}-tok.${HOST}/100%`),
			env,
		);

		expect(response?.status).toBe(400);
		expect(getByName).not.toHaveBeenCalled();
	});

	it.each([
		"/_emdash/api/setup/status",
		"/_emdash/api/auth/me",
		"/_emdash/api/dev/emails",
		"/blog//first-post",
	])("forwards %s, which is not dev-only", async (path) => {
		const { fetch, env } = sandbox();
		const response = await routePreviewRequest(
			new Request(`https://4321-${ID}-tok.${HOST}${path}`),
			env,
		);

		expect(await response?.text()).toBe("ok");
		expect(fetch.mock.calls[0]![0].url).toBe(`https://4321-${ID}-tok.${HOST}${path}`);
	});

	it("keeps a request's method, body and WebSocket upgrade", async () => {
		const { fetch, env } = sandbox();
		await routePreviewRequest(
			new Request(`https://4321-${ID}-tok.${HOST}/_emdash/api/media`, {
				method: "POST",
				body: "upload",
				redirect: "manual",
			}),
			env,
		);
		await routePreviewRequest(
			new Request(`https://4321-${ID}-tok.${HOST}/`, {
				headers: {
					Upgrade: "websocket",
					Connection: "Upgrade",
					"Sec-WebSocket-Protocol": "vite-hmr",
				},
			}),
			env,
		);

		const [post, upgrade] = fetch.mock.calls.map(([request]) => request);
		expect(post!.method).toBe("POST");
		expect(post!.redirect).toBe("manual");
		expect(await post!.text()).toBe("upload");
		expect(upgrade!.headers.get("Upgrade")).toBe("websocket");
		expect(upgrade!.headers.get("Sec-WebSocket-Protocol")).toBe("vite-hmr");
	});

	it("leaves other hosts to the app", async () => {
		const { getByName, env } = sandbox();
		await expect(
			routePreviewRequest(new Request(`https://${HOST}/s/${ID}`), env),
		).resolves.toBeUndefined();
		expect(getByName).not.toHaveBeenCalled();
	});

	it("answers 500 when the Sandbox call fails", async () => {
		const { env } = sandbox(new Error("Durable Object reset"));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const response = await routePreviewRequest(
				new Request(`https://4321-${ID}-tok.${HOST}/`),
				env,
			);
			expect(response?.status).toBe(500);
		} finally {
			error.mockRestore();
		}
	});
});

describe("redirects out of the container", () => {
	const PUBLIC = `https://4321-${ID}-tok.${HOST}`;

	it("points a redirect at the dev server's own address back at the preview", () => {
		expect(
			publicPreviewLocation(
				"http://localhost:4321/_emdash/admin/login?redirect=%2F_emdash%2Fadmin",
				4321,
				PUBLIC,
			),
		).toBe(`${PUBLIC}/_emdash/admin/login?redirect=%2F_emdash%2Fadmin`);
		// Every spelling of the container's loopback, and either scheme.
		for (const internal of [
			"https://localhost:4321",
			"http://LOCALHOST:4321",
			"http://localhost.:4321",
			"http://127.0.0.1:4321",
			"http://127.1:4321",
			"http://127.8.9.10:4321",
			"http://0.0.0.0:4321",
			"http://[::1]:4321",
			"http://[::]:4321",
			"http://[::ffff:127.0.0.1]:4321",
			"http://user:secret@localhost:4321",
			"//localhost:4321",
			// A scheme without slashes is absolute when it differs from the preview's.
			"http:localhost:4321",
		]) {
			expect(publicPreviewLocation(`${internal}/work/#menu`, 4321, PUBLIC), internal).toBe(
				`${PUBLIC}/work/#menu`,
			);
		}
		// Local development previews keep their dev-server port.
		expect(
			publicPreviewLocation(
				"http://localhost:4321/work",
				4321,
				`http://4321-${ID}-tok.localhost:5173`,
			),
		).toBe(`http://4321-${ID}-tok.localhost:5173/work`);
		// A path that looks like a host stays a path on the preview, never another site.
		for (const path of ["//elsewhere.test/x", "/\\elsewhere.test/x"]) {
			const rewritten = publicPreviewLocation(`http://localhost:4321${path}`, 4321, PUBLIC);
			expect(new URL(rewritten!).origin, path).toBe(PUBLIC);
		}
	});

	it("leaves every other redirect as it is", () => {
		for (const location of [
			"/_emdash/admin/login",
			"work/",
			"?page=2",
			`${PUBLIC}/work`,
			"https://example.test/work",
			// The local preview host is public, not the container's loopback.
			`http://4321-${ID}-tok.localhost:5173/work`,
			// Another port is another service; the preview cannot reach it.
			"http://localhost:8787/work",
			"http://localhost/work",
			"https://localhost/work",
			"mailto:owner@example.test",
			// The preview's own scheme without slashes is a relative path on the preview.
			"https:localhost:4321/work",
			"http://[",
			"",
		]) {
			expect(publicPreviewLocation(location, 4321, PUBLIC), location).toBeUndefined();
		}
	});
});
