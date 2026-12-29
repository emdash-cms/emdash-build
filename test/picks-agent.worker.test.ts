import {
	abortAllDurableObjects,
	env,
	evictDurableObject,
	reset,
	runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PagePicks } from "../src/shared/page-picks.js";
import type { BuilderAgent } from "../src/worker/agent.js";
import { gateway, readyWorkspace, sendTurn, settled } from "./builder-turn.js";

const testEnv = env as typeof env & { BuilderAgent: DurableObjectNamespace<BuilderAgent> };
const guest = "picks-owner";
const HOME = "/home/user/site/src/pages/index.astro";
const PAGE = '<h1>Bonnie Bakes</h1>\n<p class="hours">Open 9 to 5</p>\n';

const hours: PagePicks = {
	width: 390,
	things: [
		{
			name: "Opening hours",
			kind: "text",
			html: "<p>",
			text: "Open 9 to 5",
			at: [1, 40],
			path: "/visit?day=mon",
		},
	],
};
const message = (id: string, text: string, picks?: PagePicks) => ({
	id,
	role: "user" as const,
	parts: [{ type: "text" as const, text }],
	...(picks ? { metadata: { picks } } : {}),
});

const edit = (oldText: string, newText: string) => ({
	name: "edit_file",
	args: { path: "src/pages/index.astro", oldText, newText },
});
const setPrice = (price: string) => ({
	name: "content_update",
	args: { collection: "menu", id: "bun", _rev: "rev-1", data: { price } },
});
const validate = { name: "validate_site", args: {} };
const looked = "The visual check is complete.";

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
				const item = {
					id: "bun",
					status: "published",
					data: { ...bun },
					// Its new version waits to be published.
					...(broken.has("content_publish") && name === "content_update"
						? { liveRevisionId: "live", draftRevisionId: "draft" }
						: {}),
				};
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

