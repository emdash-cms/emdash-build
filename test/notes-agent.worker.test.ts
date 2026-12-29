import {
	abortAllDurableObjects,
	env,
	evictDurableObject,
	reset,
	runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UIMessage } from "ai";
import { notesText, type NoteAnswer, type PageNote } from "../src/shared/page-notes.js";
import type { BuilderAgent } from "../src/worker/agent.js";
import { gateway, readyWorkspace, sendTurn, settled } from "./builder-turn.js";

const testEnv = env as typeof env & { BuilderAgent: DurableObjectNamespace<BuilderAgent> };
const guest = "notes-owner";
const HOME = "/home/user/site/src/pages/index.astro";
const PAGE = '<h1>Bonnie Bakes</h1>\n<p class="hours">Open 9 to 5</p>\n';

function note(n: number, name: string, words: string, more: Partial<PageNote> = {}): PageNote {
	const thing = { name, kind: "text", html: "<p>", at: [1, 40] as [number, number] };
	return { id: `note-${n}`, n, words, path: "/", width: 1024, things: [thing], ...more };
}

function notesMessage(id: string, items: PageNote[]) {
	return {
		id,
		role: "user" as const,
		parts: [{ type: "text" as const, text: notesText(items) }],
		metadata: { notes: { items, cleared: [] } },
	};
}

const plain = (id: string, text: string) => ({
	id,
	role: "user" as const,
	parts: [{ type: "text" as const, text }],
});

const answer = (note: number, result: NoteAnswer["result"], say: string) => ({
	name: "answer_note",
	args: { note, result, say },
});
const edit = (oldText: string, newText: string) => ({
	name: "edit_file",
	args: { path: "src/pages/index.astro", oldText, newText },
});
const validate = { name: "validate_site", args: {} };

/** The answers a client would read from the chat. */
function answers(messages: UIMessage[]) {
	return messages.flatMap((message) =>
		message.parts.flatMap((part) =>
			part.type === "dynamic-tool" &&
			part.toolName === "answer_note" &&
			part.state === "output-available" &&
			(part.output as { success?: boolean }).success
				? [part.input]
				: [],
		),
	);
}

/** An established site with one page and one CMS entry, both kept outside the agent. */
function site() {
	const files = new Map([[HOME, PAGE]]);
	const bun = { price: "4.20", title: "Cardamom bun" };
	const shots: string[] = [];
	const broken = new Set<string>();
	const open = (agent: BuilderAgent) => {
		readyWorkspace(agent);
		agent.setState({ ...agent.state, complete: true, siteReady: true });
		const sandbox = agent["sandboxOps"]();
		Object.assign(agent, {
			sandboxOps: () => ({
				...sandbox,
				exec: async (command: string) => {
					if (command.includes("agent-browser")) shots.push(command);
					return { success: true, exitCode: 0, stdout: "validated", stderr: "" };
				},
				readFile: async (path: string) =>
					path.endsWith(".png")
						? { success: true, content: "iVBORw0KGgo=" }
						: { success: files.has(path), content: files.get(path) ?? "" },
				writeFile: async (path: string, content: string) => {
					if (broken.has("write_file")) throw new Error("No space left on device");
					files.set(path, content);
					return { success: true };
				},
			}),
			getMcpServers: () => ({
				servers: {},
				tools: [
					"schema_list_collections",
					"schema_get_collection",
					"content_get",
					"content_update",
				].map((name) => ({
					name,
					serverId: "cms",
					inputSchema: { type: "object", properties: {} },
				})),
			}),
		});
		Reflect.deleteProperty(agent, "capturePreview");
		Object.assign(agent.mcp, {
			callTool: async ({ name, arguments: args }: { name: string; arguments: any }) => {
				if (broken.has(name)) return { isError: true, content: [{ type: "text", text: "No." }] };
				if (name === "content_update") Object.assign(bun, args.data);
				const item = { id: "bun", status: "published", data: { ...bun } };
				const reply = name.startsWith("content_") ? { item, _rev: "rev-1" } : { items: [] };
				return { content: [{ type: "text", text: JSON.stringify(reply) }] };
			},
		});
	};
	return { files, bun, shots, broken, open };
}

