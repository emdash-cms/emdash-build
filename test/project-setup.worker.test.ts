import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuilderAgent, BuilderState } from "../src/worker/agent.js";
import type { CmsClient } from "../src/worker/builder/cms/client.js";
import { SCAFFOLD_WITHOUT_DEPENDENCIES } from "../src/worker/provisioning.js";
import { NOT_RUNNING, RESTORED, type SandboxOps } from "../src/worker/sandbox-ops.js";
import { SNAPSHOT_PATH, snapshotStagingCommand } from "../src/worker/session-snapshot.js";

const testEnv = env as typeof env & { BuilderAgent: DurableObjectNamespace<BuilderAgent> };
const SITE_PATH = "/home/user/site";
const PREVIEW = "http://4321-site-tok.localhost:5173/";
const CMS_TOOLS = [{ name: "schema_list_collections", inputSchema: { type: "object" } }];

interface SetupHarness {
	state: BuilderState;
	provisionSite(
		hostname: string,
		signal?: AbortSignal,
	): Promise<{ ready: boolean; error?: string }>;
	doRecoverSite(
		hostname: string,
	): Promise<{ ready: boolean; restored?: boolean; error?: string; previewUrl?: string }>;
	recoverSite(hostname: string): Promise<{ ready: boolean; restored?: boolean }>;
	backupSite(options?: { quiet?: boolean }): Promise<string | undefined>;
	messages: BuilderAgent["messages"];
	controller?: AbortController;
	tellOwnerOfReset(): Promise<void>;
	createCmsClient(): CmsClient;
	noteToolCallReported(event: { success: boolean; error: Error }): void;
	cmsTools(): readonly { name: string }[];
	readSecret(key: string): string | undefined;
	scaffoldReady?: Promise<boolean>;
	onScaffoldReady?: (ready: boolean) => void;
	restoreUnreported: boolean;
	recoverySlotWait?: AbortController;
	sandboxOps(): SandboxOps;
	siteGate?: unknown;
}

/** A container that holds what the image ships, and the site once setup laid it down. */
function container(instance: BuilderAgent) {
	const steps: string[] = [];
	const site = {
		steps,
		commands: [] as string[],
		present: false,
		layDownExit: 0,
		toolsFile: JSON.stringify(CMS_TOOLS) as string | undefined,
		push: async () => ({ success: true, exitCode: 0, stdout: "", stderr: "" }),
		clones: 0,
		/** git's answer about the repository's branch: 2 when it has none. */
		lsRemoteExit: 2,
		token: 0,
		/** The Sandbox's counts: every content change, and the owner's own in Admin. */
		generation: 1,
		edits: 0 as number | undefined,
		/** Holds the copy the first save is made from. */
		staging: undefined as Promise<void> | undefined,
		/** What the browser and the preview cache were told, in order. */
		preview: [] as string[],
	};
	const ok = { success: true, exitCode: 0, stdout: "", stderr: "" };
	const sandbox = {
		stopProcesses: async () => void steps.push("stop server"),
		exec: async (command: string) => {
			site.commands.push(command);
			if (command.includes("cp -a")) {
				steps.push("lay down");
				site.present = [0, SCAFFOLD_WITHOUT_DEPENDENCIES].includes(site.layDownExit);
				return { ...ok, success: site.layDownExit === 0, exitCode: site.layDownExit };
			}
			if (command.includes("dev-bypass")) {
				steps.push("set up cms");
				const token = `token-${++site.token}`;
				return { ...ok, stdout: `${JSON.stringify({ data: { token } })}\n200` };
			}
			if (command.includes("git clone")) {
				site.clones++;
				site.present = true;
			}
			if (command.includes("git push")) return site.push();
			if (command === snapshotStagingCommand(SITE_PATH, SNAPSHOT_PATH)) await site.staging;
			if (command.includes("git ls-remote")) {
				return { ...ok, success: site.lsRemoteExit === 0, exitCode: site.lsRemoteExit };
			}
			return ok;
		},
		readFile: async (path: string) => {
			if (!path.endsWith("cms-tools.json")) return { success: true, content: "" };
			return site.toolsFile === undefined
				? { success: false, content: "" }
				: { success: true, content: site.toolsFile };
		},
		readFileStream: async (path: string) => new Response(`content of ${path}`).body!,
		writeFile: async () => ({ success: true }),
	};
	Object.assign(instance, {
		waitForSandbox: async () => ({ ok: true }),
		sandboxOps: () => sandbox,
		execRecoveryCommand: async (command: string) => {
			const success = command.includes("package.json") && site.present;
			return { success, exitCode: success ? 0 : 1 };
		},
		exposePreview: async () => ({ url: PREVIEW }),
		startDevServer: async () => void steps.push("start server"),
		installDeps: async () => {
			steps.push("install");
			return 0;
		},
		connectMcp: async (_url: string, token: string) => {
			steps.push(`connect ${token}`);
			return true;
		},
		restoreDependencies: async () => 0,
		ensureArtifactsRepo: async () => ({ remote: "https://artifacts.example/s.git", token: "t" }),
		getArtifactsRepoForRead: async () => ({
			remote: "https://artifacts.example/s.git",
			token: "t",
		}),
	});
	return site;
}

