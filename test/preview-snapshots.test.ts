import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PreviewSnapshots } from "../src/worker/preview-snapshots.js";

/** Durable Object SQL over node:sqlite, as far as PreviewSnapshots uses it. */
function sql() {
	const db = new DatabaseSync(":memory:");
	return {
		exec(query: string, ...bindings: unknown[]) {
			const args = bindings.map((value) =>
				value instanceof ArrayBuffer ? new Uint8Array(value) : value,
			);
			const statement = db.prepare(query);
			const rows = /^\s*(SELECT|PRAGMA)/i.test(query)
				? statement.all(...(args as never[]))
				: (statement.run(...(args as never[])), []);
			return { toArray: () => rows, one: () => rows[0] };
		},
	} as unknown as SqlStorage;
}

const ID = "77777777-7777-4777-8777-777777777777";

function snapshots(live: (request: Request) => Response) {
	const previews = new PreviewSnapshots({
		sql: sql(),
		waitUntil: () => {},
		forwardLive: async (request) => live(request),
		renderCanonical: async (path) => live(new Request(new URL(path, "http://localhost:4321"))),
		validatePortToken: async (port, token) => port === 4321 && token === "tok",
	});
	const get = (path: string, headers: Record<string, string>, method = "GET") =>
		previews.fetch(
			new Request(`https://4321-${ID}-tok.build.emdashcms.com${path}`, {
				method,
				headers: {
					"x-sandbox-preview-proxy": "1",
					"x-sandbox-preview-port": "4321",
					"x-sandbox-preview-token": "tok",
					...headers,
				},
			}),
		);
	return { previews, get };
}

const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html" } });

describe("preview snapshots of partial HTML", () => {
	it("passes a fragment a page fetches through, without caching it", async () => {
		const { previews, get } = snapshots(() => html("<li>Menu</li>"));

		const response = await get("/partials/menu", { Accept: "*/*", "Sec-Fetch-Dest": "empty" });

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("<li>Menu</li>");
		expect(previews.hasCachedPreview("/partials/menu")).toBe(false);
	});

	it("never caches a server island or an action", async () => {
		const { previews, get } = snapshots(() => html("<div>Cart: 2</div>"));

		// Even asked for as HTML by a client without fetch metadata.
		for (const path of ["/_server-islands/Cart?e=default&p=&s=", "/_actions/subscribe"]) {
			const response = await get(path, { Accept: "text/html" });
			expect(response.status, path).toBe(200);
		}
		expect(previews.hasCachedPreview("/_server-islands/Cart?e=default&p=&s=")).toBe(false);
	});

	it("still refuses a cut-off page a script fetches, as a client router does", async () => {
		const { get } = snapshots(() => html("<!doctype html><html><body><h1>Half"));

		const response = await get("/about", { Accept: "text/html", "Sec-Fetch-Dest": "empty" });

		expect(response.status).toBe(503);
	});

	it("serves a page larger than a snapshot can hold, live", async () => {
		const page = `<!doctype html><html><body><p>${"x".repeat(1_200_000)}</p></body></html>`;
		const { previews, get } = snapshots(() => html(page));

		const response = await get("/long", { Accept: "text/html", "Sec-Fetch-Dest": "document" });

		expect(response.status).toBe(200);
		expect((await response.text()).length).toBe(page.length);
		expect(previews.hasCachedPreview("/long")).toBe(false);
	});

	it("still refuses an incomplete page someone navigates to", async () => {
		const { get } = snapshots(() => html("<!doctype html><html><body><h1>Half"));

		const response = await get("/broken", { Accept: "text/html", "Sec-Fetch-Dest": "document" });

		expect(response.status).toBe(503);
	});
});

