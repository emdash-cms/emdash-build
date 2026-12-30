import {
	abortAllDurableObjects,
	env,
	reset,
	runInDurableObject,
	evictDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuilderAgent } from "../src/worker/agent.js";
import type { ProjectCatalog } from "../src/worker/project-catalog.js";
import {
	formatQuestionnaireResponse,
	findPendingQuestionnaire,
} from "../src/shared/questionnaire.js";
import { encodeBuilderChatRequest } from "../src/shared/builder-chat.js";
import { NOT_RESTORED, NOT_SET_UP } from "../src/worker/sandbox-ops.js";
import { SNAPSHOT_PATH } from "../src/worker/session-snapshot.js";
import { gateway, readyWorkspace, sendTurn, settled } from "./builder-turn.js";

const testEnv = env as typeof env & {
	BuilderAgent: DurableObjectNamespace<BuilderAgent>;
	ProjectCatalog: DurableObjectNamespace<ProjectCatalog>;
};
const project = "11111111-1111-4111-8111-000000000008";
const guest = "builder-owner";
const brief = {
	id: "opening",
	role: "user" as const,
	parts: [{ type: "text" as const, text: "A bakery site in Edinburgh" }],
};
const question = {
	name: "ask_questions",
	args: {
		questions: [{ question: "Which tone?", options: [{ label: "Warm" }, { label: "Playful" }] }],
	},
};

/** A provider reply that is one function call. */
function functionCall({ name, args }: { name: string; args: object }) {
	const item = {
		type: "function_call",
		id: `fc_${name}`,
		call_id: `call_${name}_held`,
		arguments: JSON.stringify(args),
		name,
		status: "completed",
	};
	const response = {
		id: `resp_${name}`,
		model: "fixture",
		output: [item],
		status: "completed",
		usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 },
	};
	const events = [
		{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response },
	];
	return new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

function withCmsTool(agent: BuilderAgent, name: string) {
	const { tools } = agent.getMcpServers();
	Object.assign(agent, {
		getMcpServers: () => ({
			servers: {},
			tools: [...tools, { name, serverId: "cms", inputSchema: { type: "object", properties: {} } }],
		}),
	});
}