async function inAgent(
	id: number,
	test: (agent: SetupHarness, site: ReturnType<typeof container>) => Promise<void>,
) {
	const stub = testEnv.BuilderAgent.getByName(
		`44444444-4444-4444-8444-${`${id}`.padStart(12, "0")}`,
	);
	await runInDurableObject(stub, async (instance) => {
		await instance.lifecycle.start();
		const site = container(instance);
		const invalidate = () => {
			site.generation++;
			site.preview.push("out of date");
		};
		Reflect.set(Reflect.get(instance, "env") as object, "Sandbox", {
			getByName: () => ({
				getPreviewGeneration: async () => site.generation,
				getOwnerEdits: async () => {
					if (site.edits === undefined) throw new Error("The Sandbox restarted.");
					return site.edits;
				},
				invalidatePreviewSnapshots: async () => invalidate(),
				refreshPreviews: async (_paths: string[], options: { invalidate?: boolean }) => {
					if (options.invalidate) invalidate();
					site.steps.push("render page");
					site.preview.push("rendered");
					return [{ path: "/", success: true }];
				},
			}),
		});
		const broadcast = instance.broadcast.bind(instance);
		instance.broadcast = (message, without) => {
			if (message === JSON.stringify({ type: "reload" })) site.preview.push("reload");
			broadcast(message, without);
		};
		await test(instance as unknown as SetupHarness, site);
	});
}

/** Set up, then lose the container before any upload lands. */
async function lose(agent: SetupHarness, site: ReturnType<typeof container>) {
	site.push = async () => ({ success: false, exitCode: 1, stdout: "", stderr: "gone" });
	await agent.provisionSite("localhost:5173");
	await vi.waitFor(() => expect(agent.state.persistenceError).toBeTruthy());
	await vi.waitFor(() => expect(site.preview).toContain("reload"));
	site.present = false;
	site.steps.length = 0;
	site.preview.length = 0;
}

const uploaded = (agent: SetupHarness) =>
	vi.waitFor(() => expect(agent.readSecret("unsavedSetup")).toBeUndefined());

