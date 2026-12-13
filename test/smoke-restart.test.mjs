import { afterEach, expect, it, vi } from "vitest";

const previewUrl = "http://4321-project-preview.localhost:5173/";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.resetModules();
});

function rehearse(restartedPage) {
	const rounds = [];
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	vi.stubEnv("EMDASH_SMOKE_URL", "http://localhost:5173");
	vi.stubGlobal("fetch", async (input) => {
		const url = new URL(input);
		if (url.pathname === "/api/project-session") {
			return Response.json({ projectId: "project" }, { headers: { "Set-Cookie": "session=test" } });
		}
		if (url.pathname.startsWith("/api/projects/project/validation/")) {
			return Response.json({ previewUrl, success: true, bytes: 100 });
		}
		if (url.href === previewUrl) return new Response(null, { status: 503 });
		expect(url.origin).toBe(new URL(previewUrl).origin);
		const round = url.searchParams.get("smoke-audit");
		rounds.push(round);
		if (round === "restart-2" && restartedPage) return restartedPage;
		return new Response(`<main><h1>Bakery</h1><script>const run = "${round}"</script></main>`, {
			headers: { "Content-Type": "text/html" },
		});
	});
	return import("../scripts/smoke-restart.mjs").then(() => ({
		rounds,
		report: JSON.parse(log.mock.calls.at(-1)[0]),
	}));
}

it("checks a fresh copy of the same page after resuming and restarting", async () => {
	const { rounds, report } = await rehearse();
	expect(rounds).toEqual(["provision", "resume", "restart-1", "restart-2"]);
	expect(report.ok).toBe(true);
	expect(report.restarts).toHaveLength(2);
	expect(report.captures).toHaveLength(2);
});

it.each([
	["<main>Bakery</main>", { "X-EmDash-Preview-Cache": "STALE" }, /cached page/],
	["<main>Different site</main>", {}, /content changed/],
	["<main><style>body{}</style></main>", {}, /no main content/],
])("refuses a misleading 200 response after restart (%s)", async (body, headers, error) => {
	const response = new Response(body, { headers: { "Content-Type": "text/html", ...headers } });
	await expect(rehearse(response)).rejects.toThrow(error);
});
