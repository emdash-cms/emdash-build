import {
	applyD1Migrations,
	env,
	listDurableObjectIds,
	reset,
	runInDurableObject,
} from "cloudflare:test";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { deriveWfpProviderIdentity, WFP_HEALTH_PATH } from "../src/platform/wfp-release.js";
import { SNAPSHOT_HEALTH_PATH } from "../src/platform/wfp-snapshot-release.js";
import { AccountAuthStore } from "../src/worker/account-auth.js";
import {
	captureStaticSiteSnapshot,
	type StaticSiteSnapshot,
} from "../src/worker/static-site-snapshot.js";
import { localWfpUpload } from "./fixtures/local-wfp-upload.js";

const SITES_HOSTNAME = "sites.test";
const SITE_A = "00000000-0000-4000-8000-0000000000a1";
const SITE_B = "00000000-0000-4000-8000-0000000000b1";
const STYLESHEET = "/_astro/site.css";
const MEDIA_SOURCE = "/_emdash/api/media/file/hero.svg";
const testEnv = env as typeof env & {
	TEST_MIGRATIONS: D1Migration[];
};

function siteFixture(siteId: string, title: string, route: string, color: string) {
	const liveOrigin = `https://s-${siteId.replaceAll("-", "")}.${SITES_HOSTNAME}`;
	const previewOrigin = `https://fixture-${siteId}.preview.test`;
	const css = `body { color: ${color}; }`;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="${color}"/></svg>`;
	const bytes = new TextEncoder().encode(css);
	const buildAsset = { contentType: "text/css", bytes };
	const html = (title: string, body: string) =>
		new Response(
			`<!doctype html><html><head><title>${title}</title><link rel="canonical" href="${previewOrigin}/"><link rel="stylesheet" href="${STYLESHEET}"></head><body>${body}</body></html>`,
			{ headers: { "content-type": "text/html" } },
		);
	const fetch = async (path: string) => {
		if (path === "/")
			return html(
				title,
				`<h1>${title}</h1><a href="${previewOrigin}${route}">Details</a><img src="${MEDIA_SOURCE}" alt="Hero">`,
			);
		if (path === route)
			return new Response(null, {
				status: 308,
				headers: { location: `${previewOrigin}${route}/` },
			});
		if (path === `${route}/`) return html(`${title} details`, '<a href="/">Home</a>');
		if (path === MEDIA_SOURCE)
			return new Response(svg, { headers: { "content-type": "image/svg+xml" } });
		return new Response(null, { status: 404 });
	};
	return {
		title,
		css,
		svg,
		route,
		capture: {
			siteId,
			liveOrigin,
			previewOrigin,
			fetch,
			inspectBuiltAsset: async (path: string) =>
				path === STYLESHEET
					? { contentType: buildAsset.contentType, byteLength: bytes.byteLength }
					: undefined,
			readBuiltAsset: async (path: string) => (path === STYLESHEET ? buildAsset : undefined),
		},
	};
}

async function createProject(siteId: string) {
	const auth = new AccountAuthStore(testEnv.AUTH_DB);
	const attempt = await auth.createLoginAttempt({ returnPath: `/s/${siteId}` });
	const { session, token } = await auth.completeLogin({
		...attempt,
		principal: { kind: "account", issuer: "https://issuer.test", subject: siteId },
	});
	const agent = testEnv.BuilderAgent.getByName(siteId);
	await agent.initializeOwnership(session.ownerKey);
	await testEnv.ProjectCatalog.getByName(session.ownerKey).registerProject(session.ownerKey, {
		id: siteId,
		title: "Static site",
		status: "draft",
		updatedAt: 1,
	});
	return token;
}

async function publish(snapshot: StaticSiteSnapshot, token: string) {
	const agent = testEnv.BuilderAgent.getByName(snapshot.siteId);
	await runInDurableObject(agent, async (instance) => {
		instance.setState({
			...instance.state,
			siteReady: true,
			complete: true,
			initialGeneration: { id: "generation", status: "ready" },
		});
		Reflect.set(instance, "prepareStaticSiteSnapshot", async (origin: string) => {
			expect(origin).toBe(snapshot.liveOrigin);
			return snapshot;
		});
	});
	return exports.default.fetch(
		new Request(`http://localhost/api/projects/${snapshot.siteId}/publish`, {
			method: "POST",
			headers: { Cookie: `emdash_session=${token}`, Origin: "http://localhost" },
		}),
	);
}

function publicRead(origin: string, path: string, method = "GET") {
	return exports.default.fetch(new Request(`${origin}${path}`, { method, redirect: "manual" }));
}

