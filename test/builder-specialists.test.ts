import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { AssistantMessage, Model, ProviderStreams, ToolCall } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createRegistry, defineTool, Harness, ToolResultEntry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBuilderSpecialists } from "../src/worker/builder/specialists.js";
import type { BuilderSpecialistSettlement } from "../src/worker/builder/specialists.js";

const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=";
const blankFindings = { findings: [], limitations: ["Only the home page was supplied."] };
const schema = {
	collections: [
		{
			name: "stories",
			purpose: "Member stories",
			fields: [{ name: "editor", type: "reference", target: "editors" }],
		},
		{ name: "editors", purpose: "Editorial bylines", fields: [] },
	],
	entries: [{ collection: "stories", title: "A first story" }],
	notes: [],
};
const model: Model<"openai-responses"> = {
	id: "fixture",
	name: "Fixture",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "https://not-used.invalid",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: false,
	contextWindow: 32_000,
	maxTokens: 8_000,
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function call(name: string, id = name): ToolCall {
	return {
		type: "toolCall",
		id,
		name,
		arguments: name === "write_file" ? {} : { focus: "Check the brief" },
	};
}

function waitForAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

function latch() {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

type ChildReply = string | ToolCall;
type ChildRequest = {
	messages: Parameters<ProviderStreams["streamSimple"]>[1]["messages"];
	payload: unknown;
	signal: AbortSignal;
};

async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), "builder-specialists-"));
	cleanups.push(() => rm(directory, { recursive: true, force: true }));
	const database = join(directory, "session.sqlite");
	const requests: ChildRequest[] = [];
	const settlements: BuilderSpecialistSettlement[] = [];
	const writes = vi.fn();
	const options = {
		clock: 0,
		loseNotification: false,
		revision: "site:1",
		siteOpened: async () => true,
		readRevision: async (_signal: AbortSignal): Promise<string | null> => options.revision,
		rootCalls: [call("review_site_preview")],
		answer: async (_request: ChildRequest): Promise<ChildReply> => JSON.stringify(blankFindings),
	};
	const readPreview = vi.fn(async () => [
		{ label: "home at 375px", mediaType: "image/png" as const, base64: png },
	]);
	const extension = createBuilderSpecialists({
		siteOpened: () => options.siteOpened(),
		readRevision: (signal) => options.readRevision(signal),
		readPlanningContext: async () => "A member publication with editorial bylines.",
		readPreview,
		onSettled: (settlement) => settlements.push(settlement),
	});
	const writeTool = defineTool({
		name: "write_file",
		description: "Write a file",
		parameters: obj({}),
		execute: async () => {
			writes();
			return { output: [{ type: "text", text: "written" }] };
		},
	});
	const stream: ProviderStreams["streamSimple"] = (_model, transcript, streamOptions) => {
		const eventStream = createAssistantMessageEventStream();
		const reply: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			timestamp: Date.now() + options.clock,
			usage: {
				input: 45,
				output: 14,
				totalTokens: 59,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { ...model.cost, total: 0 },
			},
		};
		const messages = transcript.messages;
		const signal = streamOptions?.signal ?? new AbortController().signal;
		void (async () => {
			try {
				const payload = await streamOptions?.onPayload?.({ model: model.id }, model);
				const isRoot = messages.some(
					(message) =>
						message.role === "system" && message.sections?.instructions?.includes("root-fixture"),
				);
				if (
					isRoot &&
					messages.filter((message) => message.role !== "system").at(-1)?.role === "user"
				) {
					reply.content = options.rootCalls;
					reply.stopReason = "toolUse";
				} else if (isRoot) {
					reply.content = [{ type: "text", text: "Finished." }];
				} else {
					const request = { messages, payload, signal };
					requests.push(request);
					const answer = await options.answer(request);
					reply.content = typeof answer === "string" ? [{ type: "text", text: answer }] : [answer];
					reply.stopReason = typeof answer === "string" ? "stop" : "toolUse";
				}
				eventStream.push({
					type: "done",
					reason: reply.stopReason === "toolUse" ? "toolUse" : "stop",
					message: reply,
				});
			} catch (error) {
				reply.stopReason = signal.aborted ? "aborted" : "error";
				reply.errorMessage = String(error);
				eventStream.push({ type: "error", reason: reply.stopReason, error: reply });
			}
		})();
		return eventStream;
	};
	const models = createModels();
	models.setProvider(
		createProvider({
			id: model.provider,
			auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
			models: [model],
			api: { stream, streamSimple: stream },
		}),
	);
	const registry = createRegistry();
	registry.install(extension);
	registry.install({ name: "fixture-write", tools: [writeTool] });
	async function open() {
		const storage = await openNodeSqliteStorage(database);
		if (options.loseNotification) {
			const commit = storage.commit.bind(storage);
			storage.commit = (batches, receive, context) =>
				commit(
					batches.map((batch) =>
						batch.map((write) => {
							if (write.type !== "submission" || !write.value.notify) return write;
							const { notify: _notify, ...value } = write.value;
							return { type: "submission", value };
						}),
					),
					receive,
					context,
				);
		}
		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				now: () => Date.now() + options.clock,
				settings: { retry: { maxRetries: 1, baseDelayMs: 1 }, compaction: { enabled: false } },
			},
			ctx,
		);
		cleanups.push(() => harness.close(ctx));
		const root = await harness.root(ctx, {
			agent: {
				model: { provider: model.provider, modelId: model.id },
				instructions: "root-fixture",
				tools: [...extension.tools, writeTool],
			},
		});
		return { harness, root };
	}
	async function storedChildren() {
		const storage = await openNodeSqliteStorage(database);
		try {
			const conversations = (await storage.scanConversations({}, 10, undefined, ctx)).items;
			return await Promise.all(
				conversations
					.filter((conversation) => conversation.owner)
					.map(async (conversation) => ({
						conversation,
						submissions: (
							await storage.scanSubmissions({ conversationId: conversation.id }, 10, undefined, ctx)
						).items,
					})),
			);
		} finally {
			await storage.close(ctx);
		}
	}
	return { options, requests, settlements, writes, writeTool, readPreview, open, storedChildren };
}

