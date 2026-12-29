import { picksEvent } from "../../src/shared/page-picks.js";

Object.assign(globalThis, {
	said: [
		"</script><!-- <script>",
		picksEvent({ type: "escape" }).source,
		"naïve “bun” 🌞",
		/^[🌞]$/u.test("🌞"),
	],
});
