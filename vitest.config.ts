import { configDefaults, defineConfig } from "vitest/config";
import { pageScript } from "./scripts/page-script.js";

export default defineConfig({
	plugins: [pageScript()],
	test: {
		environment: "node",
		include: ["test/**/*.test.{ts,tsx,mjs}"],
		exclude: [...configDefaults.exclude, "test/**/*.worker.test.ts"],
	},
});
