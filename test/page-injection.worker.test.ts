import { expect, it } from "vitest";
import { injectPreviewBridge } from "../src/worker/preview-bridge.js";

const get = (path: string, init?: RequestInit) =>
	injectPreviewBridge(
		new Request(`https://4321-project-token.build.emdashcms.com${path}`, init),
		new Response("<html><head><title>Site</title></head><body>Draft</body></html>", {
			headers: { "Content-Type": "text/html" },
		}),
	).text();

it("puts the pointing script on the site's own pages, and tells it who the builder is", async () => {
	const html = await get("/menu?day=1");
	expect(html).toContain("<script data-emdash-page-picks>");
	expect(html).toContain('})("https://build.emdashcms.com")</script>');
	expect(html).toContain("<script data-emdash-preview-bridge>");
	expect(html.match(/<\/script>/g)).toHaveLength(2);
	expect(html).toContain("<title>Site</title></head><body>Draft</body></html>");
});

it("leaves Admin and submitted pages without it", async () => {
	for (const html of [
		await get("/_emdash"),
		await get("/_emdash/content/buns?locale=en"),
		await get("/menu", { method: "POST" }),
	])
		expect(html).not.toContain("data-emdash-page-picks");
});
