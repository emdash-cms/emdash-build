import { env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuilderAgent } from "../src/worker/agent.js";

const testEnv = env as typeof env & { BuilderAgent: DurableObjectNamespace<BuilderAgent> };

const readTool = { name: "content_get", serverId: "emdash", inputSchema: { type: "object" } };

interface Harness {
	refreshAndReloadPreview: (initialBuild?: boolean) => Promise<void>;
	broadcast: (message: string) => void;
}

function deferredSandbox() {
	const renders: Array<() => void> = [];
	const stub = {
		invalidatePreviewSnapshots: vi.fn(async () => 1),
		refreshPreviews: vi.fn(
			(_paths: string[], _options?: { invalidate?: boolean }) =>
				new Promise<Array<{ path: string; success: boolean }>>((resolve) => {
					renders.push(() => resolve([{ path: "/", success: true }]));
				}),
		),
	};
	return { stub, renders };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function install(instance: BuilderAgent, stub: unknown) {
	instance.setState({ ...instance.state, siteReady: true });
	Reflect.set(Reflect.get(instance, "env") as object, "Sandbox", { getByName: () => stub });
	// A CMS call goes to the server that lists its tool now.
	const servers = instance.getMcpServers();
	Reflect.set(instance, "getMcpServers", () => ({ ...servers, tools: [readTool] }));
	const harness = instance as unknown as Harness;
	const broadcasts: string[] = [];
	// The SDK broadcasts its MCP state on its own; these tests watch the builder's messages.
	harness.broadcast = (message) => {
		if (JSON.parse(message).type !== "cf_agent_mcp_servers") broadcasts.push(message);
	};
	return { harness, broadcasts };
}

describe("preview refresh after a mutation", () => {
	beforeEach(async () => {
		await reset();
	});

	it("marks snapshots stale before returning and renders in the background", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000041");
		await runInDurableObject(agent, async (instance) => {
			const { stub, renders } = deferredSandbox();
			const { harness, broadcasts } = install(instance, stub);

			await harness.refreshAndReloadPreview();

			expect(stub.invalidatePreviewSnapshots).toHaveBeenCalledOnce();
			await settle();
			expect(stub.refreshPreviews).toHaveBeenCalledOnce();
			// Already invalidated: the render must not bump the generation again.
			expect(stub.refreshPreviews.mock.calls[0]?.[1]?.invalidate).not.toBe(true);
			expect(broadcasts).toEqual([]);
			renders[0]!();
			await settle();
			expect(broadcasts).toEqual([JSON.stringify({ type: "reload" })]);
		});
	});

	it("renders once more for mutations that landed during a render", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000042");
		await runInDurableObject(agent, async (instance) => {
			const { stub, renders } = deferredSandbox();
			const { harness } = install(instance, stub);

			await harness.refreshAndReloadPreview();
			await settle();
			await harness.refreshAndReloadPreview();
			await harness.refreshAndReloadPreview();
			await settle();
			expect(stub.refreshPreviews).toHaveBeenCalledOnce();

			renders[0]!();
			await settle();
			expect(stub.refreshPreviews).toHaveBeenCalledTimes(2);
			renders[1]!();
			await settle();
			expect(stub.refreshPreviews).toHaveBeenCalledTimes(2);
			expect(stub.invalidatePreviewSnapshots).toHaveBeenCalledTimes(3);
		});
	});

	it("holds CMS calls until a background render finishes", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000043");
		await runInDurableObject(agent, async (instance) => {
			const { stub, renders } = deferredSandbox();
			const { harness } = install(instance, stub);
			const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "{}" }] }));
			Reflect.set(instance.mcp, "callTool", callTool);

			await harness.refreshAndReloadPreview();
			await settle();
			const call = instance["createCmsClient"]().call(readTool, {});
			await settle();
			// The dev server stalls under concurrent renders and CMS requests.
			expect(callTool).not.toHaveBeenCalled();

			renders[0]!();
			await expect(call).resolves.toMatchObject({ status: "ok" });
			expect(callTool).toHaveBeenCalledOnce();
		});
	});

	it("refreshes the last viewed public route after eviction", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000050");
		await agent.setPreviewPath("/previous");
		await agent.setPreviewPath("/news?page=2#latest");
		await agent.setPreviewPath("/_emdash/admin");
		await evictDurableObject(agent);
		await runInDurableObject(agent, async (instance) => {
			const { stub, renders } = deferredSandbox();
			const { harness } = install(instance, stub);

			await harness.refreshAndReloadPreview();
			expect(stub.refreshPreviews).toHaveBeenCalledWith(["/", "/news?page=2"], {});
			renders[0]!();
			await settle();
		});
	});
});