async function results(root: Awaited<ReturnType<Harness["root"]>>) {
	const { items } = await root.entries({ order: "ascending" }, 50, undefined, ctx);
	return items.filter(ToolResultEntry.is).flatMap((entry) => {
		const message = entry.model?.[0];
		if (message?.role !== "toolResult") return [];
		return [
			{
				name: message.toolName,
				error: message.isError,
				text: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
			},
		];
	});
}

describe("Pi builder specialists", () => {
	it("runs independent specialists in parallel, hands back typed revision-bound reports and excludes writer tools", async () => {
		const f = await fixture();
		f.options.rootCalls = [call("plan_site_schema"), call("review_site_preview")];
		const ready = latch();
		f.options.answer = async ({ messages }) => {
			if (f.requests.length === 2) ready.release();
			await ready.promise;
			return JSON.stringify(
				messages.some((message) => message.role === "user" && typeof message.content === "string")
					? schema
					: blankFindings,
			);
		};
		const { root } = await f.open();
		const submission = await root.submit(
			{ type: "input", content: "Build the member publication." },
			ctx,
		);
		expect((await submission.wait(ctx)).status).toBe("done");
		const reports = (await results(root)).map((result) => JSON.parse(result.text));
		expect(reports).toEqual([
			{ role: "schema", revision: "site:1", advisory: true, report: schema },
			{ role: "preview", revision: "site:1", advisory: true, report: blankFindings },
		]);
		expect(
			f.requests.some(({ messages }) =>
				messages.some(
					(message) =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "image" && part.data === png),
				),
			),
		).toBe(true);
		for (const request of f.requests) {
			expect(request.payload).toMatchObject({
				max_output_tokens: 1_500,
				tools: [],
				tool_choice: "none",
			});
			expect(
				request.messages.flatMap((message) =>
					message.role === "system" ? (message.toolsAdded ?? []) : [],
				),
			).toEqual([]);
		}
		expect(f.writes).not.toHaveBeenCalled();
		expect(f.settlements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "schema",
					outcome: "accepted",
					models: { "fixture/fixture": expect.objectContaining({ totalTokens: 59 }) },
				}),
				expect.objectContaining({ role: "preview", outcome: "accepted" }),
			]),
		);
	});

	it("rejects a provider-emitted child write and leaves the root as the only writer", async () => {
		const f = await fixture();
		f.options.answer = async () => call("write_file", "forged-write");
		const { root } = await f.open();
		await (await root.submit({ type: "input", content: "Review the site." }, ctx)).wait(ctx);
		expect(await results(root)).toEqual([
			expect.objectContaining({
				error: true,
				text: expect.stringMatching(/specialist_failed|invalid_report/),
			}),
		]);
		expect(f.writes).not.toHaveBeenCalled();
		f.options.rootCalls = [call("write_file")];
		await root.configure({ tools: [f.writeTool] }, ctx);
		await (
			await root.submit({ type: "input", content: "Change the price to £10." }, ctx)
		).wait(ctx);
		expect(f.writes).toHaveBeenCalledOnce();
		expect(f.requests).toHaveLength(1);
	});

	it("drops stale findings, rejects unobserved view labels and limits one review per revision", async () => {
		const f = await fixture();
		f.options.rootCalls = [call("review_site_preview", "a"), call("review_site_preview", "b")];
		f.options.answer = async () => {
			f.options.revision = "site:2";
			return JSON.stringify(blankFindings);
		};
		const { root } = await f.open();
		await (await root.submit({ type: "input", content: "Review twice." }, ctx)).wait(ctx);
		expect((await results(root)).map(({ text }) => text.split(":")[0]).sort()).toEqual([
			"specialist_limit",
			"stale_revision",
		]);
		expect(f.readPreview).toHaveBeenCalledOnce();
		f.options.rootCalls = [call("review_site_preview", "c")];
		f.options.answer = async () =>
			JSON.stringify({
				findings: [
					{
						view: "desktop",
						severity: "minor",
						location: "footer",
						evidence: "Bad wrap",
						suggestion: "Wrap the links",
					},
				],
				limitations: [],
			});
		await (
			await root.submit({ type: "input", content: "Review the new revision." }, ctx)
		).wait(ctx);
		expect((await results(root)).at(-1)).toMatchObject({
			error: true,
			text: expect.stringContaining("invalid_report"),
		});
		f.options.revision = "site:3";
		f.options.rootCalls = [call("review_site_preview", "d")];
		await (
			await root.submit({ type: "input", content: "Review a third revision." }, ctx)
		).wait(ctx);
		expect((await results(root)).at(-1)).toMatchObject({
			error: true,
			text: expect.stringContaining("specialist_limit"),
		});
		expect(f.requests).toHaveLength(2);
	});

	it("aborts a running specialist with its owner", async () => {
		const f = await fixture();
		f.options.answer = ({ signal }) => waitForAbort(signal);
		const { root, harness } = await f.open();
		const submission = await root.submit({ type: "input", content: "Review the site." }, ctx);
		await vi.waitFor(() => expect(f.requests).toHaveLength(1));
		await root.abort(ctx);
		expect(await submission.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(f.requests[0]?.signal.aborted).toBe(true);
		expect((await harness.inspect(ctx)).submissions).toHaveLength(0);
	});

	it("aborts unfinished review at the durable deadline and continues the root turn", async () => {
		const f = await fixture();
		f.options.answer = ({ signal }) => waitForAbort(signal);
		const { root, harness } = await f.open();
		const submission = await root.submit({ type: "input", content: "Review the site." }, ctx);
		await vi.waitFor(() => expect(f.requests).toHaveLength(1));
		f.options.clock = 61_000;
		harness.resume();
		expect(await submission.wait(ctx)).toMatchObject({ status: "done" });
		expect(f.requests[0]?.signal.aborted).toBe(true);
		expect(await results(root)).toEqual([
			expect.objectContaining({ error: true, text: expect.stringContaining("specialist_timeout") }),
		]);
	});

	it("starts a specialist's time only once there is a site", async () => {
		const f = await fixture();
		f.options.siteOpened = async () => {
			// Setup took longer than any specialist may.
			f.options.clock = 61_000;
			return true;
		};
		const { root } = await f.open();
		const submission = await root.submit({ type: "input", content: "Review the site." }, ctx);
		expect(await submission.wait(ctx)).toMatchObject({ status: "done" });
		expect(await results(root)).toEqual([expect.objectContaining({ error: false })]);
	});

	it("starts no specialist without a site", async () => {
		const f = await fixture();
		f.options.siteOpened = async () => false;
		const { root } = await f.open();
		const submission = await root.submit({ type: "input", content: "Review the site." }, ctx);
		expect(await submission.wait(ctx)).toMatchObject({ status: "done" });
		expect(f.requests).toHaveLength(0);
		expect(await results(root)).toEqual([
			expect.objectContaining({ error: true, text: expect.stringContaining("no_site") }),
		]);
	});

	it("recovers a timely committed report when its notification is lost", async () => {
		const f = await fixture();
		f.options.loseNotification = true;
		f.options.answer = ({ signal }) => waitForAbort(signal);
		const before = await f.open();
		const initial = await before.root.submit({ type: "input", content: "Review the site." }, ctx);
		await vi.waitFor(() => expect(f.requests).toHaveLength(1));
		await before.harness.close(ctx);
		f.options.answer = async () => JSON.stringify(blankFindings);
		const { root, harness } = await f.open();
		const submission = (await harness.submission(initial.id, ctx))!;
		harness.resume();
		await vi.waitFor(async () => {
			const children = await f.storedChildren();
			expect(children[0]?.submissions[0]).toMatchObject({ status: "done" });
		});
		expect(await submission.status(ctx)).toMatchObject({ status: "placed" });
		f.options.clock = 61_000;
		harness.resume();
		expect(await submission.wait(ctx)).toMatchObject({ status: "done" });
		expect(await results(root)).toEqual([
			expect.objectContaining({ error: false, text: expect.stringContaining('"advisory":true') }),
		]);
	});

	it.each(["before creation", "after submission", "while joining"])(
		"reuses its durable work after a restart %s",
		async (stage) => {
			const f = await fixture();
			const reached = latch();
			let reads = 0;
			f.options.readRevision = async (signal) => {
				reads += 1;
				if (
					(stage === "before creation" && reads === 1) ||
					(stage === "while joining" && reads === 3)
				) {
					reached.release();
					return waitForAbort(signal);
				}
				return f.options.revision;
			};
			if (stage === "after submission") {
				f.options.answer = ({ signal }) => {
					reached.release();
					return waitForAbort(signal);
				};
			}
			const before = await f.open();
			const submission = await before.root.submit(
				{ type: "input", content: "Review the site." },
				ctx,
			);
			await reached.promise;
			await before.harness.close(ctx);
			f.options.answer = async () => JSON.stringify(blankFindings);
			const after = await f.open();
			const recovered = await after.harness.submission(submission.id, ctx);
			expect(await recovered?.wait(ctx)).toMatchObject({ status: "done" });
			expect(await results(after.root)).toEqual([
				expect.objectContaining({ error: false, text: expect.stringContaining('"advisory":true') }),
			]);
			await after.harness.close(ctx);
			const children = await f.storedChildren();
			expect(children).toHaveLength(1);
			expect(children[0]?.submissions).toHaveLength(1);
			expect(f.readPreview).toHaveBeenCalledOnce();
		},
	);
});