describe("preview snapshots while the editor is down", () => {
	const PAGE = "<!doctype html><html><body><h1>Saved home</h1></body></html>";
	const document = { Accept: "text/html", "Sec-Fetch-Dest": "iframe" };
	const signedIn = { ...document, Cookie: "astro-session=s" };
	/** The Sandbox's answer while its container is stopped or its dev server is starting. */
	const stopped = (message: string) =>
		new Response(message, {
			status: 503,
			headers: { "Cache-Control": "no-store", "X-EmDash-Sandbox": "stopped" },
		});

	it("gives a signed-in viewer the last good page while the editor is stopped or starting", async () => {
		let live = () => html(PAGE);
		const { previews, get } = snapshots(() => live());
		await get("/", document);

		for (const message of [
			"The preview is paused.",
			"The preview is starting. Try again shortly.",
		]) {
			live = () => stopped(message);
			const response = await get("/", signedIn);
			expect(response.status, message).toBe(200);
			// Nothing changed since it was saved, so it is current and the preview does not retry it.
			expect(response.headers.get("X-EmDash-Preview-Cache")).toBe("HIT");
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(await response.text()).toBe(PAGE);
			expect((await get("/", signedIn, "HEAD")).status).toBe(200);
		}

		// After a change it is only the last good page.
		await previews.refreshPreviews([], { invalidate: true });
		const older = await get("/", signedIn);
		expect(older.headers.get("X-EmDash-Preview-Cache")).toBe("STALE");
		expect(await older.text()).toBe(PAGE);
		// A cookie-free HEAD, which asks the editor about an older page, gets it too.
		const head = await get("/", document, "HEAD");
		expect(head.status).toBe(200);
		expect(head.headers.get("X-EmDash-Preview-Cache")).toBe("STALE");
	});

	it("still sends a signed-in viewer the live page once the editor is up", async () => {
		let live = () => html(PAGE);
		const { get } = snapshots(() => live());
		await get("/", document);
		live = () => html("<!doctype html><html><body><h1>Live home</h1></body></html>");

		const response = await get("/", signedIn);

		expect(response.headers.get("X-EmDash-Preview-Cache")).toBeNull();
		expect(await response.text()).toContain("Live home");
	});

	it("passes the editor's absence through when there is no saved page to give", async () => {
		let live = () => html(PAGE);
		const { previews, get } = snapshots(() => live());
		await get("/", document);
		await get("/about.html", document);
		expect(previews.hasCachedPreview("/about.html")).toBe(true);
		live = () => stopped("The preview is starting. Try again shortly.");

		// A page never saved.
		const unsaved = await get("/about", signedIn);
		expect(unsaved.status).toBe(503);
		expect(unsaved.headers.get("X-EmDash-Sandbox")).toBe("stopped");
		// A saved path asked for as something other than a page.
		const image = await get("/about.html", {
			Accept: "image/avif,image/*",
			"Sec-Fetch-Dest": "image",
			Cookie: "astro-session=s",
		});
		expect(image.status).toBe(503);
	});

	it("gives the saved page only to a request with the preview's token", async () => {
		let live = () => html(PAGE);
		const { previews, get } = snapshots(() => live());
		await get("/", document);
		const request = (token: string) =>
			new Request(`https://4321-${ID}-tok.build.emdashcms.com/`, {
				headers: {
					"x-sandbox-preview-proxy": "1",
					"x-sandbox-preview-port": "4321",
					"x-sandbox-preview-token": token,
					...signedIn,
				},
			});
		live = () => stopped("The preview is paused.");

		expect((await previews.fetch(request("wrong"))).status).toBe(503);
		expect((await previews.fetch(request("tok"))).status).toBe(200);
	});

	it("never replays the Sandbox's own signals from a saved page", async () => {
		const { get } = snapshots(
			() =>
				new Response(PAGE, {
					headers: {
						"Content-Type": "text/html",
						"X-EmDash-Sandbox": "stopped",
						"X-EmDash-Preview-Cache": "STALE",
					},
				}),
		);
		await get("/", document);

		const saved = await get("/", document);

		expect(saved.headers.get("X-EmDash-Preview-Cache")).toBe("HIT");
		expect(saved.headers.has("X-EmDash-Sandbox")).toBe(false);
	});

	it("passes the site's own errors through, saved page or not", async () => {
		let live = () => html(PAGE);
		const { get } = snapshots(() => live());
		await get("/", document);
		live = () => new Response("Maintenance", { status: 503 });

		const response = await get("/", signedIn);

		expect(response.status).toBe(503);
		expect(await response.text()).toBe("Maintenance");
	});
});

describe("preview renders", () => {
	it("renders a path with repeated slashes inside it under the key a visit stores", async () => {
		const rendered: string[] = [];
		const previews = new PreviewSnapshots({
			sql: sql(),
			waitUntil: () => {},
			forwardLive: async () => html("<!doctype html><html><body>live</body></html>"),
			renderCanonical: async (cachePath) => {
				rendered.push(cachePath);
				return html("<!doctype html><html><body>rendered</body></html>");
			},
			validatePortToken: async () => true,
		});

		await previews.refreshPreview("/docs//intro?tab=1");

		expect(rendered).toEqual(["/docs//intro?tab=1"]);
	});

	it.each([
		"//localhost:4321/_emdash/api/setup/dev-bypass?token=1",
		"/_emdash/api/setup/dev-bypass?token=1",
		"/_emdash/api/setup/dev-reset.html",
		"/x/%2e%2e/_emdash-build/scheduled-publishes",
	])(
		"never renders %s, which would run a dev-only route from inside the container",
		async (path) => {
			const rendered: string[] = [];
			const previews = new PreviewSnapshots({
				sql: sql(),
				waitUntil: () => {},
				forwardLive: async () => html("<!doctype html><html><body>live</body></html>"),
				renderCanonical: async (cachePath) => {
					rendered.push(cachePath);
					return html("<!doctype html><html><body>rendered</body></html>");
				},
				validatePortToken: async () => true,
			});

			await previews.refreshPreview(path);

			expect(rendered.filter((cachePath) => cachePath.includes("_emdash"))).toEqual(
				path.startsWith("//") ? ["/localhost:4321/_emdash/api/setup/dev-bypass?token=1"] : [],
			);
		},
	);

	it("gives up on a render that never answers, so the route can render again", async () => {
		const page = "<!doctype html><html><body><h1>Home</h1></body></html>";
		const signals: AbortSignal[] = [];
		const previews = new PreviewSnapshots({
			sql: sql(),
			waitUntil: () => {},
			forwardLive: async () => html(page),
			renderCanonical: (_path, signal) => {
				signals.push(signal);
				// The first never answers, even to the abort, as a wedged container would not.
				return signals.length === 1 ? new Promise<Response>(() => {}) : Promise.resolve(html(page));
			},
			validatePortToken: async () => true,
		});
		Reflect.set(previews, "renderTimeoutMs", 20);

		const stuck = await Promise.race([
			previews.refreshPreview("/"),
			new Promise((resolve) => setTimeout(() => resolve("still rendering"), 1_000)),
		]);

		expect(stuck).toMatchObject({ success: false, error: expect.stringMatching(/did not render/) });
		expect(signals[0]?.aborted).toBe(true);
		await expect(previews.refreshPreview("/")).resolves.toMatchObject({ success: true });
		expect(previews.previewSnapshotState("/")).toBe("current");
	});
});
