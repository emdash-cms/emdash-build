import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import page from "../src/page/main.ts?script";
import tricky from "./fixtures/page-script.ts?script";

describe("a script to put into a page", () => {
	it("is one script that runs, whatever its text says", () => {
		const context: Record<string, unknown> = {};
		runInNewContext(tricky, context);
		expect(context.said).toEqual([
			"</script><!-- <script>",
			"emdash-preview",
			"naïve “bun” 🌞",
			true,
		]);
	});

	it.each([
		["picking on the page", page],
		["awkward text", tricky],
	])("cannot end the element it is in, and reads the same in any encoding: %s", (_, script) => {
		expect(script).not.toMatch(/<\/?script|<!--/i);
		expect(script).toMatch(/^[\0-\x7f]+$/);
		expect(script).not.toContain("import ");
	});
});
