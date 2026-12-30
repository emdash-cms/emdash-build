import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuilderAgent } from "../src/worker/agent.js";
import {
	createGuestToken,
	hashGuestToken,
	serializeGuestCookie,
} from "../src/worker/project-auth.js";
import type { ProjectCatalog } from "../src/worker/project-catalog.js";
import type { Sandbox } from "../src/worker/sandbox.js";

const testEnv = env as typeof env & {
	AUTH_DB: D1Database;
	TEST_MIGRATIONS: D1Migration[];
	BuilderAgent: DurableObjectNamespace<BuilderAgent>;
	ProjectCatalog: DurableObjectNamespace<ProjectCatalog>;
	Sandbox: DurableObjectNamespace<Sandbox>;
};

const ID = "99999999-9999-4999-8999-999999999999";
const APP = "http://localhost:5175";
const PREVIEW = `http://4321-${ID}-tok.localhost:5175`;

type Site = (request: Request) => Response | Promise<Response>;

/** EmDash's own sign-in, as its dev server answers it. */
const signsIn: Site = () => {
	const headers = new Headers({ "Content-Type": "application/json" });
	headers.append("Set-Cookie", "astro-session=owner-session; Path=/; HttpOnly; SameSite=Lax");
	return new Response('{"data":{"success":true}}', { headers });
};

async function guest() {
	const token = createGuestToken();
	const key = await hashGuestToken(token);
	await testEnv.ProjectCatalog.getByName(key).authorizeActiveGuest(key);
	return { key, cookie: serializeGuestCookie(token, false).split(";", 1)[0]! };
}

/** The project's site, answered by `site`; a stopped container when it is undefined. */
async function serve(site: Site | undefined) {
	const seen: Request[] = [];
	await runInDurableObject(testEnv.Sandbox.getByName(ID), async (instance) => {
		Reflect.set(instance, "adminAnswerMs", 200);
		Reflect.set(instance, "container", () => ({
			running: Boolean(site),
			getTcpPort: () => ({
				fetch: async (input: RequestInfo, init?: RequestInit) => {
					const request = new Request(input, init);
					seen.push(request);
					const gaveUp = new Promise<never>((_, reject) => {
						const signal = init?.signal;
						signal?.addEventListener("abort", () => reject(signal.reason));
					});
					return Promise.race([site!(request), gaveUp]);
				},
			}),
		}));
		await instance.exposePort(4321, { hostname: "localhost", token: "tok" });
	});
	return seen;
}

async function project(ownerKey: string) {
	await runInDurableObject(testEnv.BuilderAgent.getByName(ID), async (agent) => {
		await agent.initializeOwnership(ownerKey);
		agent.setState({ ...agent.state, previewUrl: `${PREVIEW}/` });
	});
}

const openAdmin = (cookie?: string, path = "/_emdash/admin", id = ID) =>
	exports.default.fetch(
		new Request(`${APP}/api/projects/${id}/admin?path=${encodeURIComponent(path)}`, {
			headers: cookie ? { Cookie: cookie } : {},
			redirect: "manual",
		}),
	);

const follow = (response: Response, init: RequestInit = {}) =>
	exports.default.fetch(
		new Request(response.headers.get("Location")!, { redirect: "manual", ...init }),
	);

/** The problem the page names to the builder around it. */
async function problem(response: Response) {
	return /"problem":"([a-z-]+)"/.exec(await response.text())?.[1];
}