describe("Pi builder on workerd", () => {
	beforeEach(async () => {
		await reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});
	it("parks one questionnaire, preserves it across restart and accepts the opening message only once", async () => {
		const photo = "data:image/png;base64," + "AQID".repeat(299_994);
		const opening = {
			...brief,
			parts: [...brief.parts, { type: "file" as const, url: photo, mediaType: "image/png" }],
		};
		const bodies = gateway(question);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			expect(await sendTurn(agent, guest, opening)).toEqual({
				type: "builder_chat_ack",
				id: "opening",
			});
			await settled(agent);
			expect(bodies).toHaveLength(1);
			expect(JSON.stringify(bodies[0]?.input)).toContain(photo);
			expect(bodies[0]).toMatchObject({
				model: "openai/gpt-6.1-terra",
				store: false,
				tools: [{ name: "ask_questions" }],
			});
			expect(agent.state.initialGeneration).toMatchObject({
				id: "opening",
				status: "awaiting_answers",
			});
			expect((await agent.getClientRecoveryState()).turnActive).toBe(false);
		});
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			await agent.lifecycle.start();
			expect(await sendTurn(agent, guest, opening)).toEqual({
				type: "builder_chat_ack",
				id: "opening",
			});
			await settled(agent);
			expect(agent.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
			expect(bodies).toHaveLength(1);
			expect(await agent.stopInitialGeneration("other")).toBe(false);
			expect(await agent.stopInitialGeneration("opening")).toBe(true);
			expect(agent.state.initialGeneration?.status).toBe("stopped");
			expect(
				await testEnv.ProjectCatalog.getByName(guest).beginClaim(guest, "account:test", 10),
			).toMatchObject({ status: "started" });
		});
	});

	it("lets the builder repair its validated preview before summarizing with tools disabled", async () => {
		const bodies = gateway(
			"I will start.",
			{ name: "validate_site", args: {} },
			{
				name: "write_file",
				args: { path: "src/pages/index.astro", content: "<h1>Bonnie Bakes</h1>" },
			},
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Built the bakery.",
			{
				name: "read_files",
				args: { paths: ["src/pages/index.astro", "src/components/Menu.astro"] },
			},
			"The site is about Bonnie Bakes.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			const writeFile = vi.fn(async () => ({ success: true }));
			const sandbox = agent["sandboxOps"]();
			Object.assign(agent, {
				sandboxOps: () => ({
					...sandbox,
					writeFile,
					readFileStream: async (path: string) =>
						new Response(
							"a".repeat(40_000) +
								(path.endsWith("Menu.astro") ? "menu-file-tail" : "page-file-tail"),
						).body!,
				}),
			});
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
			expect(agent.state.initialGeneration).toMatchObject({
				id: "opening",
				status: "ready",
				previewShotId: expect.any(String),
			});
			expect(bodies).toHaveLength(6);
			expect(bodies[1]?.tools.map((tool) => tool.name)).toEqual(
				expect.arrayContaining(["validate_site", "plan_site_schema", "review_site_preview"]),
			);
			expect(bodies[2]?.tools.map((tool) => tool.name)).toContain("write_file");
			expect(JSON.stringify(bodies[2]?.input)).toContain("input_image");
			expect(writeFile).toHaveBeenCalledWith(
				"/home/user/site/src/pages/index.astro",
				"<h1>Bonnie Bakes</h1>",
			);
			expect(JSON.stringify(bodies[3]?.input)).not.toContain("input_image");
			expect(bodies[4]?.tools.map((tool) => tool.name)).toContain("write_file");
			expect(JSON.stringify(bodies[4]?.input)).toContain("input_image");
			expect(bodies[5]?.tools).toEqual([]);
			expect(JSON.stringify(bodies[5]?.input)).toContain("input_image");
			expect(JSON.stringify(agent.messages)).not.toContain("iVBOR");
			await sendTurn(agent, guest, {
				...brief,
				id: "edit",
				parts: [{ type: "text", text: "What is this site about?" }],
			});
			await settled(agent);
			expect(bodies).toHaveLength(8);
			expect(
				bodies[6]?.tools.some(
					(t) => t.name === "plan_site_schema" || t.name === "review_site_preview",
				),
			).toBe(false);
			expect(JSON.stringify(bodies[6]?.input)).not.toContain("input_image");
			expect(JSON.stringify(bodies[7]?.input)).toContain("menu-file-tail");
		});
	});

	describe("while a new project is still being set up", () => {
		const page = {
			name: "write_file",
			args: { path: "src/pages/index.astro", content: "<h1>Bonnie Bakes</h1>" },
		};

		/** Setup has read what the model needs, and goes on until `finish`. */
		function settingUp(agent: BuilderAgent) {
			readyWorkspace(agent);
			let finish!: (result: { ready: boolean; error?: string }) => void;
			const setup = new Promise<{ ready: boolean; error?: string }>(
				(resolve) => (finish = resolve),
			);
			const writeFile = vi.fn(async () => ({ success: true }));
			const sandbox = agent["sandboxOps"]();
			Object.assign(agent, {
				sandboxOps: () => ({ ...sandbox, writeFile, stopProcesses: async () => {} }),
				provisionSite: async (_hostname: string, signal?: AbortSignal) => {
					agent["onScaffoldReady"]?.(true);
					const stopped = new Promise<{ ready: boolean; stopped: true }>((resolve) =>
						signal?.addEventListener("abort", () => resolve({ ready: false, stopped: true })),
					);
					const result = await Promise.race([setup, stopped]);
					if (result.ready) agent.setState({ ...agent.state, siteReady: true });
					return result;
				},
			});
			return { finish, writeFile };
		}

		it("starts the model at once and holds its first site call until the site is ready", async () => {
			const bodies = gateway(
				"I will start.",
				page,
				{ name: "validate_site", args: {} },
				"The visual check is complete.",
				"Built the bakery.",
			);
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				const { finish, writeFile } = settingUp(agent);
				await sendTurn(agent, guest, brief);
				// The build's own request, not only the interview's.
				await vi.waitFor(() => expect(bodies).toHaveLength(2));
				expect(bodies[1]?.tools.map((tool) => tool.name)).toContain("write_file");
				await vi.waitFor(() => expect(agent.state.initialGeneration?.status).toBe("building"));
				await new Promise((resolve) => setTimeout(resolve, 50));
				expect(writeFile).not.toHaveBeenCalled();
				expect(bodies).toHaveLength(2);

				finish({ ready: true });
				await settled(agent);

				expect(writeFile).toHaveBeenCalled();
				expect((await agent.getClientRecoveryState()).error).toBeUndefined();
				expect(agent.state.initialGeneration).toMatchObject({ status: "ready", id: "opening" });
			});
		});

		it("notes that a tool used the unsaved site, and that a finished one is never set up again", async () => {
			gateway(
				"I will start.",
				page,
				{ name: "validate_site", args: {} },
				"The visual check is complete.",
				"Built the bakery.",
			);
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				const { finish, writeFile } = settingUp(agent);
				const marker = () => agent["readSecret"]("unsavedSetup");
				const markers: (string | undefined)[] = [];
				writeFile.mockImplementation(async () => {
					markers.push(marker());
					return { success: true };
				});
				agent["writeSecret"]("unsavedSetup", "untouched");
				finish({ ready: true });
				await sendTurn(agent, guest, brief);
				await settled(agent);

				expect(markers).toContain("used");
				expect(markers).not.toContain("untouched");
				// No save has landed: this alone keeps a blank site from replacing the finished one.
				expect(agent.state.initialGeneration?.status).toBe("ready");
				expect(marker()).toBeUndefined();
			});
		});

		it.each([
			["agent-1", { role: "assistant" }],
			["owner-1", { role: "system", id: "site-reset-owner-1" }],
		])(
			"ends a finished build that had lost a site used by %s with the right message",
			async (loss, last) => {
				gateway(
					"I will start.",
					page,
					{ name: "validate_site", args: {} },
					"The visual check is complete.",
					"Built the bakery.",
				);
				const stub = testEnv.BuilderAgent.getByName(project);
				await stub.initializeOwnership(guest);
				await runInDurableObject(stub, async (agent) => {
					const { finish, writeFile } = settingUp(agent);
					writeFile.mockImplementation(async () => {
						agent["writeSecret"]("siteReset", loss);
						return { success: true };
					});
					finish({ ready: true });
					await sendTurn(agent, guest, brief);
					await settled(agent);

					expect(agent.state.initialGeneration?.status).toBe("ready");
					// The agent did its own lost work again; only the owner can do theirs.
					expect(agent.messages.at(-1)).toMatchObject(last);
					expect(agent["readSecret"]("siteReset")).toBeUndefined();
				});
			},
		);

		it("uploads media with a token that did not exist when the model started", async () => {
			const photo = "https://bakery.example/loaf.jpg";
			const bodies = gateway(
				"I will start.",
				{
					// A first build uploads from its content program.
					name: "run_cms_script",
					args: {
						code: `async () => await cms.upload_media({ images: [{ url: "${photo}", filename: "loaf.jpg" }] })`,
					},
				},
				{ name: "validate_site", args: {} },
				"The visual check is complete.",
				"Built the bakery.",
			);
			const provider = vi.mocked(globalThis.fetch).getMockImplementation()!;
			const uploads: (string | null)[] = [];
			vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
				const request = new Request(input, init);
				if (request.url === photo)
					return new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/jpeg" } });
				if (request.url === "https://site.example/_emdash/api/media") {
					uploads.push(request.headers.get("Authorization"));
					return Response.json({ item: { id: "media-1" } });
				}
				return provider(input, init);
			});
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				const { finish } = settingUp(agent);
				await sendTurn(agent, guest, brief);
				await vi.waitFor(() => expect(bodies).toHaveLength(2));
				expect(agent["getApiToken"]()).toBeUndefined();

				agent["persistApiToken"]("late-token");
				agent.setState({ ...agent.state, previewUrl: "https://site.example/" });
				finish({ ready: true });
				await settled(agent);

				expect(uploads).toEqual(["Bearer late-token"]);
			});
		});

		it("keeps a schema proposal asked for before the site was up", async () => {
			const bodies = gateway(
				"I will start.",
				{ name: "plan_site_schema", args: { focus: "Plan the pastry catalogue" } },
				JSON.stringify({ collections: [], entries: [], notes: ["Show seasonal pastries"] }),
				{ name: "validate_site", args: {} },
				"The visual check is complete.",
				"Built the bakery.",
			);
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				let boot: string | undefined;
				vi.spyOn(agent["env"].Sandbox, "getByName").mockReturnValue({
					getPreviewGeneration: async () => 0,
					getAuthoringRevision: async () => JSON.stringify([0, boot]),
				} as unknown as ReturnType<(typeof agent)["env"]["Sandbox"]["getByName"]>);
				const { finish } = settingUp(agent);
				await sendTurn(agent, guest, brief);
				await vi.waitFor(() => expect(bodies).toHaveLength(2));
				await new Promise((resolve) => setTimeout(resolve, 50));

				boot = "boot-1";
				finish({ ready: true });
				await settled(agent);

				expect(JSON.stringify(bodies[3]?.input)).toContain("Show seasonal pastries");
			});
		});

		it("fails the build when setup does, having changed nothing", async () => {
			const bodies = gateway("I will start.", page);
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				const { finish, writeFile } = settingUp(agent);
				await sendTurn(agent, guest, brief);
				await vi.waitFor(() => expect(bodies).toHaveLength(2));

				finish({ ready: false, error: "CMS setup did not return an API token." });
				await settled(agent);

				expect(bodies).toHaveLength(2);
				expect(writeFile).not.toHaveBeenCalled();
				expect(agent.state.initialGeneration?.status).toBe("failed");
				expect(agent.state.interruptedChange).toBeUndefined();
				expect((await agent.getClientRecoveryState()).error).toMatch(/try again/i);
				// Not that a site which never existed could not be restored.
				expect(JSON.stringify(agent.messages)).toContain(NOT_SET_UP);
			});
		});

		it("does not start the build's model when setup failed during the interview", async () => {
			const bodies = gateway("I will start.");
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				const { finish } = settingUp(agent);
				finish({ ready: false, error: "CMS setup did not return an API token." });
				await sendTurn(agent, guest, brief);
				await settled(agent);

				expect(bodies).toHaveLength(1);
				expect(agent.state.initialGeneration?.status).toBe("failed");
			});
		});

		it("stops both the model and the setup, and builds on a retry", async () => {
			const bodies = gateway(
				"I will start.",
				page,
				page,
				{ name: "validate_site", args: {} },
				"The visual check is complete.",
				"Built the bakery.",
			);
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				const { finish, writeFile } = settingUp(agent);
				await sendTurn(agent, guest, brief);
				await vi.waitFor(() => expect(bodies).toHaveLength(2));
				await agent.stopGeneration("opening");
				expect(agent.state.initialGeneration?.status).toBe("stopped");
				expect(writeFile).not.toHaveBeenCalled();

				finish({ ready: true });
				await sendTurn(agent, guest, { ...brief, id: "retry" });
				await settled(agent);
				expect(agent.state.initialGeneration).toMatchObject({ status: "ready", id: "opening" });
			});
		});

		it("sets the site up again after a restart and carries the same build on", async () => {
			const bodies = gateway(
				"I will start.",
				page,
				page,
				{ name: "validate_site", args: {} },
				"The visual check is complete.",
				"Built the bakery.",
			);
			const stub = testEnv.BuilderAgent.getByName(project);
			await stub.initializeOwnership(guest);
			await runInDurableObject(stub, async (agent) => {
				const { writeFile } = settingUp(agent);
				await sendTurn(agent, guest, brief);
				await vi.waitFor(() => expect(bodies).toHaveLength(2));
				await new Promise((resolve) => setTimeout(resolve, 50));
				expect(writeFile).not.toHaveBeenCalled();
			});
			await abortAllDurableObjects();
			await runInDurableObject(testEnv.BuilderAgent.getByName(project), async (agent) => {
				const { finish, writeFile } = settingUp(agent);
				finish({ ready: true });
				await agent.lifecycle.start();
				await settled(agent);

				// The write that was waiting sent nothing, so nobody has to review it.
				expect(agent.state.interruptedChange).toBeUndefined();
				expect(writeFile).toHaveBeenCalled();
				expect((await agent.getClientRecoveryState()).error).toBeUndefined();
				expect(agent.state.initialGeneration).toMatchObject({ status: "ready", id: "opening" });
			});
		}, 12000);
	});

	it("stops after two unavailable final screenshots even if an exploratory capture succeeded", async () => {
		const bodies = gateway(
			"I will start.",
			{ name: "view_preview", args: {} },
			{ name: "validate_site", args: {} },
			{ name: "view_preview", args: {} },
			{ name: "view_preview", args: {} },
			"The visual check was unavailable.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			const capture = agent["capturePreview"];
			const shots = vi
				.fn<typeof capture>()
				.mockResolvedValue({ ok: false, error: "Screenshot unavailable" })
				.mockImplementationOnce(capture);
			Object.assign(agent, { capturePreview: shots });
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect(shots).toHaveBeenCalledTimes(4);
			expect(bodies).toHaveLength(6);
			expect(bodies[3]?.tool_choice).toEqual({ type: "function", name: "view_preview" });
			expect(bodies[4]?.tool_choice).toEqual({ type: "function", name: "view_preview" });
			expect(bodies[5]?.tools).toEqual([]);
			expect(agent.state.initialGeneration?.status).toBe("failed");
			expect((await agent.getClientRecoveryState()).error).toMatch(/verified/);
		});
	});

	it("repairs stringified CMS arguments before Pi validates the model's call", async () => {
		const bodies = gateway(
			{ name: "content_create", args: { collection: "pages", data: '{"title":"Welcome"}' } },
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"The welcome page is ready.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			const { tools } = agent.getMcpServers();
			Object.assign(agent, {
				getMcpServers: () => ({
					servers: {},
					tools: [
						...tools,
						{
							name: "content_create",
							serverId: "cms",
							inputSchema: {
								type: "object",
								properties: { collection: { type: "string" }, data: { type: "object" } },
								required: ["collection", "data"],
							},
						},
					],
				}),
			});
			const callTool = vi.fn(agent.mcp.callTool);
			Object.assign(agent.mcp, { callTool });
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect(callTool).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "content_create",
					arguments: { collection: "pages", data: { title: "Welcome" } },
				}),
			);
			expect(bodies).toHaveLength(4);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("releases the guest's sign-in reservation after rejecting an oversized brief", async () => {
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			const response = await sendTurn(agent, guest, {
				...brief,
				parts: [{ type: "text", text: "a".repeat(1_500_001) }],
			});
			expect(response.error).toContain("too large");
			expect(agent.messages).toEqual([]);
			expect(
				await testEnv.ProjectCatalog.getByName(guest).beginClaim(guest, "account:test", 10),
			).toMatchObject({ status: "started" });
		});
	});

	it("uses one verified answer to start the build, isolates a real planner child, and joins its advice", async () => {
		const bodies = gateway(
			question,
			{ name: "plan_site_schema", args: { focus: "Plan the pastry catalogue" } },
			JSON.stringify({ collections: [], entries: [], notes: ["Show seasonal pastries"] }),
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Built the bakery.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			await sendTurn(agent, guest, brief);
			await settled(agent);
			const form = findPendingQuestionnaire(agent.messages)!;
			const answers = [{ question: "Which tone?", selected: ["Warm"], custom: "" }];
			const message = {
				id: "answer",
				role: "user" as const,
				parts: [{ type: "text" as const, text: formatQuestionnaireResponse(answers) }],
				metadata: { questionnaire: { toolCallId: form.toolCallId, answers } },
			};
			expect((await sendTurn(agent, guest, message)).error).toBeUndefined();
			expect((await sendTurn(agent, guest, message)).error).toBeUndefined();
			await settled(agent);
			expect(agent.state.initialGeneration).toMatchObject({ status: "ready", id: "opening" });
			expect(bodies).toHaveLength(6);
			expect(bodies[2]?.tools).toEqual([]);
			expect(JSON.stringify(bodies[2]?.input)).toContain("Warm");
			expect(JSON.stringify(bodies[3]?.input)).toContain("Show seasonal pastries");
			expect(agent.messages.filter((m) => m.role === "user").map((m) => m.id)).toEqual([
				"opening",
				"answer",
			]);
			expect(agent.state.lastTurnMetrics?.subcalls.calls).toBe(1);
			expect(agent.state.lastTurnMetrics?.modelHttp.requests).toBe(5);
		});
	});

	it("never treats an unverified text reply as a completed first site", async () => {
		const bodies = gateway("Starting.", "Done.", "Still done.", "Done.", "Done.");
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect(bodies).toHaveLength(5);
			expect(agent.state.initialGeneration?.status).toBe("failed");
			expect(agent.state.complete).not.toBe(true);
			expect((await agent.getClientRecoveryState()).error).toMatch(/verified/);
		});
	});

	it("does not repeat an accepted write when the Worker disappears before its reply", async () => {
		const bodies = gateway(
			"I will start.",
			{
				name: "write_file",
				args: { path: "src/pages/index.astro", content: "<h1>Bonnie Bakes</h1>" },
			},
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Built the bakery.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		const writes: string[] = [];
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			let accept!: () => void;
			const started = new Promise<void>((resolve) => {
				accept = resolve;
			});
			Object.assign(agent, {
				toolSandboxOps: () => ({
					readFile: async () => ({ success: false }),
					writeFile: (_path: string, source: string) => {
						writes.push(source);
						accept();
						return new Promise(() => {});
					},
				}),
			});
			await sendTurn(agent, guest, brief);
			await started;
			expect(
				(await sendTurn(agent, guest, { ...brief, id: "already-queued" })).error,
			).toBeUndefined();
		});
		await abortAllDurableObjects();
		const reopened = testEnv.BuilderAgent.getByName(project);
		await runInDurableObject(reopened, async (agent) => {
			readyWorkspace(agent);
			await agent.lifecycle.start();
			await settled(agent);
			expect(agent.state.interruptedChange).toBe("write_file");
			expect(agent.state.complete).not.toBe(true);
			expect((await sendTurn(agent, guest, { ...brief, id: "retry" })).error).toContain("Review");
			expect(writes).toEqual(["<h1>Bonnie Bakes</h1>"]);
			expect(bodies).toHaveLength(2);
			expect((await agent.getClientRecoveryState()).pendingMessageIds).toEqual(["already-queued"]);
			expect(await agent.acknowledgeInterruptedChange("write_file")).toBe(true);
			await settled(agent);
			expect(agent.messages.map(({ id }) => id)).toContain("already-queued");
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("continues the same interview after workerd drops the live model stream", async () => {
		let began!: () => void;
		const running = new Promise<void>((resolve) => {
			began = resolve;
		});
		const bodies = gateway(() => {
			began();
			return new Promise(() => {});
		}, question);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			await sendTurn(agent, guest, brief);
			await running;
		});
		await abortAllDurableObjects();
		const reopened = testEnv.BuilderAgent.getByName(project);
		await runInDurableObject(reopened, async (agent) => {
			readyWorkspace(agent);
			await agent.lifecycle.start();
			await settled(agent);
			expect(agent.state.initialGeneration).toMatchObject({
				status: "awaiting_answers",
				id: brief.id,
			});
			expect(bodies).toHaveLength(2);
			expect(agent.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
			expect(findPendingQuestionnaire(agent.messages)?.questions).toHaveLength(1);
			expect((await agent.getClientRecoveryState()).turnActive).toBe(false);
		});
	}, 12000);

	it("restores a settled reply and finishes saving without rebuilding the agent's tools", async () => {
		const bodies = gateway("The bakery is called Bonnie Bakes.");
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			const append = agent["appendMessage"].bind(agent);
			let ready!: () => void;
			const completing = new Promise<void>((resolve) => {
				ready = resolve;
			});
			Object.assign(agent, {
				appendMessage: async (message: Parameters<typeof append>[0]) => {
					if (message.role === "user") return append(message);
					ready();
					await new Promise(() => {});
				},
			});
			await sendTurn(agent, guest, brief);
			await completing;
		});
		await abortAllDurableObjects();
		await runInDurableObject(testEnv.BuilderAgent.getByName(project), async (agent) => {
			const recover = vi.fn(async () => {
				throw new Error("The Sandbox is starting.");
			});
			const save = vi.fn(async () => undefined);
			Object.assign(agent, { provisionSite: recover, backupSite: save });
			await agent.lifecycle.start();
			await settled(agent);
			expect(recover).not.toHaveBeenCalled();
			expect(save).toHaveBeenCalledOnce();
			expect(bodies).toHaveLength(1);
			expect(agent.messages).toMatchObject([
				brief,
				{
					role: "assistant",
					parts: [{ type: "text", text: "The bakery is called Bonnie Bakes." }],
				},
			]);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	}, 12000);

	it("cancels the provider from a second tab and starts the next input on a fresh signal", async () => {
		let began!: () => void;
		const running = new Promise<void>((resolve) => {
			began = resolve;
		});
		let cancelled = false;
		gateway(
			(signal) =>
				new Promise((_resolve, reject) => {
					began();
					signal.addEventListener(
						"abort",
						() => {
							cancelled = true;
							reject(signal.reason);
						},
						{ once: true },
					);
				}),
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Here it is.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			await sendTurn(agent, guest, brief);
			await running;
			await agent.stopGeneration("opening");
			expect(cancelled).toBe(true);
			expect(agent.state.initialGeneration?.status).toBe("stopped");
			await sendTurn(agent, guest, { ...brief, id: "retry" });
			await settled(agent);
			expect(agent.state.initialGeneration).toMatchObject({ status: "ready", id: "opening" });
		});
	});

	it("reports a restored checkout before accepting the next action without creating an uncertain write", async () => {
		const bodies = gateway(
			{ name: "write_file", args: { path: "src/pages/index.astro", content: "unverified" } },
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"The restored site is valid.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			agent["restoreUnreported"] = true;
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect(JSON.stringify(bodies[1]?.input)).toContain("restored from its last checkpoint");
			expect(JSON.stringify(bodies[2]?.input)).toContain("input_image");
			expect(agent.state.interruptedChange).toBeUndefined();
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("does not ask for review when Stop lands before a CMS write is sent", async () => {
		gateway({ name: "content_create", args: { collection: "pages", data: { title: "Hi" } } });
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			withCmsTool(agent, "content_create");
			let waiting!: () => void;
			const queued = new Promise<void>((resolve) => (waiting = resolve));
			Object.assign(agent["preview"], {
				waitForRender: (signal: AbortSignal) =>
					new Promise<void>((_resolve, reject) => {
						waiting();
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			});
			const callTool = vi.fn(agent.mcp.callTool);
			Object.assign(agent.mcp, { callTool });
			await sendTurn(agent, guest, brief);
			await queued;
			await agent.stopGeneration();
			await settled(agent);
			expect(callTool).not.toHaveBeenCalledWith(
				expect.objectContaining({ name: "content_create" }),
			);
			expect(agent.state.interruptedChange).toBeUndefined();
			expect(agent["builder"].actions.pending()).toBeUndefined();
		});
	});

	it("stops forcing checks once a reported write leaves the site unconfirmed", async () => {
		const bodies = gateway(
			{ name: "schema_update_block_type", args: { slug: "hero", label: "Hero" } },
			"The block update could not be confirmed.",
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Done.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			withCmsTool(agent, "schema_update_block_type");
			Object.assign(agent.mcp, {
				callTool: async ({ name }: { name: string }) => {
					if (name === "schema_update_block_type") throw new Error("connection lost");
					return { content: [{ type: "text", text: '{"items":[]}' }] };
				},
			});
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect(agent.state.interruptedChange).toBe("schema_update_block_type");
			expect(agent["builder"].actions.pending()).toBeUndefined();
			// No forced validate_site: writes are blocked until the owner reviews.
			expect(bodies).toHaveLength(2);
		});
	});

	it("lets the owner delete a site whose queued input waits behind an interrupted write", async () => {
		gateway(
			{ name: "content_create", args: { collection: "pages", data: { title: "Hi" } } },
			"The write may have applied.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			withCmsTool(agent, "content_create");
			let started!: () => void;
			const sent = new Promise<void>((resolve) => (started = resolve));
			let lose!: () => void;
			const lost = new Promise<void>((resolve) => (lose = resolve));
			Object.assign(agent.mcp, {
				callTool: async ({ name }: { name: string }) => {
					if (name !== "content_create") return { content: [{ type: "text", text: "{}" }] };
					started();
					await lost;
					throw new Error("connection lost");
				},
			});
			await sendTurn(agent, guest, brief);
			await sent;
			expect((await sendTurn(agent, guest, { ...brief, id: "queued" })).error).toBeUndefined();
			lose();
			await settled(agent);
			expect(agent.state.interruptedChange).toBe("content_create");
			expect((await agent.getClientRecoveryState()).pendingMessageIds).toEqual(["queued"]);
			Object.assign(agent, { eraseProjectData: async () => {} });
			expect(await agent.deleteProjectForOwner(guest)).toBe("deleted");
		});
	});

	it("refuses a retry of a message that Stop cancelled before it was saved", async () => {
		let began!: () => void;
		const running = new Promise<void>((resolve) => (began = resolve));
		gateway(
			(signal) =>
				new Promise((_resolve, reject) => {
					began();
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			const queued = { ...brief, id: "queued" };
			await sendTurn(agent, guest, brief);
			await running;
			expect((await sendTurn(agent, guest, queued)).error).toBeUndefined();
			await agent.stopGeneration();
			await settled(agent);
			expect(agent.messages.map(({ id }) => id)).not.toContain("queued");
			expect((await sendTurn(agent, guest, queued)).error).toMatch(/not saved/);
		});
	});

	it("runs a repeated shell command again instead of replaying its receipt", async () => {
		gateway(
			{ name: "exec", args: { command: "echo poll-marker" } },
			{ name: "exec", args: { command: "echo poll-marker" } },
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Done.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			const sandbox = agent["sandboxOps"]();
			const exec = vi.fn(sandbox.exec);
			Object.assign(agent, { sandboxOps: () => ({ ...sandbox, exec }) });
			await sendTurn(agent, guest, brief);
			await settled(agent);
			const polls = exec.mock.calls.filter(([command]) => String(command).includes("poll-marker"));
			expect(polls).toHaveLength(2);
		});
	});

	it("cancels a revoked account session's running and queued inputs, and keeps another session's", async () => {
		let began!: () => void;
		const running = new Promise<void>((resolve) => (began = resolve));
		let aborted = false;
		gateway(
			(signal) =>
				new Promise((_resolve, reject) => {
					began();
					signal.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(signal.reason);
						},
						{ once: true },
					);
				}),
			"Done.",
		);
		const account = "account:owner";
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(account);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			Object.assign(agent, { agentAuthStatus: async () => "live" });
			const send = async (sessionHash: string, id: string) => {
				const sent: string[] = [];
				await agent.onMessage(
					{
						id: sessionHash,
						state: {
							emdashAuth: {
								kind: "account",
								ownerKey: account,
								sessionHash,
								expiresAt: Date.now() + 3_600_000,
							},
						},
						send: (frame: string) => sent.push(frame),
						close: () => {},
					} as unknown as Parameters<BuilderAgent["onMessage"]>[0],
					encodeBuilderChatRequest({ ...brief, id }, "localhost:5173"),
				);
				return sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "builder_chat_ack");
			};
			expect((await send("stolen", "first"))?.error).toBeUndefined();
			await running;
			expect((await send("stolen", "queued"))?.error).toBeUndefined();
			expect((await send("owner", "mine"))?.error).toBeUndefined();
			await agent.revokeSessionConnections("stolen", Date.now() + 3_600_000);
			await settled(agent);
			expect(aborted).toBe(true);
			const ids = agent.messages.map(({ id }) => id);
			expect(ids).not.toContain("queued");
			expect(ids).toContain("mine");
			expect((await agent.getClientRecoveryState()).pendingMessageIds).toEqual([]);
		});
	});

	it("asks an old tab to reload without accepting a hidden change", async () => {
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			const sent: string[] = [];
			await agent.onMessage(
				{
					id: "old",
					state: { emdashAuth: { kind: "guest", ownerKey: guest } },
					send: (message: string) => sent.push(message),
				} as unknown as Parameters<BuilderAgent["onMessage"]>[0],
				JSON.stringify({
					type: "cf_agent_use_chat_request",
					id: "old",
					init: {
						method: "POST",
						body: JSON.stringify({ messages: [brief], trigger: "submit-message" }),
					},
				}),
			);
			expect(JSON.parse(sent[0]!)).toMatchObject({
				type: "cf_agent_use_chat_response",
				id: "old",
				error: true,
				done: true,
			});
			expect((await agent.getClientRecoveryState()).pendingMessageIds).toEqual([]);
			expect(agent.messages).toEqual([]);
		});
	});
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => (resolve = done));
	return { promise, resolve };
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

