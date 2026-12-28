import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { d1, r2 } from "@emdash-cms/cloudflare";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, passthroughImageService } from "astro/config";
import emdash from "emdash/astro";

// The admin's date pickers reach all of date-fns through these. Bundled, they are a
// handful of modules; otherwise Vite loads over 800 files before the first page.
// Listed one by one because Vite ignores a wildcard in a nested dependency.
const adminDateLocales = (
	"ar bn ca cs da de en-GB en-US es eu fa-IR fr he hi hr hu id " +
	"it ja ka ko nb nl pl pt pt-BR ru sr-Latn sv th tr uk zh-CN zh-TW"
)
	.split(" ")
	.map((locale) => `emdash > @emdash-cms/admin > react-day-picker/locale/${locale}`);

export default defineConfig({
	output: "server",
	adapter: cloudflare(),
	image: {
		// The Cloudflare image binding can terminate local streamed HTML midway
		// through an <Image> render. Generated sites still use EmDash's Image
		// component; local previews serve its resolved media URL without an
		// additional Astro transform.
		service: passthroughImageService(),
		layout: "constrained",
		responsiveStyles: true,
	},
	vite: {
		// The Sandbox image ships the dependency cache these settings produce. Changing
		// them, or a dependency, makes the first start build it again.
		ssr: {
			optimizeDeps: {
				noDiscovery: true,
				ignoreOutdatedRequests: true,
				exclude: ["astro/app/manifest"],
				include: ["emdash > zod", ...adminDateLocales],
			},
		},
		plugins: [tailwindcss()],
	},
	integrations: [
		// EmDash's admin uses React. Public pages must remain Astro-only.
		react(),
		emdash({
			database: d1({ binding: "DB", session: "auto" }),
			storage: r2({ binding: "MEDIA" }),
			// The builder chooses the site's EmDash version; its owner cannot act on an update notice.
			updateCheck: false,
		}),
	],
	devToolbar: { enabled: false },
});