describe("opening a site's Admin", () => {
	beforeEach(async () => {
		await reset();
		await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
	});
	afterEach(() => vi.useRealTimers());

	it("signs in the guest who made the site and lands on the page they asked for", async () => {
		const owner = await guest();
		await project(owner.key);
		const seen = await serve(signsIn);

		const opened = await openAdmin(owner.cookie, "/_emdash/admin/media?view=grid#top");
		expect(opened.status).toBe(302);
		expect(opened.headers.get("Cache-Control")).toBe("no-store");
		expect(new URL(opened.headers.get("Location")!).origin).toBe(PREVIEW);
		// The session is the preview's alone, and travels in no URL.
		expect(opened.headers.get("Set-Cookie")).toBeNull();
		expect(opened.headers.get("Location")).not.toContain("owner-session");

		const landed = await follow(opened);
		expect(landed.status).toBe(302);
		expect(landed.headers.get("Location")).toBe(`${PREVIEW}/_emdash/admin/media?view=grid#top`);
		expect(landed.headers.get("Set-Cookie")).toContain("astro-session=owner-session");

		expect(seen.map((request) => new URL(request.url).pathname)).toEqual([
			"/_emdash/api/auth/dev-bypass",
		]);
	});

	it("keeps to one EmDash session, however often Admin opens", async () => {
		const owner = await guest();
		await project(owner.key);
		let sessions = 0;
		// As Astro does: a known session keeps its id, and any other request gets a new one.
		await serve((request) => {
			const id = /astro-session=(\w+)/.exec(request.headers.get("Cookie") ?? "")?.[1];
			return new Response("{}", {
				headers: { "Set-Cookie": `astro-session=${id ?? `s${++sessions}`}; Path=/; HttpOnly` },
			});
		});
		for (let visit = 0; visit < 3; visit++) {
			const landed = await follow(await openAdmin(owner.cookie));
			expect(landed.headers.get("Set-Cookie")).toContain("astro-session=s1;");
		}
	});

	it("opens Admin once per ticket", async () => {
		const owner = await guest();
		await project(owner.key);
		await serve(signsIn);
		const opened = await openAdmin(owner.cookie);

		expect((await follow(opened)).headers.get("Set-Cookie")).toContain("astro-session=");
		const again = await follow(opened);
		expect(again.status).toBe(404);
		expect(again.headers.get("Set-Cookie")).toBeNull();
	});

	it("refuses a ticket left unused", async () => {
		const owner = await guest();
		await project(owner.key);
		await serve(signsIn);
		const opened = await openAdmin(owner.cookie);

		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
		const late = await follow(opened);
		expect(late.status).toBe(404);
		expect(late.headers.get("Set-Cookie")).toBeNull();
	});

	it("refuses everyone else, without asking the site", async () => {
		const owner = await guest();
		await project(owner.key);
		const seen = await serve(signsIn);
		const other = await guest();

		for (const cookie of [undefined, other.cookie, `${owner.cookie}0`]) {
			const response = await openAdmin(cookie);
			expect(response.status).toBe(403);
			expect(await problem(response)).toBe("not-owner");
		}
		// The way in that anyone with the preview's address could use.
		const direct = await exports.default.fetch(
			new Request(`${PREVIEW}/_emdash/api/auth/dev-bypass?redirect=/_emdash/admin`),
		);
		expect(direct.status).toBe(404);
		expect(direct.headers.get("Set-Cookie")).toBeNull();
		expect(seen).toEqual([]);
	});

	it.each([
		["the editor is stopped", undefined, "starting"],
		[
			"the site is not listening yet",
			() => {
				throw new Error("The container is not listening in the TCP address 10.0.0.1:4321");
			},
			"starting",
		],
		["the site never answers", () => new Promise<Response>(() => {}), "starting"],
		["EmDash refuses", () => new Response("no", { status: 500 }), "failed"],
		["EmDash gives no session", () => new Response("{}"), "failed"],
	] satisfies [string, Site | undefined, string][])(
		"says what went wrong when %s",
		async (_, site, expected) => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const owner = await guest();
			await project(owner.key);
			await serve(site);

			const response = await openAdmin(owner.cookie);
			expect(response.status).toBe(503);
			expect(response.headers.get("Content-Type")).toContain("text/html");
			expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
			expect(await problem(response)).toBe(expected);
		},
	);

	it.each(["https://elsewhere.test/", "//elsewhere.test/", "/\\elsewhere.test"])(
		"never leaves the site for %s",
		async (path) => {
			const owner = await guest();
			await project(owner.key);
			await serve(signsIn);
			expect((await openAdmin(owner.cookie, path)).status).toBe(400);
		},
	);

	it("stays on the site for a path that reads as another one", async () => {
		const owner = await guest();
		await project(owner.key);
		await serve(signsIn);
		const landed = await follow(await openAdmin(owner.cookie, "/.//elsewhere.test/"));
		expect(new URL(landed.headers.get("Location")!, PREVIEW).origin).toBe(PREVIEW);
	});

	it("lets Edit this page open in the browser tab", async () => {
		const owner = await guest();
		await project(owner.key);
		await serve(signsIn);
		const back = encodeURIComponent(`/s/${ID}`);

		const opened = await openAdmin(owner.cookie, `/work?__emdash_build_return=${back}`);
		// A preview opens as a whole page only with this marker.
		const landed = await follow(opened, { headers: { "Sec-Fetch-Dest": "document" } });
		expect(landed.status).toBe(302);
		const page = new URL(landed.headers.get("Location")!, PREVIEW);
		expect(page.pathname).toBe("/work");
		expect(page.searchParams.get("__emdash_build_return")).toBe(`/s/${ID}`);
		expect(landed.headers.get("Set-Cookie")).toContain("astro-session=");
	});
});