describe("setting up a new project", () => {
	beforeEach(async () => {
		await reset();
	});

	it("connects the CMS before it renders the page or gives the browser the preview", async () => {
		await inAgent(1, async (agent, site) => {
			const urls: (string | undefined)[] = [];
			const connect = Reflect.get(agent, "connectMcp") as (...args: unknown[]) => Promise<boolean>;
			Object.assign(agent, {
				connectMcp: async (...args: unknown[]) => {
					urls.push(agent.state.previewUrl);
					return connect(...args);
				},
			});

			await expect(agent.provisionSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			expect(site.steps).toEqual([
				"stop server",
				"lay down",
				"start server",
				"set up cms",
				"connect token-1",
				"render page",
			]);
			expect(urls).toEqual([undefined]);
			expect(agent.state).toMatchObject({
				siteReady: true,
				previewReady: true,
				previewUrl: PREVIEW,
			});
		});
	});

	it("is ready while its first save is still uploading", async () => {
		await inAgent(2, async (agent, site) => {
			let finishUpload!: () => void;
			const push = site.push;
			site.push = async () => {
				await new Promise<void>((resolve) => (finishUpload = resolve));
				return push();
			};

			await expect(agent.provisionSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			await vi.waitFor(() => expect(finishUpload).toBeTypeOf("function"));
			expect(agent.readSecret("unsavedSetup")).toBe("untouched");

			finishUpload();
			await uploaded(agent);
		});
	});

	it("lets no tool in before the first save has its copy of the blank site", async () => {
		await inAgent(5, async (agent, site) => {
			let copied!: () => void;
			site.staging = new Promise((resolve) => (copied = resolve));
			let ready = false;
			const setup = agent.provisionSite("localhost:5173").then(() => (ready = true));
			await vi.waitFor(() => expect(agent.state.siteReady).toBe(true));
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(ready).toBe(false);

			copied();
			await setup;
		});
	});

	it("leaves no site behind when stopped as setup ends", async () => {
		await inAgent(7, async (agent, site) => {
			const stop = new AbortController();
			Object.assign(agent, { refreshAndReloadPreview: async () => stop.abort() });

			await expect(agent.provisionSite("localhost:5173", stop.signal)).resolves.toEqual({
				ready: false,
				stopped: true,
			});

			expect(agent.state.siteReady).toBeFalsy();
			expect(agent.readSecret("unsavedSetup")).toBeUndefined();
			expect(site.steps.at(-1)).toBe("stop server");
		});
	});

	it("starts a quick tunnel's server without the address of a tunnel that is gone", async () => {
		await inAgent(6, async (agent, site) => {
			const addresses: unknown[] = [];
			let tunnels = 0;
			Object.assign(agent, {
				usesQuickTunnelPreview: () => true,
				exposePreview: async () => ({ url: `https://t${++tunnels}.trycloudflare.com/` }),
				startDevServer: async (...args: unknown[]) => void addresses.push(args[0]),
			});
			await lose(agent, site);
			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			expect(addresses).toEqual([undefined, undefined]);
			expect(agent.state.previewUrl).toBe("https://t2.trycloudflare.com/");
		});
	});

	it("installs the dependencies when the image's are missing or changed", async () => {
		await inAgent(3, async (agent, site) => {
			site.layDownExit = SCAFFOLD_WITHOUT_DEPENDENCIES;

			await expect(agent.provisionSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			expect(site.steps.indexOf("install")).toBeGreaterThan(site.steps.indexOf("lay down"));
			expect(site.steps.indexOf("install")).toBeLessThan(site.steps.indexOf("start server"));
		});
	});

	it("lets the model start once the scaffold is read and the image's CMS tools are known", async () => {
		await inAgent(4, async (agent) => {
			const ready = vi.fn();
			agent.onScaffoldReady = ready;
			let connected = false;
			Object.assign(agent, {
				connectMcp: async () => {
					await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(true));
					connected = true;
					return true;
				},
			});

			await expect(agent.provisionSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			expect(connected).toBe(true);
			expect(agent.cmsTools().map(({ name }) => name)).toEqual(["schema_list_collections"]);
		});
	});

	it("keeps the model waiting for the CMS when the image has no usable tool definitions", async () => {
		for (const [index, toolsFile] of [undefined, "{", "[{}]", "[]"].entries()) {
			await inAgent(50 + index, async (agent, site) => {
				site.toolsFile = toolsFile;
				const ready = vi.fn();
				agent.onScaffoldReady = ready;

				await expect(agent.provisionSite("localhost:5173")).resolves.toMatchObject({ ready: true });
				await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(false));
			});
		}
	});
});

describe("a new project whose container stops before its first save", () => {
	beforeEach(async () => {
		await reset();
	});

	it("is set up again with a new token rather than restored from an empty repository", async () => {
		await inAgent(10, async (agent, site) => {
			await lose(agent, site);
			const checkout = agent.readSecret("checkout");

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toEqual({
				ready: true,
				restored: true,
				previewUrl: PREVIEW,
			});

			expect(site.clones).toBe(0);
			expect(site.steps).toContain("connect token-2");
			expect(agent.readSecret("apiToken")).toBe("token-2");
			// Checks of the lost site do not certify this one.
			expect(agent.readSecret("checkout")).not.toBe(checkout);
			// Nothing had used the site: the model has nothing to redo, and the owner lost nothing.
			expect(agent.restoreUnreported).toBe(false);
			expect(agent.messages).toEqual([]);
		});
	});

	/** Tools had used the site: durable, because a restart loses the turn's own memory of it. */
	const used = (agent: SetupHarness) =>
		(Reflect.get(agent, "writeSecret") as (key: string, value: string) => void).call(
			agent,
			"unsavedSetup",
			"used",
		);

	it("tells the model its changes may be gone, though a restart lost the turn's site gate", async () => {
		await inAgent(11, async (agent, site) => {
			await lose(agent, site);
			used(agent);
			expect(agent.siteGate).toBeUndefined();

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({
				ready: true,
				restored: true,
			});

			expect(agent.restoreUnreported).toBe(true);
		});
	});

	it("shows none of the lost site's pages as current once it is set up again", async () => {
		await inAgent(19, async (agent, site) => {
			await lose(agent, site);

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			await vi.waitFor(() => expect(site.preview).toContain("reload"));
			expect(site.preview).toEqual(["out of date", "rendered", "reload"]);
		});
	});

	it("tells the owner when what they added in Admin is gone, and only them", async () => {
		await inAgent(20, async (agent, site) => {
			await lose(agent, site);
			site.edits = 2;

			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			// It may have been saved, so the repository is asked before going blank.
			expect(site.commands.some((command) => command.includes("git ls-remote"))).toBe(true);
			expect(agent.messages).toMatchObject([
				{ role: "system", parts: [{ text: expect.stringContaining("your own changes in Admin") }] },
			]);
			expect(agent.restoreUnreported).toBe(false);
			expect(agent.readSecret("siteReset")).toBeUndefined();

			// Those edits went with the last site: losing this one too loses nothing.
			site.present = false;
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			expect(agent.messages).toHaveLength(1);
		});
	});

	it("says nothing to an owner who lost nothing, though the server had restarted", async () => {
		await inAgent(23, async (agent, site) => {
			await lose(agent, site);
			// The server alone died first; starting it again counts as a change to every page.
			site.present = true;
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			expect(site.steps).not.toContain("lay down");
			site.present = false;

			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ restored: true });

			expect(agent.messages).toEqual([]);
		});
	});

	it("does not go blank while the Sandbox cannot say whether the owner changed anything", async () => {
		await inAgent(24, async (agent, site) => {
			await lose(agent, site);
			site.edits = undefined;

			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({
				ready: false,
				error: expect.stringContaining("could not be checked"),
			});
			expect(site.steps).not.toContain("lay down");

			// A save needs no count: it is the site.
			site.lsRemoteExit = 0;
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			expect(site.clones).toBe(1);
		});
	});

	it("does not wipe a blank site a failed try left running while the count is unknown", async () => {
		await inAgent(30, async (agent, site) => {
			await lose(agent, site);
			Object.assign(agent, { connectMcp: async () => false });
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: false });
			site.edits = undefined;
			site.steps.length = 0;

			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({
				error: expect.stringContaining("could not be checked"),
			});
			expect(site.steps).toEqual([]);
		});
	});

	it("tells the owner once the site is back and no turn is running, a restart later if need be", async () => {
		await inAgent(21, async (agent, site) => {
			await lose(agent, site);
			used(agent);
			const connectMcp = Reflect.get(agent, "connectMcp") as unknown;
			Object.assign(agent, { connectMcp: async () => false });
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: false });
			await agent.tellOwnerOfReset();
			expect(agent.messages).toEqual([]);

			Object.assign(agent, { connectMcp });
			agent.controller = new AbortController();
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			expect(agent.messages).toEqual([]);

			// As after an eviction: the turn is gone, and opening the project finds its site there.
			agent.controller = undefined;
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			expect(agent.messages).toMatchObject([
				{ parts: [{ text: expect.not.stringContaining("your own changes") }] },
			]);
		});
	});

	it("tells the owner of changes to a blank site that a failed try had left running", async () => {
		await inAgent(28, async (agent, site) => {
			await lose(agent, site);
			const connectMcp = Reflect.get(agent, "connectMcp") as unknown;
			Object.assign(agent, { connectMcp: async () => false });
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: false });
			expect(agent.readSecret("siteReset")).toBeUndefined();
			site.edits = 3;
			Object.assign(agent, { connectMcp });

			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			expect(agent.messages).toMatchObject([
				{ parts: [{ text: expect.stringContaining("your own changes in Admin") }] },
			]);
			expect(agent.readSecret("setupEdits")).toBe("3");
		});
	});

	it("still tells the owner of their loss after the agent has one too", async () => {
		await inAgent(29, async (agent, site) => {
			await lose(agent, site);
			site.edits = 1;
			agent.controller = new AbortController();
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			used(agent);
			site.present = false;
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			agent.controller = undefined;
			await agent.tellOwnerOfReset();
			expect(agent.messages).toMatchObject([
				{ parts: [{ text: expect.stringContaining("your own changes in Admin") }] },
			]);
		});
	});

	/** A CMS write, and what reached the CMS server. */
	function cmsWrite(agent: SetupHarness) {
		const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "{}" }] }));
		Object.assign(agent, {
			getMcpServers: () => ({
				servers: {},
				tools: [{ name: "content_create", serverId: "cms", inputSchema: {} }],
			}),
		});
		Object.assign(Reflect.get(agent, "mcp") as object, { callTool });
		const cms = agent.createCmsClient();
		return { callTool, write: () => cms.call(cms.find("content_create")!, {}) };
	}
	const told = (agent: SetupHarness) =>
		agent.noteToolCallReported({ success: false, error: new Error(RESTORED) });

	it("holds a CMS call for an ordinary restore, then refuses it", async () => {
		await inAgent(25, async (agent, site) => {
			await agent.provisionSite("localhost:5173");
			await uploaded(agent);
			site.present = false;
			let serverUp!: () => void;
			Object.assign(agent, {
				startDevServer: () => new Promise<void>((resolve) => (serverUp = resolve)),
			});
			const { callTool, write } = cmsWrite(agent);
			const recovering = agent.recoverSite("localhost:5173");
			await vi.waitFor(() => expect(serverUp).toBeTypeOf("function"));
			expect(agent.restoreUnreported).toBe(false);

			const refused = expect(write()).rejects.toThrow(RESTORED);
			await new Promise((resolve) => setTimeout(resolve, 20));
			serverUp();
			await recovering;
			await refused;
			expect(callTool).not.toHaveBeenCalled();
		});
	});

	it("refuses a CMS call until the model has heard its site was replaced", async () => {
		await inAgent(26, async (agent) => {
			await agent.provisionSite("localhost:5173");
			await uploaded(agent);
			const { callTool, write } = cmsWrite(agent);
			agent.restoreUnreported = true;

			await expect(write()).rejects.toThrow(RESTORED);
			expect(callTool).not.toHaveBeenCalled();

			told(agent);
			await expect(write()).resolves.toMatchObject({ status: "ok" });
		});
	});

	it("sets the site up again for a CMS call after a repeated setup that failed", async () => {
		await inAgent(27, async (agent, site) => {
			await lose(agent, site);
			const connectMcp = Reflect.get(agent, "connectMcp") as unknown;
			Object.assign(agent, { connectMcp: async () => false });
			await expect(agent.recoverSite("localhost:5173")).resolves.toMatchObject({ ready: false });
			Object.assign(agent, { connectMcp });
			site.steps.length = 0;
			const { callTool, write } = cmsWrite(agent);

			await expect(write()).rejects.toThrow(RESTORED);

			expect(callTool).not.toHaveBeenCalled();
			expect(site.steps).toContain("lay down");
			expect(agent.readSecret("unsavedSetup")).toBe("untouched");
		});
	});

	it("sends no CMS call to a site that is being set up again", async () => {
		await inAgent(22, async (agent, site) => {
			await lose(agent, site);
			used(agent);
			let serverUp!: () => void;
			Object.assign(agent, {
				startDevServer: () => new Promise<void>((resolve) => (serverUp = resolve)),
			});
			const { callTool, write } = cmsWrite(agent);
			const recovering = agent.recoverSite("localhost:5173");
			await vi.waitFor(() => expect(serverUp).toBeTypeOf("function"));
			// A call refused with the restore message uses it up while setup still runs.
			told(agent);
			expect(agent.restoreUnreported).toBe(false);

			const refused = expect(write()).rejects.toThrow(RESTORED);
			await new Promise((resolve) => setTimeout(resolve, 20));
			serverUp();
			await recovering;
			await refused;

			expect(callTool).not.toHaveBeenCalled();
			// Nothing was sent, so nobody has to review it.
			expect(agent.state.interruptedChange).toBeUndefined();

			told(agent);
			await expect(write()).resolves.toMatchObject({ status: "ok" });
		});
	});

	it("restores a save that landed though its reply was lost", async () => {
		await inAgent(15, async (agent, site) => {
			await lose(agent, site);
			used(agent);
			site.lsRemoteExit = 0;

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			expect(site.clones).toBe(1);
			expect(site.steps).not.toContain("lay down");
			expect(agent.readSecret("unsavedSetup")).toBeUndefined();
		});
	});

	it("does not go blank while the repository cannot say whether it holds a save", async () => {
		await inAgent(16, async (agent, site) => {
			await lose(agent, site);
			used(agent);
			site.lsRemoteExit = 128;

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({
				ready: false,
				error: expect.stringContaining("could not be checked"),
			});
			expect(site.steps).not.toContain("lay down");
			expect(agent.readSecret("unsavedSetup")).toBe("used");
		});
	});

	it("keeps tool calls off a site whose repeated setup failed, and tries again for them", async () => {
		await inAgent(17, async (agent, site) => {
			await lose(agent, site);
			used(agent);
			const connectMcp = Reflect.get(agent, "connectMcp") as unknown;
			Object.assign(agent, { connectMcp: async () => false });
			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({ ready: false });
			const tools = (Reflect.get(agent, "toolSandboxOps") as () => SandboxOps).call(agent);
			agent.restoreUnreported = false;

			// The container runs now, so without the check this would write to a site about to be wiped.
			await expect(tools.writeFile("/home/user/site/a", "a")).rejects.toThrow(NOT_RUNNING);

			Object.assign(agent, { connectMcp });
			await expect(tools.writeFile("/home/user/site/a", "a")).rejects.toThrow(RESTORED);
		});
	});

	it("gives a repeated setup up when the project is deleted or its container stops", async () => {
		await inAgent(18, async (agent, site) => {
			await lose(agent, site);
			const { sandboxOps } = agent;
			let attempts = 0;
			Object.assign(agent, {
				sandboxOps: () => ({
					...sandboxOps(),
					exec: async (command: string) => {
						if (!command.includes("dev-bypass")) return sandboxOps().exec(command);
						attempts++;
						throw new Error(NOT_RUNNING);
					},
				}),
			});
			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({ ready: false });
			// Not two dozen attempts at a server that is gone.
			expect(attempts).toBe(1);

			Object.assign(agent, {
				sandboxOps,
				startDevServer: async (_url: string, _ready: boolean, signal: AbortSignal) => {
					agent.recoverySlotWait?.abort();
					signal.throwIfAborted();
				},
			});
			await expect(agent.doRecoverSite("localhost:5173")).resolves.toEqual({
				ready: false,
				error: "The site is being deleted.",
			});
		});
	});

	it("does not take a repeated setup that failed part way for a site", async () => {
		await inAgent(12, async (agent, site) => {
			await lose(agent, site);
			const connectMcp = Reflect.get(agent, "connectMcp") as unknown;
			Object.assign(agent, { connectMcp: async () => false });

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({
				ready: false,
				error: expect.stringContaining("could not be set up again"),
			});
			// Its files are there, and saving them would make them the site's checkpoint.
			expect(site.present).toBe(true);
			const commands = site.commands.length;
			await agent.backupSite({ quiet: true });
			expect(site.commands).toHaveLength(commands);

			Object.assign(agent, { connectMcp });
			site.steps.length = 0;
			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });
			expect(site.steps).toContain("lay down");
			expect(agent.readSecret("unsavedSetup")).toBe("untouched");
		});
	});

	it("is restored from its repository once a save has landed", async () => {
		await inAgent(13, async (agent, site) => {
			await agent.provisionSite("localhost:5173");
			await uploaded(agent);
			site.present = false;
			site.steps.length = 0;

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toMatchObject({ ready: true });

			expect(site.clones).toBe(1);
			expect(site.steps).not.toContain("lay down");
		});
	});

	it("never replaces a site set up before this marker existed", async () => {
		await inAgent(14, async (agent, site) => {
			Reflect.get(agent, "setState").call(agent, { ...agent.state, siteReady: true });
			Object.assign(agent, { getArtifactsRepoForRead: async () => null });

			await expect(agent.doRecoverSite("localhost:5173")).resolves.toEqual({
				ready: false,
				error: "No saved snapshot is available for this established site.",
			});
			expect(site.steps).not.toContain("lay down");
		});
	});
});
