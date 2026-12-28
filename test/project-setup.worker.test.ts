import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BuilderAgent, BuilderState } from "../src/worker/agent.js";
import { SCAFFOLD_WITHOUT_DEPENDENCIES } from "../src/worker/provisioning.js";
import { NOT_RUNNING, RESTORED, type SandboxOps } from "../src/worker/sandbox-ops.js";

const testEnv = env as typeof env & { BuilderAgent: DurableObjectNamespace<BuilderAgent> };
const PREVIEW = "http://4321-site-tok.localhost:5173/";
const CMS_TOOLS = [{ name: "schema_list_collections", inputSchema: { type: "object" } }];

interface SetupHarness {
	state: BuilderState;
	provisionSite(hostname: string): Promise<{ ready: boolean; error?: string }>;
	doRecoverSite(
		hostname: string,
	): Promise<{ ready: boolean; restored?: boolean; error?: string; previewUrl?: string }>;
	backupSite(options?: { quiet?: boolean }): Promise<string | undefined>;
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
		refreshPreviewCache: async () => {
			steps.push("render page");
			return true;
		},
		refreshPreviewSnapshots: async () => true,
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
		Reflect.set(Reflect.get(instance, "env") as object, "Sandbox", {
			getByName: () => ({ getPreviewGeneration: async () => 1 }),
		});
		await test(instance as unknown as SetupHarness, container(instance));
	});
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

	/** Set up, then lose the container before any upload lands. */
	async function lose(agent: SetupHarness, site: ReturnType<typeof container>) {
		site.push = async () => ({ success: false, exitCode: 1, stdout: "", stderr: "gone" });
		await agent.provisionSite("localhost:5173");
		await vi.waitFor(() => expect(agent.state.persistenceError).toBeTruthy());
		site.present = false;
		site.steps.length = 0;
	}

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
			// Nothing had used the site, so the model has nothing to redo.
			expect(agent.restoreUnreported).toBe(false);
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
