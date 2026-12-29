import { noteAbout } from "../../src/shared/page-notes.js";

const things = [{ name: "naïve “bun” 🌞", kind: "text", html: "", at: [0, 0] as [number, number] }];

Object.assign(globalThis, {
	said: ["</script><!-- <script>", noteAbout({ things }), /^[🌞]$/u.test("🌞")],
});
