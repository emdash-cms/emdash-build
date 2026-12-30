/**
 * The builder starts a site's preview with this file, so what it adds never
 * enters the site: exports, builds and deploys use the site's own config.
 */
import { pathToFileURL } from "node:url";
import { sourceMarks } from "./source-marks.mjs";

const siteConfig = pathToFileURL(`${process.cwd()}/astro.config.mjs`);
// Astro loads this file again on a restart; the query makes Node load the site's again too.
const { default: site } = await import(`${siteConfig.href}?t=${Date.now()}`);

export default {
	...site,
	integrations: [
		...(site.integrations ?? []),
		{
			name: "emdash-build",
			hooks: {
				"astro:config:setup": ({ addWatchFile, updateConfig }) => {
					// Given --config, Astro restarts for that file alone.
					addWatchFile(siteConfig);
					updateConfig({ vite: { plugins: [sourceMarks()] } });
				},
			},
		},
	],
};
