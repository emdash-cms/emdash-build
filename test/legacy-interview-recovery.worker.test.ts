import {
	abortAllDurableObjects,
	env,
	evictDurableObject,
	reset,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import type { UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectInitialGeneration } from "../src/client/initial-generation.js";
import type { BuilderAgent } from "../src/worker/agent.js";
import type { ProjectCatalog } from "../src/worker/project-catalog.js";
import type { SandboxOps } from "../src/worker/sandbox-ops.js";
import legacy from "./fixtures/legacy-interview.json";

const testEnv = env as typeof env & {
	BuilderAgent: DurableObjectNamespace<BuilderAgent>;
	ProjectCatalog: DurableObjectNamespace<ProjectCatalog>;
};
const projectId = "33333333-3333-4333-8333-0000000000a1";
const ownerKey = "legacy-interview-owner";
const previewUrl = `http://4321-${projectId}-preview.localhost:5173`;
const brief: UIMessage = {
	id: "orchard-brief",
	role: "user",
	parts: [{ type: "text", text: "Build a site for Alder Orchard's cider tasting room." }],
};
const interviewPartial = "I'll give Alder Orchard a home online. ";
const buildReply = "The Alder Orchard tasting room site is ready.";
const page = "<h1>Alder Orchard cider tasting room</h1>";
const thumbnail = {
	base64:
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwzFYGAAGQAMDKiH36AAAAAElFTkSuQmCC",
	mediaType: "image/png",
};
const usage = {
	inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type ModelStream = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"];
type ModelChunk = ModelStream extends ReadableStream<infer Chunk> ? Chunk : never;

function modelStep(chunks: ModelChunk[], finish: "tool-calls" | "stop") {
	return {
		stream: new ReadableStream<ModelChunk>({
			start(stream) {
				stream.enqueue({ type: "stream-start", warnings: [] });
				for (const chunk of chunks) stream.enqueue(chunk);
				stream.enqueue({ type: "finish", finishReason: { unified: finish, raw: finish }, usage });
				stream.close();
			},
		}),
	};
}

function buildModel() {
	return new MockLanguageModelV3({
		doStream: [
			modelStep(
				[
					{
						type: "tool-call",
						toolCallId: "write-home",
						toolName: "write_file",
						input: JSON.stringify({ path: "src/pages/index.astro", content: page }),
					},
				],
				"tool-calls",
			),
			modelStep(
				[{ type: "tool-call", toolCallId: "validate", toolName: "validate_site", input: "{}" }],
				"tool-calls",
			),
			modelStep(
				[
					{ type: "text-start", id: "complete" },
					{ type: "text-delta", id: "complete", delta: buildReply },
					{ type: "text-end", id: "complete" },
				],
				"stop",
			),
		],
	});
}

function quoteIdentifier(name: string) {
	return `"${name.replaceAll('"', '""')}"`;
}

function exportRows(storage: DurableObjectStorage) {
	const tables = storage.sql.exec<{ name: string; sql: string }>(
		"SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name",
	);
	const declarations = tables.toArray().flatMap(({ name, sql }) => {
		const table = quoteIdentifier(name);
		const columns = storage.sql.exec(`SELECT * FROM ${table} LIMIT 0`).columnNames;
		const values = columns.map((name) => `quote(${quoteIdentifier(name)})`).join(", ");
		const rows = [...storage.sql.exec(`SELECT ${values} FROM ${table}`).raw()];
		return [`${sql};`, ...rows.map((row) => `INSERT INTO ${table} VALUES (${row.join(", ")});`)];
	});
	const indexes = storage.sql.exec<{ sql: string }>(
		"SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND name NOT GLOB '_cf_*' ORDER BY name",
	);
	return [...declarations, ...indexes.toArray().map(({ sql }) => `${sql};`)];
}

describe("an interrupted interview from the legacy SDK", () => {
	beforeEach(() => reset());
	afterEach(() => vi.useRealTimers());

	it("resumes as one validated first build on the same project and transcript", async () => {
		vi.setSystemTime(legacy.capturedAt);
		const agent = testEnv.BuilderAgent.getByName(projectId);
		await testEnv.ProjectCatalog.getByName(ownerKey).registerProject(
			ownerKey,
			{ id: projectId, title: "Alder Orchard", status: "building", updatedAt: legacy.capturedAt },
			10,
		);
		await runInDurableObject(agent, async (_instance, { storage }) => {
			await storage.deleteAll();
			storage.sql.exec(legacy.sql.join("\n"));
			await storage.put(legacy.kv);
			await storage.setAlarm(vi.getRealSystemTime() + legacy.alarm - legacy.capturedAt);
		});
		await evictDurableObject(agent);

		const model = buildModel();
		const effects: string[] = [];
		let renderedPage = "";
		const sandbox = {
			readFile: async () => ({ success: true, content: renderedPage }),
			writeFile: async (path, content) => {
				effects.push(`write ${path}`);
				renderedPage = content;
				return { success: true };
			},
			exec: async (command) => {
				if (command === "pnpm validate") effects.push("validate");
				return { success: true, exitCode: 0, stdout: "", stderr: "" };
			},
			fetchPort: async () =>
				new Response(`<!doctype html><html><body>${renderedPage}</body></html>`, {
					headers: { "content-type": "text/html" },
				}),
		} satisfies Pick<SandboxOps, "readFile" | "writeFile" | "exec" | "fetchPort">;
		const installBoundaries = (instance: BuilderAgent) => {
			Object.assign(instance, {
				createTurnModel: () => model,
				provisionSite: async () => ({ ready: true }),
				toolSandboxOps: () => sandbox,
				loadInitialScaffoldContext: async () => undefined,
				loadTemplateGuidance: async () => undefined,
				getMcpServers: () => ({ prompts: [], resources: [], servers: {}, tools: [] }),
				validateLiveBlockContracts: async () => ({ success: true, issues: [], evidence: [] }),
				refreshAndReloadPreview: async () => {},
				capturePreview: async () => ({ ok: true, ...thumbnail }),
				refreshSuggestions: async () => {},
				backupSite: async (options?: { background?: boolean }) => {
					effects.push(options?.background ? "checkpoint" : "final save");
				},
			});
		};
		const reopen = async () => {
			await runInDurableObject(agent, async (instance) => {
				installBoundaries(instance);
				await instance.lifecycle.start();
			});
			await runDurableObjectAlarm(agent);
			return vi.waitFor(
				async () => {
					const state = await runInDurableObject(agent, (instance) =>
						instance.getClientRecoveryState(),
					);
					expect(state.turnActive).toBe(false);
					expect(state.initialGeneration?.status).toBe("ready");
					return state;
				},
				{ timeout: 5_000 },
			);
		};

		const recovery = await reopen();
		expect(recovery.initialGeneration).toEqual({
			id: brief.id,
			status: "ready",
			previewShotId: expect.any(String),
		});
		const session = { authorized: true, previewUrl, initialMessages: recovery.messages };
		expect(await agent.openProjectSession(ownerKey)).toEqual(session);
		expect(await agent.openProjectSession("different-owner")).toEqual({ authorized: false });
		expect(recovery.messages).toMatchObject([
			brief,
			{
				id: legacy.assistantId,
				role: "assistant",
				metadata: { initialGenerationId: brief.id },
			},
			{
				id: expect.any(String),
				role: "assistant",
				metadata: { initialGenerationId: brief.id },
			},
		]);
		const card = projectInitialGeneration(recovery.messages, recovery.initialGeneration);
		expect(card?.id).toBe(brief.id);
		expect([...(card?.groupedMessageIds ?? [])]).toEqual(
			recovery.messages.slice(1).map(({ id }) => id),
		);
		expect(card?.message.parts.filter(({ type }) => type !== "step-start")).toMatchObject([
			{ type: "text", text: interviewPartial },
			{
				type: "tool-write_file",
				toolCallId: "write-home",
				state: "output-available",
				output: { success: true },
			},
			{
				type: "tool-validate_site",
				toolCallId: "validate",
				state: "output-available",
				output: { success: true, publicSiteAudit: { checkedPaths: ["/"] } },
			},
			{ type: "text", text: buildReply, state: "done" },
		]);
		expect(await agent.getPreviewThumbnail(recovery.initialGeneration!.previewShotId!)).toEqual(
			thumbnail,
		);

		await evictDurableObject(agent);
		expect(await reopen()).toEqual(recovery);
		expect(await agent.openProjectSession(ownerKey)).toEqual(session);
		expect(model.doStreamCalls).toHaveLength(3);
		expect(model.doStreamCalls[0]?.prompt).toContainEqual({
			role: "user",
			content: brief.parts,
		});
		expect(effects).toEqual([
			"write /home/user/site/src/pages/index.astro",
			"checkpoint",
			"validate",
			"final save",
		]);
	});

	it.runIf(import.meta.env.VITE_CAPTURE_LEGACY_INTERVIEW === "1")(
		"records legacy storage",
		async () => {
			const agent = testEnv.BuilderAgent.getByName(projectId);
			await agent.initializeOwnership(ownerKey);
			const snapshot = await runInDurableObject(agent, async (instance, context) => {
				const harness = instance as unknown as {
					createTurnModel(): unknown;
					provisionSite(): Promise<{ ready: boolean }>;
					_flushChunkBuffer(): void;
				};
				let finishSetup!: () => void;
				harness.provisionSite = () =>
					new Promise((resolve) => {
						finishSetup = () => {
							instance.setState({ ...instance.state, siteReady: true, previewUrl });
							resolve({ ready: true });
						};
					});
				harness.createTurnModel = () =>
					new MockLanguageModelV3({
						doStream: async () => ({
							stream: new ReadableStream({
								start(stream) {
									stream.enqueue({ type: "stream-start", warnings: [] });
									stream.enqueue({ type: "text-start", id: "interview" });
									stream.enqueue({ type: "text-delta", id: "interview", delta: interviewPartial });
								},
							}),
						}),
					});
				const broadcast = instance.broadcast.bind(instance);
				let assistantId: string | undefined;
				let partialSent = false;
				vi.spyOn(instance, "broadcast").mockImplementation((message, exclude) => {
					broadcast(message, exclude);
					if (typeof message !== "string") return;
					const frame = JSON.parse(message);
					if (frame.type !== "cf_agent_use_chat_response" || !frame.body || frame.error) return;
					const chunk = JSON.parse(frame.body);
					if (chunk.type === "start") assistantId = chunk.messageId;
					if (chunk.type === "text-delta" && chunk.delta === interviewPartial) partialSent = true;
				});
				instance.setState({ ...instance.state, appHost: "localhost:5173" });
				void instance.saveMessages([brief]).catch(() => {});
				await vi.waitFor(() => expect(partialSent).toBe(true));
				expect(assistantId).toEqual(expect.any(String));
				finishSetup();
				await vi.waitFor(() => expect(instance.state.siteReady).toBe(true));
				harness._flushChunkBuffer();
				return {
					source: legacy.source,
					assistantId,
					capturedAt: Date.now(),
					sql: exportRows(context.storage),
					kv: Object.fromEntries(await context.storage.list()),
					alarm: await context.storage.getAlarm(),
				};
			});
			await abortAllDurableObjects();
			console.log(`LEGACY_INTERVIEW_STORAGE=${JSON.stringify(snapshot)}`);
		},
	);
});