describe("preview refresh loop robustness", () => {
	beforeEach(async () => {
		await reset();
	});

	it("starts a new render for a refresh queued as the previous loop finishes", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000045");
		await runInDurableObject(agent, async (instance) => {
			const { stub, renders } = deferredSandbox();
			const { harness } = install(instance, stub);

			await harness.refreshAndReloadPreview();
			await settle();
			renders[0]!();
			// Queued in the same tick the loop drains.
			const next = harness.refreshAndReloadPreview();
			await next;
			await settle();

			expect(stub.refreshPreviews).toHaveBeenCalledTimes(2);
		});
	});

	it("keeps refreshing after a render throws", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000046");
		await runInDurableObject(agent, async (instance) => {
			let calls = 0;
			const stub = {
				invalidatePreviewSnapshots: vi.fn(async () => 1),
				refreshPreviews: vi.fn(async () => {
					calls += 1;
					if (calls === 1) throw new Error("render crashed");
					return [{ path: "/", success: true }];
				}),
			};
			const { harness, broadcasts } = install(instance, stub);

			await harness.refreshAndReloadPreview();
			await settle();
			await harness.refreshAndReloadPreview();
			await settle();

			expect(stub.refreshPreviews).toHaveBeenCalledTimes(2);
			expect(broadcasts.length).toBeGreaterThan(0);
		});
	});

	it("lets a CMS call proceed after a bounded wait and at once on Stop", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000047");
		await runInDurableObject(agent, async (instance) => {
			const { stub, renders } = deferredSandbox();
			const { harness } = install(instance, stub);
			const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "{}" }] }));
			Reflect.set(instance.mcp, "callTool", callTool);
			Reflect.set(instance["preview"], "renderWaitMs", 50);

			// The render never finishes.
			await harness.refreshAndReloadPreview();
			await settle();
			await expect(instance["createCmsClient"]().call(readTool, {})).resolves.toMatchObject({
				status: "ok",
			});

			renders[0]!();
			await settle();
			await harness.refreshAndReloadPreview();
			Reflect.set(instance["preview"], "renderWaitMs", 60_000);
			const controller = new AbortController();
			const stopped = instance["createCmsClient"]().call(readTool, {}, controller.signal);
			await settle();
			expect(callTool).toHaveBeenCalledOnce();
			controller.abort();
			await expect(stopped).rejects.toThrow();
			renders[1]!();
		});
	});

	it("says why a snapshot failed, not that it returned HTTP unknown", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000049");
		await runInDurableObject(agent, async (instance) => {
			const lines: string[] = [];
			const error = "The page did not render within 60 seconds.";
			install(instance, { refreshPreview: vi.fn(async () => ({ success: false, error })) });
			Reflect.set(instance, "sendConsole", (line: string) => lines.push(line));
			const harness = instance as unknown as { refreshPreviewCache: () => Promise<boolean> };

			await expect(harness.refreshPreviewCache()).resolves.toBe(false);
			expect(lines).toEqual([`Warning: preview snapshot failed: ${error}`]);
		});
	});

	it("holds a check of the page past the CMS wait, without shortening the next CMS call's", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000059");
		await runInDurableObject(agent, async (instance) => {
			const { stub, renders } = deferredSandbox();
			const { harness } = install(instance, stub);
			const preview = Reflect.get(instance, "preview") as {
				renderWaitMs: number;
				waitForRender(signal?: AbortSignal, waitMs?: number): Promise<void>;
			};
			preview.renderWaitMs = 10;
			await harness.refreshAndReloadPreview();
			await settle();

			let checked = false;
			const check = preview.waitForRender(undefined, 5_000).then(() => (checked = true));
			await preview.waitForRender();
			await settle();
			expect(checked).toBe(false);
			renders[0]!();
			await check;
			expect(checked).toBe(true);
		});
	});

	it("holds one CMS call for a render that outlasts the wait, not each", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000048");
		await runInDurableObject(agent, async (instance) => {
			const { stub } = deferredSandbox();
			const { harness } = install(instance, stub);
			const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "{}" }] }));
			Reflect.set(instance.mcp, "callTool", callTool);
			Reflect.set(instance["preview"], "renderWaitMs", 300);
			const timedCall = async () => {
				const started = Date.now();
				await instance["createCmsClient"]().call(readTool, {});
				return Date.now() - started;
			};

			// The render never finishes.
			await harness.refreshAndReloadPreview();
			await settle();

			expect(await timedCall()).toBeGreaterThanOrEqual(290);
			expect(await timedCall()).toBeLessThan(150);
		});
	});
});

describe("dependencies for a restored site", () => {
	beforeEach(async () => {
		await reset();
	});

	it("reuses the image's dependencies and installs only when the lockfile changed", async () => {
		const agent = testEnv.BuilderAgent.getByName("11111111-1111-4111-8111-000000000044");
		await runInDurableObject(agent, async (instance) => {
			let preparedExit = 0;
			const exec = vi.fn(async (command: string) => ({
				success: !command.includes("cmp -s") || preparedExit === 0,
				exitCode: command.includes("cmp -s") ? preparedExit : 0,
				stdout: "",
				stderr: "",
			}));
			const installDeps = vi.fn(async () => 0);
			const harness = instance as unknown as {
				sandboxOps: () => unknown;
				installDeps: typeof installDeps;
				restoreDependencies: () => Promise<number>;
			};
			harness.sandboxOps = () => ({ exec });
			harness.installDeps = installDeps;

			await expect(harness.restoreDependencies()).resolves.toBe(0);
			expect(installDeps).not.toHaveBeenCalled();
			expect(String(exec.mock.calls[0]?.[0])).toContain(
				"/.prepared/builder-cloudflare/pnpm-lock.yaml",
			);

			preparedExit = 1;
			await expect(harness.restoreDependencies()).resolves.toBe(0);
			expect(installDeps).toHaveBeenCalledOnce();
			expect(exec).toHaveBeenCalledTimes(2);

			// Stopped while it removed them: pnpm must not build on what is left.
			preparedExit = 124;
			await expect(harness.restoreDependencies()).resolves.toBe(0);
			expect(String(exec.mock.calls.at(-1)?.[0])).toMatch(/^rm -rf .*node_modules/);
			expect(installDeps).toHaveBeenCalledTimes(2);
		});
	});
});