async function expectPublicSite(site: ReturnType<typeof siteFixture>) {
	const { liveOrigin, previewOrigin } = site.capture;
	const home = await publicRead(liveOrigin, "/");
	expect(home.status).toBe(200);
	expect(home.headers.get("content-type")).toBe("text/html");
	expect(home.headers.get("X-EmDash-Proxy")).toBeNull();
	const html = await home.text();
	expect(html).toContain(`<h1>${site.title}</h1>`);
	expect(html).toContain(`href="${liveOrigin}${site.route}"`);
	expect(html).toContain(`href="${liveOrigin}/"`);
	expect(html).toContain(`href="${STYLESHEET}"`);
	expect(html).not.toContain(previewOrigin);
	expect(html).not.toContain("__emdashPreviewBridge");
	expect(html).not.toContain(MEDIA_SOURCE);
	const mediaPath = html.match(/<img src="([^"]+)"/)?.[1];
	expect(mediaPath).toMatch(/^\/__emdash\/snapshot\/[a-f0-9]{64}\.svg$/);
	if (!mediaPath) throw new Error("The live page did not include its uploaded media.");

	const redirect = await publicRead(liveOrigin, site.route);
	expect(redirect.status).toBe(308);
	const location = redirect.headers.get("location");
	expect(location).toBe(`${liveOrigin}${site.route}/`);
	const detail = await publicRead(liveOrigin, new URL(location!).pathname);
	expect(detail.status).toBe(200);
	expect(await detail.text()).toContain(`<title>${site.title} details</title>`);

	const stylesheet = await publicRead(liveOrigin, STYLESHEET);
	expect(stylesheet.status).toBe(200);
	expect(stylesheet.headers.get("content-type")).toBe("text/css");
	expect(await stylesheet.text()).toBe(site.css);
	const media = await publicRead(liveOrigin, mediaPath);
	expect(media.status).toBe(200);
	expect(media.headers.get("content-type")).toBe("image/svg+xml");
	expect(await media.text()).toBe(site.svg);

	return mediaPath;
}

it("publishes two isolated static sites and rolls one back through the local WfP boundary", async () => {
	await reset();
	await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
	const local = localWfpUpload(testEnv.LOADER);
	const bindings = {
		...local.bindings,
		ENABLE_PUBLIC_PUBLISHING: "true",
	};
	const original = Object.getOwnPropertyDescriptors(testEnv);
	const uploadFetch = vi.fn(local.uploadFetch);
	try {
		vi.stubGlobal("fetch", uploadFetch);
		Object.assign(testEnv, bindings);
		const a = siteFixture(SITE_A, "Orchard Journal", "/harvest", "green");
		const b = siteFixture(SITE_B, "Harbor Almanac", "/tides", "navy");
		const broken = siteFixture(SITE_A, "Orchard Unavailable", "/outage", "orange");
		const revised = siteFixture(SITE_A, "Orchard Spring", "/blossoms", "purple");
		const [a1, b1, failed, a2] = await Promise.all([
			captureStaticSiteSnapshot(a.capture),
			captureStaticSiteSnapshot(b.capture),
			captureStaticSiteSnapshot(broken.capture),
			captureStaticSiteSnapshot(revised.capture),
		]);
		const ownerA = await createProject(SITE_A);
		const ownerB = await createProject(SITE_B);
		const publishLive = async (snapshot: StaticSiteSnapshot, token: string) => {
			const response = await publish(snapshot, token);
			const transportError = uploadFetch.mock.settledResults.find(
				({ type }) => type === "rejected",
			);
			if (transportError) throw transportError.value;
			expect(await response.json()).toMatchObject({
				status: "live",
				liveUrl: snapshot.liveOrigin,
				releaseId: snapshot.releaseId,
				sourceRevision: snapshot.sourceRevision,
			});
			expect(response.status).toBe(200);
		};

		const wrongOwner = await publish(a1, ownerB);
		expect(wrongOwner.status).toBe(404);
		expect(await wrongOwner.json()).toMatchObject({ code: "PROJECT_NOT_FOUND" });
		expect(uploadFetch).not.toHaveBeenCalled();
		await publishLive(a1, ownerA);
		await publishLive(b1, ownerB);

		const originA = a.capture.liveOrigin;
		const originB = b.capture.liveOrigin;
		const mediaA = await expectPublicSite(a);
		const mediaB = await expectPublicSite(b);
		for (const [origin, paths] of [
			[
				originA,
				[
					b.route,
					mediaB,
					"/_emdash/admin",
					"/_emdash/api/mcp",
					"/_emdash/api/setup/dev-bypass?token=1",
					MEDIA_SOURCE,
					WFP_HEALTH_PATH,
					SNAPSHOT_HEALTH_PATH,
				],
			],
			[originB, [a.route, mediaA]],
		] as const) {
			for (const path of paths) expect((await publicRead(origin, path)).status).toBe(404);
		}
		expect((await publicRead(originA, "/", "POST")).status).toBe(405);

		const { candidateScript: brokenCandidate, liveScript } = await deriveWfpProviderIdentity(
			SITE_A,
			failed.releaseId,
			SITES_HOSTNAME,
		);
		local.unavailableAssets.add(brokenCandidate);
		const refused = await publish(failed, ownerA);
		expect(refused.status).toBe(503);
		expect(await refused.json()).toMatchObject({
			code: "PUBLISH_FAILED",
			message: expect.stringContaining("health check"),
		});
		await expectPublicSite(a);

		await publishLive(a2, ownerA);
		const mediaA2 = await expectPublicSite(revised);
		expect((await publicRead(originA, mediaA)).status).toBe(404);
		await expectPublicSite(b);

		const beforeRollback = local.uploadedScripts.length;
		await publishLive(a1, ownerA);
		expect(local.uploadedScripts.slice(beforeRollback)).toEqual([liveScript]);
		expect(await expectPublicSite(a)).toBe(mediaA);
		expect((await publicRead(originA, revised.route)).status).toBe(404);
		expect((await publicRead(originA, mediaA2)).status).toBe(404);
		expect(await expectPublicSite(b)).toBe(mediaB);
		expect(await listDurableObjectIds(testEnv.Sandbox)).toEqual([]);
	} finally {
		for (const key of Object.keys(bindings)) {
			const descriptor = original[key];
			if (descriptor) Object.defineProperty(testEnv, key, descriptor);
			else Reflect.deleteProperty(testEnv, key);
		}
		vi.unstubAllGlobals();
	}
});