/** An established site whose idle container stopped after an earlier turn pinned its CMS tools. */
async function stoppedSite(agent: BuilderAgent) {
	readyWorkspace(agent);
	agent.setState({ ...agent.state, complete: true, siteReady: true });
	await sendTurn(agent, guest, { ...brief, id: "earlier" });
	await settled(agent);
	agent["pinTemplateGuidance"]("Use the scaffold's primitives.");
	const commands: string[] = [];
	const sandbox = agent["sandboxOps"]();
	Object.assign(agent, {
		// MCP connects again only once the site is back.
		getMcpServers: () => ({ servers: {}, tools: [] }),
		sandboxOps: () => ({
			...sandbox,
			exec: async (command: string) => {
				commands.push(command);
				return { success: true, exitCode: 0, stdout: "", stderr: "" };
			},
		}),
	});
	// The real recovery and saves.
	Reflect.deleteProperty(agent, "provisionSite");
	Reflect.deleteProperty(agent, "backupSite");
	return { snapshots: () => commands.filter((command) => command.includes(SNAPSHOT_PATH)) };
}

const ask = (id: string, text: string) => ({
	...brief,
	id,
	parts: [{ type: "text" as const, text }],
});

describe("a first build's content program", () => {
	beforeEach(async () => {
		await reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const program = {
		name: "run_cms_script",
		args: {
			code: 'async () => { await cms.settings_update({ title: "Bonnie Bakes" }); await cms.settings_update({ tagline: "Bread" }); return { done: true }; }',
		},
	};
	const page = {
		name: "write_file",
		args: { path: "src/pages/index.astro", content: "<h1>Bonnie Bakes</h1>" },
	};
	const latch = () => {
		let open!: () => void;
		const opened = new Promise<void>((resolve) => (open = resolve));
		return { open, opened };
	};
	/** A site whose CMS and file writes are recorded in order, each settings write passing `gate` first. */
	function site(agent: BuilderAgent, gate: () => Promise<unknown> = async () => {}) {
		const order: string[] = [];
		readyWorkspace(agent);
		withCmsTool(agent, "settings_update");
		const ops = agent as unknown as { sandboxOps(): object };
		const base = ops.sandboxOps();
		Object.assign(agent, {
			refreshAndReloadPreview: async () => {},
			toolSandboxOps: () => ({
				...base,
				readFile: async () => ({ success: false }),
				writeFile: async () => {
					order.push("page");
					return { success: true };
				},
			}),
		});
		Object.assign(agent.mcp, {
			callTool: async (request: { name: string; arguments: Record<string, unknown> }) => {
				if (request.name === "settings_update") {
					order.push(`start ${Object.keys(request.arguments)[0]}`);
					await gate();
					order.push(`end ${Object.keys(request.arguments)[0]}`);
				}
				return { content: [{ type: "text", text: '{"items":[]}' }] };
			},
		});
		return order;
	}
	const opened = async () => {
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		return stub;
	};

	it("runs while the model writes the page, which waits for it and reports it", async () => {
		const asked = latch();
		const bodies = gateway(
			"I will start.",
			program,
			async () => {
				// The page is being written while the program's first change is still under way.
				asked.open();
				return functionCall(page);
			},
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Built the bakery.",
		);
		await runInDurableObject(await opened(), async (agent) => {
			const order = site(agent, () => asked.opened);
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect(order).toEqual(["start title", "end title", "start tagline", "end tagline", "page"]);
			expect(agent.state.initialGeneration?.status).toBe("ready");
			// Photos go through the program, so they cost no step of their own.
			expect(bodies[1]?.tools.map(({ name }) => name)).not.toContain("upload_media");
			expect(JSON.stringify(bodies[2]?.input)).toContain("Running in the background");
			const reported = JSON.stringify(bodies[3]?.input);
			expect(reported).toContain("The background content program finished:");
			expect(JSON.stringify(bodies[4]?.input).split("content program finished:")).toHaveLength(2);
		});
	});

	it("tells the model what failed with the page it wrote meanwhile", async () => {
		const bodies = gateway(
			"I will start.",
			{
				...program,
				args: {
					code: 'async () => { await cms.settings_update({ title: "Bonnie" }); throw new Error("no such field"); }',
				},
			},
			page,
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Built the bakery.",
		);
		await runInDurableObject(await opened(), async (agent) => {
			site(agent);
			await sendTurn(agent, guest, brief);
			await settled(agent);
			const told = JSON.stringify(bodies[3]?.input);
			expect(told).toContain("did not finish cleanly");
			expect(told).toContain("no such field");
		});
	});

	it("runs a later program in the foreground, once there is a page", async () => {
		const bodies = gateway(
			"I will start.",
			page,
			program,
			{ name: "validate_site", args: {} },
			"The visual check is complete.",
			"Built the bakery.",
		);
		await runInDurableObject(await opened(), async (agent) => {
			site(agent);
			await sendTurn(agent, guest, brief);
			await settled(agent);
			expect(JSON.stringify(bodies[3]?.input)).not.toContain("Running in the background.");
			expect(JSON.stringify(bodies[3]?.input)).toContain("done");
		});
	});

	it("asks for review, and repeats nothing, when the Worker disappears during the program", async () => {
		const bodies = gateway("I will start.", program, () => new Promise(() => {}), page, "Done.");
		const started = latch();
		const orders: string[][] = [];
		await runInDurableObject(await opened(), async (agent) => {
			orders.push(
				site(agent, () => {
					started.open();
					return new Promise(() => {});
				}),
			);
			await sendTurn(agent, guest, brief);
			await started.opened;
		});
		await abortAllDurableObjects();
		await runInDurableObject(testEnv.BuilderAgent.getByName(project), async (agent) => {
			orders.push(site(agent));
			await agent.lifecycle.start();
			await settled(agent);
			expect(agent.state.interruptedChange).toBe("run_cms_script");
			expect(agent.state.complete).not.toBe(true);
		});
		expect(orders).toEqual([["start title"], []]);
		expect(bodies).toHaveLength(3);
	});

	it("stops the program with the turn, before its next change", async () => {
		const [started, release, writing] = [latch(), latch(), latch()];
		gateway("I will start.", program, (signal) => {
			writing.open();
			return new Promise((_resolve, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
			);
		});
		await runInDurableObject(await opened(), async (agent) => {
			const order = site(agent, () => {
				started.open();
				return release.opened;
			});
			await sendTurn(agent, guest, brief);
			await Promise.all([started.opened, writing.opened]);
			const stopping = agent.stopGeneration("opening");
			release.open();
			await stopping;
			await settled(agent);
			expect(order.filter((step) => step.startsWith("start"))).toEqual(["start title"]);
			expect(agent.state.initialGeneration?.status).toBe("stopped");
		});
	});
});

describe("follow-ups on a site that is restoring", () => {
	beforeEach(async () => {
		await reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("answers before the restore finishes, and saves nothing while it runs", async () => {
		const bodies = gateway("Ready.", "Hello! What would you like to change?");
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			const site = await stoppedSite(agent);
			const restore = deferred<{ ready: boolean }>();
			Object.assign(agent, { doRecoverSite: () => restore.promise });

			await sendTurn(agent, guest, ask("hi", "hi"));
			// The reply finishes while the restore is still under way.
			await settled(agent);
			expect(bodies[1]?.tools.map((tool) => tool.name)).toContain("schema_list_collections");
			expect(JSON.stringify(agent.messages.at(-1))).toContain("What would you like to change?");
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
			expect(agent.state.lastTurnMetrics?.error).toBeUndefined();

			restore.resolve({ ready: true });
			await pause();
			expect(site.snapshots()).toEqual([]);
		});
	});

	it("holds a tool call until the restore is back, then calls the reconnected CMS server", async () => {
		const bodies = gateway(
			"Ready.",
			{ name: "schema_list_collections", args: {} },
			"There are no collections yet.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			await stoppedSite(agent);
			const slot = deferred<{ ok: true }>();
			Object.assign(agent, {
				backupSite: async () => undefined,
				waitForSandbox: () => slot.promise,
				// No dev server answers and the site is gone, so the checkpoint is cloned.
				execRecoveryCommand: async () => ({ success: false, exitCode: 1, stdout: "", stderr: "" }),
				getArtifactsRepoForRead: async () => ({
					remote: "https://artifacts.example/site.git",
					token: "token",
				}),
				restoreDependencies: async () => 0,
				exposePreview: async () => ({ url: "http://4321-site-tok.localhost:5173/" }),
				startDevServer: async () => {},
				refreshPreviewSnapshots: async () => true,
				getApiToken: () => undefined,
			});
			const callTool = vi.fn(async (_call: object) => ({
				content: [{ type: "text", text: '{"items":[]}' }],
			}));
			Object.assign(agent.mcp, { callTool });

			await sendTurn(agent, guest, ask("list", "Which collections are there?"));
			await vi.waitFor(() => expect(bodies).toHaveLength(2));
			await pause();
			expect(callTool).not.toHaveBeenCalled();

			// The restore connects MCP again, under a new server id.
			withCmsTool(agent, "schema_list_collections");
			const reconnected = agent.getMcpServers().tools.map((tool) => ({
				...tool,
				serverId: "reconnected",
			}));
			Object.assign(agent, { getMcpServers: () => ({ servers: {}, tools: reconnected }) });
			slot.resolve({ ok: true });
			await settled(agent);
			expect(callTool).toHaveBeenCalledWith(
				expect.objectContaining({ name: "schema_list_collections", serverId: "reconnected" }),
			);
			// No tool had reached the site, so nothing of this turn was lost to the restore.
			expect(JSON.stringify(bodies[2]?.input)).toContain("items");
			expect(JSON.stringify(bodies[2]?.input)).not.toContain("restored from its last checkpoint");
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("ends the turn with the restore's error when a write waited on a failed restore", async () => {
		const bodies = gateway(
			"Ready.",
			{ name: "write_file", args: { path: "src/pages/index.astro", content: "<h1>Hi</h1>" } },
			"I could not change it.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			const site = await stoppedSite(agent);
			const restore = deferred<{ ready: boolean; error?: string }>();
			const writeFile = vi.fn(async () => ({ success: true }));
			const sandbox = agent["sandboxOps"]();
			Object.assign(agent, {
				doRecoverSite: () => restore.promise,
				sandboxOps: () => ({ ...sandbox, writeFile }),
			});

			await sendTurn(agent, guest, ask("edit", "Change the heading to Hi"));
			await vi.waitFor(() => expect(bodies).toHaveLength(2));
			restore.resolve({ ready: false, error: "The saved site snapshot could not be restored." });
			await settled(agent);
			// The refused write ends the run: with no site there is nothing more the model can do.
			expect(bodies).toHaveLength(2);
			expect(writeFile).not.toHaveBeenCalled();
			// Nothing was sent, so there is no change for the owner to review.
			expect(agent.state.interruptedChange).toBeUndefined();
			expect((await agent.getClientRecoveryState()).error).toBe(
				"Something went wrong on that turn. Please try again in a moment.",
			);
			expect(agent.state.lastTurnMetrics?.tools.write_file).toEqual(
				expect.objectContaining({ calls: 1, failures: 1 }),
			);
			expect(site.snapshots()).toEqual([]);
		});
	});

	it("connects the CMS again when the restored site's connection did not come back", async () => {
		gateway(
			"Ready.",
			{ name: "schema_list_collections", args: {} },
			"There are no collections yet.",
		);
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			await stoppedSite(agent);
			agent.setState({ ...agent.state, previewUrl: "http://4321-site-tok.localhost:5173/" });
			const connectMcp = vi.fn(async () => {
				withCmsTool(agent, "schema_list_collections");
				return true;
			});
			const callTool = vi.fn(async (_call: object) => ({
				content: [{ type: "text", text: '{"items":[]}' }],
			}));
			Object.assign(agent, {
				doRecoverSite: async () => ({ ready: true }),
				getApiToken: () => "token",
				connectMcp,
			});
			Object.assign(agent.mcp, { callTool });

			await sendTurn(agent, guest, ask("list", "Which collections are there?"));
			await settled(agent);
			expect(connectMcp).toHaveBeenCalledOnce();
			expect(callTool).toHaveBeenCalledWith(
				expect.objectContaining({ name: "schema_list_collections", serverId: "cms" }),
			);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("saves once a recovery finds the site running, and not before", async () => {
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		gateway("Ready.");
		await runInDurableObject(stub, async (agent) => {
			const site = await stoppedSite(agent);
			const probe = deferred<{
				success: boolean;
				exitCode: number;
				stdout: string;
				stderr: string;
			}>();
			const refreshed = deferred<void>();
			const refreshPreviewCache = vi.fn(() => refreshed.promise);
			const sandbox = agent["sandboxOps"]();
			Object.assign(agent, {
				waitForSandbox: async () => ({ ok: true }),
				execRecoveryCommand: () => probe.promise,
				sandboxOps: () => ({
					...sandbox,
					readFile: async () => ({ success: false }),
				}),
				exposePreview: async () => ({ url: "http://4321-site-tok.localhost:5173/" }),
				stopDevServer: async () => {},
				startDevServer: async () => {},
				refreshPreviewCache,
			});

			const recovery = agent["recoverSite"]("localhost");
			// Until the probe answers, the container may hold no site.
			await agent["backupSite"]({ quiet: true, background: true });
			expect(site.snapshots()).toEqual([]);

			probe.resolve({ success: true, exitCode: 0, stdout: "", stderr: "" });
			await vi.waitFor(() => expect(refreshPreviewCache).toHaveBeenCalled());
			await agent["backupSite"]({ quiet: true, background: true });
			expect(site.snapshots()).not.toEqual([]);
			refreshed.resolve();
			await recovery;
		});
	});

	it("lets the owner delete the site after a reply while its restore waits for a slot", async () => {
		gateway("Ready.", "Hello!");
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			await stoppedSite(agent);
			Object.assign(agent, {
				// Every slot stays taken until the deletion gives the site's place up.
				waitForSandbox: (signal: AbortSignal) =>
					new Promise((_resolve, reject) =>
						signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
					),
				eraseProjectData: async () => {},
			});

			await sendTurn(agent, guest, ask("hi", "hi"));
			await settled(agent);
			expect(await agent.deleteProjectForOwner(guest)).toBe("deleted");
		});
	});

	it("restores the site before the model when no CMS tools are known", async () => {
		const bodies = gateway("Hello!");
		const stub = testEnv.BuilderAgent.getByName(project);
		await stub.initializeOwnership(guest);
		await runInDurableObject(stub, async (agent) => {
			readyWorkspace(agent);
			agent.setState({ ...agent.state, complete: true, siteReady: true });
			Object.assign(agent, { getMcpServers: () => ({ servers: {}, tools: [] }) });
			Reflect.deleteProperty(agent, "provisionSite");
			const restore = deferred<{ ready: boolean }>();
			const doRecoverSite = vi.fn(() => restore.promise);
			Object.assign(agent, { doRecoverSite });

			await sendTurn(agent, guest, ask("hi", "hi"));
			await vi.waitFor(() => expect(doRecoverSite).toHaveBeenCalled());
			await pause();
			expect(bodies).toHaveLength(0);

			withCmsTool(agent, "schema_list_collections");
			restore.resolve({ ready: true });
			await settled(agent);
			expect(bodies).toHaveLength(1);
			expect(bodies[0]?.tools.map((tool) => tool.name)).toContain("schema_list_collections");
		});
	});
});
