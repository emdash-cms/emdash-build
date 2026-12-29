/**
 * Runs while the Sandbox image is built. Boots the blank site once, so that
 * Vite's dependency cache ships in its `node_modules`, and saves the CMS tool
 * definitions, so a new project's model can start before its site is up.
 *
 * Usage: node warm-scaffold.mjs <site directory> <file for the CMS tools>
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [site, toolsFile] = process.argv.slice(2);
if (!site || !toolsFile) throw new Error("Usage: warm-scaffold.mjs <site> <tools file>");
const origin = "http://localhost:4321";
const deadline = Date.now() + 4 * 60_000;

// The command new projects start with (devServerCommand in src/worker/provisioning.ts).
// Vite only reuses the cache when the config is the same.
const server = spawn(
	"node",
	[
		"node_modules/astro/bin/astro.mjs",
		"dev",
		"--host",
		"0.0.0.0",
		"--config",
		"../.emdash-build/astro.config.mjs",
	],
	{ cwd: site, detached: true, stdio: "inherit" },
);
let exited = false;
server.once("exit", () => (exited = true));

/** Ask until the server answers 200: a cold cache can fail the first requests. */
async function get(path) {
	for (;;) {
		if (exited) throw new Error("The dev server exited.");
		const response = await fetch(origin + path, { signal: AbortSignal.timeout(90_000) }).catch(
			() => undefined,
		);
		if (response?.ok) return response;
		await response?.body?.cancel();
		if (Date.now() > deadline) throw new Error(`${path} did not answer (${response?.status}).`);
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
}

async function listTools(token) {
	let id = 0;
	const call = async (method, params) => {
		const response = await fetch(`${origin}/_emdash/api/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
			signal: AbortSignal.timeout(60_000),
		});
		const text = await response.text();
		const data = /^data: ?(.*)$/m.exec(text)?.[1] ?? text;
		if (!response.ok) throw new Error(`${method} failed (${response.status}): ${text}`);
		const { result, error } = JSON.parse(data);
		if (error) throw new Error(`${method} failed: ${error.message}`);
		return result;
	};
	await call("initialize", {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "emdash-build-image", version: "1.0.0" },
	});
	const tools = [];
	let cursor;
	do {
		const page = await call("tools/list", cursor ? { cursor } : {});
		tools.push(...page.tools);
		cursor = page.nextCursor;
	} while (cursor);
	return tools;
}

try {
	const setup = await get("/_emdash/api/setup/dev-bypass?token=1&content=0");
	const { data } = await setup.json();
	const tools = await listTools(data.token);
	if (tools.length === 0) throw new Error("The CMS listed no tools.");
	writeFileSync(
		toolsFile,
		JSON.stringify(
			tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
		),
	);
	await (await get("/")).text();
	console.log(`Warmed the scaffold; saved ${tools.length} CMS tools.`);
} finally {
	const stopped = new Promise((resolve) => (exited ? resolve() : server.once("exit", resolve)));
	if (!exited) process.kill(-server.pid, "SIGTERM");
	const forced = setTimeout(() => !exited && process.kill(-server.pid, "SIGKILL"), 5000);
	await stopped;
	clearTimeout(forced);
}