/** Never answers, until it is aborted. */
function stuck() {
	let began!: () => void;
	const waiting = new Promise<void>((resolve) => (began = resolve));
	const reply = (signal: AbortSignal) =>
		new Promise<Response>((_resolve, reject) => {
			began();
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	return { waiting, reply };
}

describe("a message about something on the page", () => {
	beforeEach(async () => {
		await reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("tells the model what was picked, looks at that page, and answers in the chat", async () => {
		const bodies = gateway(edit("9 to 5", "8 to 4"), validate, looked, "You now open 8 to 4.");
		const sent = message("one", "8 to 4 now", hours);
		const world = site();
		await runInDurableObject(await builder(), async (agent) => {
			world.open(agent);
			expect((await sendTurn(agent, guest, sent)).error).toBeUndefined();
			await settled(agent);

			expect(lastText(bodies[0])).toContain("8 to 4 now");
			expect(lastText(bodies[0])).toContain("- Opening hours");
			expect(toolNames(bodies[0])).toContain("exec");
			expect(inputs(bodies.at(-1))).toContain("one or two sentences on what changed");
			expect(world.files.get(HOME)).toContain("Open 8 to 4");
			expect(world.shots).toHaveLength(1);
			expect(world.shots[0]).toContain("http://127.0.0.1:4321/visit?day=mon");
			expect(world.shots[0]).toContain("set viewport 390 ");
			expect(agent.messages[0]).toMatchObject(sent);
			expect(agent.messages[1]?.parts.at(-1)).toMatchObject({ text: "You now open 8 to 4." });
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("refuses what it cannot read, and saves none of the message", async () => {
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			const sent = message("one", "Bigger", { ...hours, things: [] });
			expect((await sendTurn(agent, guest, sent)).error).toMatch(/could not be read/);
			expect(agent.messages).toEqual([]);
		});
	});

	it("checks nothing when it was only a question", async () => {
		const bodies = gateway("It is when your bakery is open.");
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			await sendTurn(agent, guest, message("one", "What is this?", hours));
			await settled(agent);
			expect(bodies).toHaveLength(1);
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	});

	it("still tells the model what was picked after the Worker restarts", async () => {
		const { waiting, reply } = stuck();
		const bodies = gateway(reply, "It is when your bakery is open.");
		const stub = await builder();
		const world = site();
		await runInDurableObject(stub, async (agent) => {
			world.open(agent);
			await sendTurn(agent, guest, message("one", "What is this?", hours));
			await waiting;
		});
		await abortAllDurableObjects();
		await runInDurableObject(testEnv.BuilderAgent.getByName(stub.name!), async (agent) => {
			world.open(agent);
			await agent.lifecycle.start();
			await settled(agent);
			expect(lastText(bodies[1])).toContain("- Opening hours");
			expect((await agent.getClientRecoveryState()).error).toBeUndefined();
		});
	}, 12000);
});

describe("putting something back from the chat", () => {
	beforeEach(async () => {
		await reset();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("gives a plain message what the last two that changed something replaced", async () => {
		const page = '<p class="hours">Open late</p>';
		const bodies = gateway(
			setPrice("3.80"),
			validate,
			looked,
			"The bun is 3.80.",
			// Neither a question nor a look around pushes a change out.
			{ name: "exec", args: { command: "ls" } },
			validate,
			looked,
			"It is a bun.",
			edit("Bonnie Bakes", "Bonnie's"),
			{ name: "exec", args: { command: "sed -i s/9/8/ src/pages/index.astro" } },
			validate,
			looked,
			"The heading is shorter.",
			{ name: "write_file", args: { path: "src/pages/index.astro", content: page } },
			validate,
			looked,
			"It says you open late.",
			"Nothing to do.",
		);
		const stub = await builder();
		const world = site();
		await runInDurableObject(stub, async (agent) => {
			world.open(agent);
			for (const [id, words] of [
				["a", "Make the bun cheaper"],
				["b", "What is this?"],
				["c", "Shorter name"],
			] as const) {
				await sendTurn(agent, guest, message(id, words, hours));
				await settled(agent);
			}
		});
		// It outlives the instance that made the changes.
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (agent) => {
			world.open(agent);
			await agent.lifecycle.start();
			await sendTurn(agent, guest, message("d", "Say we open late"));
			await settled(agent);
			await sendTurn(agent, guest, message("e", "Put it back"));
			await settled(agent);
		});

		expect(lastText(bodies[0])).not.toContain("What you changed");
		const fourth = lastText(bodies[13]);
		expect(fourth).toContain("They said: Make the bun cheaper");
		expect(fourth).toContain(
			'"replaced":[{"at":"content/menu/bun","was":{"data":{"price":"4.20"}}}]',
		);
		expect(fourth).toContain('"oldText":"Bonnie Bakes"');
		expect(fourth).toMatch(/sed -i.*is not known/);
		expect(fourth.indexOf("cheaper")).toBeLessThan(fourth.indexOf("Shorter name"));

		const fifth = lastText(bodies[17]);
		expect(fifth).toContain(JSON.stringify(PAGE.replace("Bonnie Bakes", "Bonnie's")));
		expect(fifth).not.toContain("4.20");
		// Only the newest message comes with its briefs.
		expect(inputs(bodies[17])?.match(/What you changed for/g)).toHaveLength(1);
		expect(inputs(bodies[17])).not.toContain("The owner picked this");
		expect(inputs(bodies[17])).toContain("Make the bun cheaper");
	});

	it("says a message was stopped half way", async () => {
		const { waiting, reply } = stuck();
		const bodies = gateway(edit("9 to 5", "8 to 4"), reply, "It already says 8 to 4.");
		await runInDurableObject(await builder(), async (agent) => {
			site().open(agent);
			await sendTurn(agent, guest, message("a", "An hour earlier", hours));
			await waiting;
			await agent.stopGeneration();
			await settled(agent);
			await sendTurn(agent, guest, message("b", "An hour earlier", hours));
			await settled(agent);
			expect(lastText(bodies[2])).toContain('"newText":"8 to 4"');
			expect(lastText(bodies[2])).toContain("You were stopped there");
		});
	});

	it("marks a change that failed, and leaves out what would crowd out the message", async () => {
		const bodies = gateway(
			{
				name: "run_cms_script",
				args: {
					code: "async () => { await cms.content_update({ collection: 'menu', id: 'bun', _rev: 'rev-1', data: { price: '1' } }); }",
				},
			},
			{ name: "write_file", args: { path: "src/pages/index.astro", content: PAGE } },
			validate,
			looked,
			"The page is short again.",
			"Nothing to do.",
		);
		const world = site();
		world.files.set(HOME, "x".repeat(40_000));
		world.broken.add("content_update");
		await runInDurableObject(await builder(), async (agent) => {
			world.open(agent);
			await sendTurn(agent, guest, message("a", "Start again"));
			await settled(agent);
			await sendTurn(agent, guest, message("b", "Thanks"));
			await settled(agent);
			const brief = lastText(bodies.at(-1));
			expect(brief).toContain("You did: write_file (too long to show)");
			expect(brief.length).toBeLessThan(35_000);
			expect(brief).toMatch(/run_cms_script","failed":true/);
		});
	});

	it("says an update was saved when only publishing it failed", async () => {
		const bodies = gateway(setPrice("3.80"), validate, looked, "It is saved.", "Nothing to do.");
		const world = site();
		world.broken.add("content_publish");
		await runInDurableObject(await builder(), async (agent) => {
			world.open(agent);
			await sendTurn(agent, guest, message("a", "Make the bun cheaper"));
			await settled(agent);
			await sendTurn(agent, guest, message("b", "Thanks"));
			await settled(agent);
			const brief = lastText(bodies.at(-1));
			expect(brief).toContain('"was":{"data":{"price":"4.20"}}');
			expect(brief).toContain("not confirmed live");
			expect(brief).not.toContain('"failed":true');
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