async function builder() {
	const stub = testEnv.BuilderAgent.getByName(crypto.randomUUID());
	await stub.initializeOwnership(guest);
	return stub;
}

const inputs = (body: { input: unknown[] } | undefined) => JSON.stringify(body?.input);
const toolNames = (body: { tools: { name: string }[] } | undefined) =>
	body?.tools.map((tool) => tool.name) ?? [];

describe("notes on the page", () => {
	beforeEach(async () => {
		await reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("changes one note, answers another, and saves both with the message", async () => {
		const bodies = gateway(
			// The edit and its answer in one step: the answer counts the edit made before it.
			[edit("Open 9 to 5", "Open 8 to 4"), answer(1, "done", "The hours now say 8 to 4.")],
			answer(2, "answered", "It is the name of your bakery."),
			validate,
			"The visual check is complete.",
			"Both notes are done.",
		);
		const notes = notesMessage("notes", [
			note(1, "Opening hours", "8 to 4 now"),
			note(2, "Heading", "Do we need this?"),
		]);
		const { files, open } = site();
		await runInDurableObject(await builder(), async (agent) => {
			open(agent);
			expect((await sendTurn(agent, guest, notes)).error).toBeUndefined();
			await settled(agent);

			expect(files.get(HOME)).toContain("Open 8 to 4");
			expect(agent.messages[0]).toMatchObject({ id: "notes", metadata: notes.metadata });
			expect(answers(agent.messages)).toEqual([
				{ note: 1, result: "done", say: "The hours now say 8 to 4." },
				{ note: 2, result: "answered", say: "It is the name of your bakery." },
			]);
			expect(toolNames(bodies[0])).toContain("answer_note");
			expect(toolNames(bodies[0])).not.toContain("exec");
			expect(inputs(bodies[0])).toContain("They say: 8 to 4 now");
			expect(bodies).toHaveLength(5);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("refuses notes it cannot read, and saves none of the message", async () => {
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			const message = notesMessage("notes", [note(1, "Heading", "Bigger"), note(2, "Hours", " ")]);
			expect((await sendTurn(agent, guest, message)).error).toMatch(/could not be read/);
			expect((await agent.getClientRecoveryState()).pendingMessageIds).toEqual([]);
			expect(agent.messages).toEqual([]);
		});
	});

	it("checks nothing when every note was only a question", async () => {
		const bodies = gateway(
			answer(1, "answered", "It is the name of your bakery."),
			"That is your answer.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			await sendTurn(agent, guest, notesMessage("notes", [note(1, "Heading", "Do we need this?")]));
			await settled(agent);
			expect(bodies).toHaveLength(2);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("refuses an answer that claims a change nobody made, or names a note nobody sent", async () => {
		const bodies = gateway(
			answer(3, "done", "The hours now say 8 to 4."),
			edit("Not on the page", "Open 8 to 4"),
			answer(3, "done", "The hours now say 8 to 4."),
			answer(1, "answered", "Hello."),
			answer(3, "not_done", "Tell me the new hours and I'll change them."),
			"Done.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			await sendTurn(
				agent,
				guest,
				notesMessage("notes", [note(3, "Opening hours", "Change this")]),
			);
			await settled(agent);
			expect(inputs(bodies[1])).toContain("Nothing on the site has changed");
			expect(inputs(bodies[3])?.match(/Nothing on the site has changed/g)).toHaveLength(2);
			expect(inputs(bodies[4])).toContain("There is no note 1");
			expect(answers(agent.messages)).toEqual([
				{ note: 3, result: "not_done", say: "Tell me the new hours and I'll change them." },
			]);
		});
	});

	it.each([
		["write_file", { path: "src/pages/index.astro", content: "<h1>New</h1>" }],
		[
			"run_cms_script",
			{
				code: "async () => { await cms.content_update({ collection: 'menu', id: 'bun', _rev: 'rev-1', data: { price: '1' } }); }",
			},
		],
	])("refuses an answer that claims a change when %s failed", async (name, args) => {
		const bodies = gateway(
			{ name, args },
			answer(1, "done", "It is changed."),
			answer(1, "not_done", "That did not work."),
			validate,
			"The visual check is complete.",
			"Done.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			const world = site();
			world.broken.add("write_file").add("content_update");
			world.open(agent);
			await sendTurn(agent, guest, notesMessage("notes", [note(1, "Heading", "Say New")]));
			await settled(agent);
			expect(inputs(bodies[2])).toContain("Nothing on the site has changed");
			expect(answers(agent.messages)).toMatchObject([{ result: "not_done" }]);
		});
	});

	it("sends the model back for a note it left open, and gives up after three reminders", async () => {
		const bodies = gateway(
			"All done!",
			answer(1, "answered", "It is the name of your bakery."),
			"All done!",
			"All done!",
			"All done!",
			"All done!",
		);
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			await sendTurn(
				agent,
				guest,
				notesMessage("notes", [note(1, "Heading", "Why?"), note(2, "Opening hours", "Later")]),
			);
			await settled(agent);
			expect(inputs(bodies[1])).toContain("Notes 1 and 2 have no answer yet");
			expect(inputs(bodies[3])).toContain("Note 2 has no answer yet");
			expect(bodies).toHaveLength(6);
			expect(answers(agent.messages)).toHaveLength(1);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("keeps its tools after the final look until every note has an answer", async () => {
		const bodies = gateway(
			edit("Open 9 to 5", "Open 8 to 4"),
			validate,
			"The visual check is complete.",
			answer(1, "done", "The hours now say 8 to 4."),
			"The visual check is complete.",
			"The hours are changed.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			await sendTurn(agent, guest, notesMessage("notes", [note(1, "Opening hours", "8 to 4 now")]));
			await settled(agent);
			expect(toolNames(bodies[3])).toContain("answer_note");
			expect(toolNames(bodies.at(-1))).toEqual([]);
			expect(answers(agent.messages)).toHaveLength(1);
			// The answer changed nothing, so the site was validated once.
			expect(bodies).toHaveLength(6);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("still asks for answers when no final screenshot can be taken", async () => {
		const bodies = gateway(
			edit("Open 9 to 5", "Open 8 to 4"),
			validate,
			{ name: "view_preview", args: {} },
			{ name: "view_preview", args: {} },
			"I could not look at it.",
			answer(1, "done", "The hours now say 8 to 4."),
			"The visual check was unavailable.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			Object.assign(agent, { capturePreview: async () => ({ ok: false, error: "No browser" }) });
			await sendTurn(agent, guest, notesMessage("notes", [note(1, "Opening hours", "8 to 4 now")]));
			await settled(agent);
			expect(bodies[4]?.tool_choice).not.toMatchObject({ name: "view_preview" });
			expect(answers(agent.messages)).toHaveLength(1);
			expect(bodies).toHaveLength(7);
			expect(toolNames(bodies[6])).toEqual([]);
		});
	});

	it("gives a reply what each change to that note replaced, through several replies", async () => {
		const page = '<p class="hours">Open late</p>';
		const bodies = gateway(
			{
				name: "content_update",
				args: { collection: "menu", id: "bun", _rev: "rev-1", data: { price: "3.80" } },
			},
			answer(1, "done", "The bun is now 3.80."),
			[edit("Open 9 to 5", "Open 8 to 4"), answer(2, "done", "The hours now say 8 to 4.")],
			validate,
			"The visual check is complete.",
			"Done.",
			// The first reply: a whole file this time.
			{ name: "write_file", args: { path: "src/pages/index.astro", content: page } },
			answer(1, "done", "The bun stands out more."),
			validate,
			"The visual check is complete.",
			"Done.",
			"Nothing to do.",
		);
		const stub = await builder();
		const world = site();
		const price = note(1, "Cardamom bun, price", "Make this cheaper");
		await runInDurableObject(stub, async (agent) => {
			world.open(agent);
			await sendTurn(
				agent,
				guest,
				notesMessage("first", [price, note(2, "Opening hours", "8 to 4 now")]),
			);
			await settled(agent);
			await sendTurn(
				agent,
				guest,
				notesMessage("second", [{ ...price, words: "No, not that", reply: true }]),
			);
			await settled(agent);
		});
		expect(world.bun.price).toBe("3.80");
		// What was replaced outlives the instance that replaced it.
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			world.open(agent);
			await agent.lifecycle.start();
			await sendTurn(
				agent,
				guest,
				notesMessage("third", [{ ...price, words: "Put it back", reply: true }]),
			);
			await settled(agent);
		});

		const second = lastText(bodies[6]);
		expect(second).toContain("They said: Make this cheaper");
		expect(second).toContain(
			'"replaced":[{"at":"content/menu/bun","was":{"data":{"price":"4.20"}}}]',
		);
		expect(second).toContain("You answered: The bun is now 3.80.");
		expect(second).toContain("Now they say: No, not that");
		// The other note's change is not part of this one.
		expect(second).not.toContain("Open 9 to 5");

		const third = lastText(bodies[11]);
		expect(third.indexOf("4.20")).toBeGreaterThan(-1);
		expect(third.indexOf("4.20")).toBeLessThan(third.indexOf("They said: No, not that"));
		expect(third).toContain(JSON.stringify(PAGE.replace("9 to 5", "8 to 4")));
		// Only this message's notes come with their details.
		expect(inputs(bodies[11])?.match(/The owner left/g)).toHaveLength(1);
		expect(inputs(bodies[11])).toContain("1. Cardamom bun, price: Make this cheaper");
	});

	it("shows a reply every change of a step that did several notes at once", async () => {
		const bodies = gateway(
			[
				edit("Bonnie Bakes", "Bonnie's"),
				edit("Open 9 to 5", "Open 8 to 4"),
				answer(1, "done", "The heading is shorter."),
				answer(2, "done", "The hours now say 8 to 4."),
			],
			validate,
			"The visual check is complete.",
			"Done.",
			"Nothing to do.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			const items = [note(1, "Heading", "Shorter"), note(2, "Opening hours", "8 to 4 now")];
			await sendTurn(agent, guest, notesMessage("first", items));
			await settled(agent);
			await sendTurn(
				agent,
				guest,
				notesMessage(
					"second",
					items.map((item) => ({ ...item, words: "Put it back", reply: true })),
				),
			);
			await settled(agent);
			const replies = lastText(bodies[4]).split("\n\nNote ").slice(1);
			expect(replies).toHaveLength(2);
			for (const reply of replies) {
				expect(reply.match(/for several notes at once/g)).toHaveLength(2);
				expect(reply).toContain("Open 9 to 5");
			}
		});
	});

	it("tells a note that is sent again after a stop what was already done for it", async () => {
		let began!: () => void;
		const waiting = new Promise<void>((resolve) => (began = resolve));
		const bodies = gateway(
			edit("Open 9 to 5", "Open 8 to 4"),
			(signal) =>
				new Promise((_resolve, reject) => {
					began();
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
			// Nothing is left to change, so it says so.
			answer(1, "done", "The hours now say 8 to 4."),
			"Done.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			const world = site();
			world.open(agent);
			const hours = note(1, "Opening hours", "An hour earlier");
			await sendTurn(agent, guest, notesMessage("first", [hours]));
			await waiting;
			await agent.stopGeneration();
			await settled(agent);
			await sendTurn(agent, guest, notesMessage("again", [hours]));
			await settled(agent);
			const brief = lastText(bodies[2]);
			expect(brief).toContain("Note 1, sent again because you were stopped");
			expect(brief).toContain('"newText":"Open 8 to 4"');
			expect(brief).toContain("What you did still stands");
			expect(answers(agent.messages)).toHaveLength(1);
			expect(world.files.get(HOME)).toContain("Open 8 to 4");
		});
	});

	it("carries a notes turn on after the Worker restarts in the middle of it", async () => {
		let began!: () => void;
		const waiting = new Promise<void>((resolve) => (began = resolve));
		const bodies = gateway(
			[edit("Open 9 to 5", "Open 8 to 4"), answer(1, "done", "The hours now say 8 to 4.")],
			() => {
				began();
				return new Promise(() => {});
			},
			"All done!",
			answer(2, "not_done", "Tell me the new name and I'll change it."),
			validate,
			"The visual check is complete.",
			"Done.",
		);
		const stub = await builder();
		const id = stub.name!;
		const world = site();
		await runInDurableObject(stub, async (agent) => {
			world.open(agent);
			await sendTurn(
				agent,
				guest,
				notesMessage("notes", [
					note(1, "Opening hours", "8 to 4 now"),
					note(2, "Heading", "Change the name"),
				]),
			);
			await waiting;
		});
		await abortAllDurableObjects();
		await runInDurableObject(testEnv.BuilderAgent.getByName(id), async (agent) => {
			world.open(agent);
			await agent.lifecycle.start();
			await settled(agent);
			expect(toolNames(bodies[2])).toContain("answer_note");
			// It knows from before the restart that only the second note is open.
			expect(inputs(bodies[3])).toContain("Note 2 has no answer yet");
			expect(answers(agent.messages)).toHaveLength(2);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	}, 12000);

	it("keeps the answers it gave before a stop, and takes the rest again", async () => {
		let began!: () => void;
		const waiting = new Promise<void>((resolve) => (began = resolve));
		gateway(
			answer(1, "answered", "It is the name of your bakery."),
			(signal) =>
				new Promise((_resolve, reject) => {
					began();
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
			answer(2, "answered", "Those are your hours."),
			"Done.",
		);
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			const hours = note(2, "Opening hours", "And this?");
			await sendTurn(
				agent,
				guest,
				notesMessage("notes", [note(1, "Heading", "What is this?"), hours]),
			);
			await waiting;
			// A message sent meanwhile waits its turn, and a stop takes it back.
			expect((await sendTurn(agent, guest, notesMessage("next", [hours]))).error).toBeUndefined();
			expect((await agent.getClientRecoveryState()).pendingMessageIds).toContain("next");
			await agent.stopGeneration();
			await settled(agent);
			expect(answers(agent.messages)).toMatchObject([{ note: 1 }]);
			expect(agent.messages.map(({ id }) => id)).not.toContain("next");

			await sendTurn(agent, guest, notesMessage("again", [hours]));
			await settled(agent);
			expect(answers(agent.messages)).toMatchObject([{ note: 1 }, { note: 2 }]);
		});
	});

	it("looks at the page the first note was left on, at the width it was seen", async () => {
		gateway(
			[edit("Open 9 to 5", "Open 8 to 4"), answer(1, "done", "The hours now say 8 to 4.")],
			validate,
			"The visual check is complete.",
			"Done.",
		);
		const world = site();
		await runInDurableObject(await builder(), async (agent) => {
			world.open(agent);
			await sendTurn(
				agent,
				guest,
				notesMessage("notes", [
					note(1, "Opening hours", "8 to 4 now", { path: "/visit?day=mon", width: 390 }),
				]),
			);
			await settled(agent);
			expect(world.shots).toHaveLength(1);
			expect(world.shots[0]).toContain("http://127.0.0.1:4321/visit?day=mon");
			expect(world.shots[0]).toContain("set viewport 390 ");
		});
	});

	it("gives a plain message neither the tool nor the rules", async () => {
		const bodies = gateway("It opens at nine.");
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			await sendTurn(agent, guest, plain("plain", "When does it open?"));
			await settled(agent);
			expect(toolNames(bodies[0])).not.toContain("answer_note");
			expect(toolNames(bodies[0])).toContain("exec");
			expect(inputs(bodies[0])).not.toContain("The owner left");
		});
	});
});

/** The last user message's text, as the model got it. */
function lastText(body: { input: unknown[] } | undefined): string {
	const users = (body?.input ?? []).filter(
		(item): item is { content: { text?: string }[] } => (item as { role?: string }).role === "user",
	);
	return users
		.at(-1)!
		.content.map((part) => part.text ?? "")
		.join("\n");
}
