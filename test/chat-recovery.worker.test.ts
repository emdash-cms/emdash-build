import { env, evictDurableObject, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { BuilderAgent } from "../src/worker/agent.js";
import { withVerifiedAgentAuth } from "../src/worker/agent-authorization.js";
import { seedRoot } from "../src/worker/builder/history.js";
import { digest } from "../src/worker/builder/inbox.js";
import { settled } from "./builder-turn.js";
import { TurnMetrics } from "../src/worker/turn-metrics.js";

const testEnv = env as typeof env & { BuilderAgent: DurableObjectNamespace<BuilderAgent> };
const brief = {
	id: "opening",
	role: "user" as const,
	parts: [{ type: "text" as const, text: "Build a bakery" }],
};

function putFlatRows(db: SqlStorage, rows: readonly [string, unknown][]) {
	db.exec(`CREATE TABLE cf_ai_chat_agent_messages (
		id TEXT PRIMARY KEY, message TEXT NOT NULL, created_at DATETIME
	)`);
	rows.forEach(([id, body], index) =>
		db.exec(
			"INSERT INTO cf_ai_chat_agent_messages VALUES (?, ?, ?)",
			id,
			typeof body === "string" ? body : JSON.stringify(body),
			new Date(Date.UTC(2025, 5, 1, 0, 0, index)).toISOString(),
		),
	);
}

describe("Builder recovery", () => {
	beforeEach(async () => {
		await reset();
	});
	it("imports the original assistant and user IDs once, and refuses to mark an empty pre-created root as imported", async () => {
		for (const premature of [false, true]) {
			const stub = testEnv.BuilderAgent.getByName(crypto.randomUUID());
			await stub.initializeOwnership("guest");
			await runInDurableObject(stub, async (agent) => {
				await agent["appendMessage"](brief);
				await agent["appendMessage"]({
					id: "reply",
					role: "assistant",
					parts: [{ type: "text", text: "Welcome to the bakery" }],
				});
			});
			await evictDurableObject(stub);
			await runInDurableObject(stub, async (agent) => {
				await agent.lifecycle.start();
				const pi = agent["builder"].pi;
				const seed = () => seedRoot(pi, agent["history"], agent["ctx"].storage.sql);
				if (premature) {
					await pi.messages();
					await expect(seed()).rejects.toThrow("verify");
				} else {
					await seed();
					await seed();
					const entries = await pi.messages();
					expect(entries.filter((e) => e.kind === "builder.history").map((e) => e.data)).toEqual([
						"opening",
						"reply",
					]);
					expect(entries.flatMap((e) => e.model?.map((m) => m.role) ?? [])).toEqual([
						"user",
						"assistant",
					]);
				}
				expect((await agent.getClientRecoveryState()).messages.map((m) => m.id)).toEqual([
					"opening",
					"reply",
				]);
			});
		}
	});

	it("recovers text-only legacy history and imports only real tool results into Pi", async () => {
		const stub = testEnv.BuilderAgent.getByName(crypto.randomUUID());
		await stub.initializeOwnership("guest");
		const corrupt = "{unparseable";
		await runInDurableObject(stub, (agent) => {
			putFlatRows(agent["ctx"].storage.sql, [
				["opening", { id: "opening", role: "user", content: "Build a bakery" }],
				["bad", corrupt],
				[
					"reply",
					{
						id: "reply",
						role: "assistant",
						content: "Welcome to the bakery",
						parts: [null, { type: "file", url: "data:image/png;base64,ab" }],
						toolInvocations: [
							{
								toolCallId: "old-complete",
								toolName: "read_file",
								state: "result",
								args: { path: "index.astro" },
								result: "Existing file",
							},
							{
								toolCallId: "old-interrupted",
								toolName: "write_file",
								state: "call",
								args: { path: "index.astro" },
							},
						],
					},
				],
				["follow-up", { id: "follow-up", role: "user", content: "Add the weekend opening hours" }],
			]);
		});
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			await agent.lifecycle.start();
			const db = agent["ctx"].storage.sql;
			const view = (await agent.getClientRecoveryState()).messages;
			expect(view).toMatchObject([
				brief,
				{
					id: "reply",
					parts: [
						{ type: "text", text: "Welcome to the bakery" },
						{
							type: "tool-read_file",
							toolCallId: "old-complete",
							state: "output-available",
							output: "Existing file",
						},
						{
							type: "tool-write_file",
							toolCallId: "old-interrupted",
							state: "output-error",
							errorText: expect.stringContaining("did not finish"),
						},
					],
				},
				{ id: "follow-up", parts: [{ type: "text", text: "Add the weekend opening hours" }] },
			]);
			expect(await agent.getClaimableProjectSummary("guest")).toMatchObject({
				title: "Build a bakery",
				createdAt: Date.UTC(2025, 5, 1),
			});
			expect(db.exec("SELECT message FROM cf_ai_chat_agent_messages WHERE id='bad'").one()).toEqual(
				{ message: corrupt },
			);

			const pi = agent["builder"].pi;
			await seedRoot(pi, agent["history"], db);
			const model = (await pi.messages()).flatMap((entry) => entry.model ?? []);
			expect(model.map(({ role }) => role)).toEqual([
				"user",
				"assistant",
				"assistant",
				"toolResult",
				"user",
			]);
			expect(model[2]).toMatchObject({
				content: [{ type: "toolCall", name: "read_file", arguments: { path: "index.astro" } }],
			});
			const assistant = model[2];
			const call = assistant?.role === "assistant" ? assistant.content[0] : undefined;
			expect(model[3]).toMatchObject({
				toolName: "read_file",
				toolCallId: call?.type === "toolCall" ? call.id : null,
				content: [{ type: "text", text: JSON.stringify("Existing file") }],
			});
		});
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			await agent.lifecycle.start();
			expect((await agent.getClientRecoveryState()).messages.map(({ id }) => id)).toEqual([
				"opening",
				"reply",
				"follow-up",
			]);
		});
	});

	it("keeps the existing Sessions path when a legacy table remains after the project moved on", async () => {
		const stub = testEnv.BuilderAgent.getByName(crypto.randomUUID());
		await stub.initializeOwnership("guest");
		await runInDurableObject(stub, async (agent) => {
			await agent["appendMessage"](brief);
			await agent["appendMessage"]({
				id: "after-upgrade",
				role: "user",
				parts: [{ type: "text", text: "Change the menu" }],
			});
			putFlatRows(agent["ctx"].storage.sql, [
				["opening", brief],
				["orphan", { id: "orphan", role: "assistant", content: "Old alternate answer" }],
			]);
		});
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			await agent.lifecycle.start();
			expect((await agent.getClientRecoveryState()).messages.map(({ id }) => id)).toEqual([
				"opening",
				"after-upgrade",
			]);
			expect(
				agent["ctx"].storage.sql
					.exec("SELECT COUNT(*) AS count FROM cf_ai_chat_agent_messages")
					.one(),
			).toEqual({ count: 2 });
		});
	});

	it("opens long conversations with the brief and recent context, and streams the full owned chat", async () => {
		const projectId = crypto.randomUUID();
		const stub = testEnv.BuilderAgent.getByName(projectId);
		await stub.initializeOwnership("guest");
		const ids = ["opening"];
		await runInDurableObject(stub, async (agent) => {
			const history = agent["history"];
			await history.importMessage(brief, { parentId: null, createdAt: 1 });
			for (let index = 0; index < 7; index++) {
				const id = `long-${index}`;
				await history.importMessage(
					{ id, role: "assistant", parts: [{ type: "text", text: "detail ".repeat(110_000) }] },
					{ parentId: ids.at(-1)!, createdAt: index + 2 },
				);
				ids.push(id);
			}
		});
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			await agent.lifecycle.start();
			expect((await agent.getClientRecoveryState()).messages.map(({ id }) => id)).toEqual([
				"opening",
				"long-2",
				"long-3",
				"long-4",
				"long-5",
				"long-6",
			]);
			expect(await agent.getClaimableProjectSummary("guest")).toMatchObject({
				title: "Build a bakery",
				createdAt: 1,
			});
			await agent["appendMessage"]({
				id: "warm",
				role: "assistant",
				parts: [{ type: "text", text: "reply ".repeat(130000) }],
			});
			ids.push("warm");
			const recovered = await agent.getClientRecoveryState();
			expect(recovered.messages.map((m) => m.id)).toEqual([
				"opening",
				"long-3",
				"long-4",
				"long-5",
				"long-6",
				"warm",
			]);
			expect(recovered.historyBefore).toBe("long-3");
		});
		const url = `https://build.test/agents/builder-agent/${projectId}/get-messages`;
		expect((await stub.fetch(url)).status).toBe(404);
		const response = await stub.fetch(
			withVerifiedAgentAuth(new Request(url), { ownerKey: "guest", kind: "guest" }),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect((await response.json<{ id: string }[]>()).map(({ id }) => id)).toEqual(ids);
	});

	it("finishes only the save when an eviction interrupts a completed response", async () => {
		const stub = testEnv.BuilderAgent.getByName(crypto.randomUUID());
		await stub.initializeOwnership("guest");
		await runInDurableObject(stub, async (agent) => {
			const inbox = agent["inbox"];
			const payload = JSON.stringify(brief);
			inbox.accept({ id: "action", message: brief }, payload, await digest(payload));
			const metrics = new TurnMetrics({
				turnId: "action",
				kind: "follow-up",
				resumed: false,
				stepCap: 256,
				model: "fixture",
			});
			inbox.update(inbox.next()!, { kind: "saving", record: metrics.finish("finished")! });
		});
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			let saves = 0;
			Object.assign(agent, {
				backupSite: async () => {
					saves++;
					return "push failed for art_v1_0123abcd?expires=99";
				},
			});
			await agent.lifecycle.start();
			await settled(agent);
			expect(saves).toBe(1);
			expect(agent.state.lastTurnMetrics?.turnId).toBe("action");
			expect(agent.state.lastTurnMetrics?.error).not.toContain("art_v1_0123abcd");
			expect(agent.state.turnActive).toBe(false);
		});
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			await agent.lifecycle.start();
			expect((await agent.getClientRecoveryState()).pendingMessageIds).toEqual([]);
		});
	});
});
