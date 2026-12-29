import { vi } from "vitest";
import type { BuilderAgent } from "../src/worker/agent.js";
import { encodeBuilderChatRequest, type BuilderUserMessage } from "../src/shared/builder-chat.js";

/** Exercise the same admission, ownership check and acknowledgement as the browser. */
export async function sendTurn(
	instance: BuilderAgent,
	ownerKey: string,
	message: BuilderUserMessage,
) {
	const sent: string[] = [];
	const connection = {
		id: "builder-owner",
		state: { emdashAuth: { kind: "guest", ownerKey } },
		send(frame: string) {
			sent.push(frame);
		},
		close() {
			throw new Error("Unexpected disconnect");
		},
	} as unknown as Parameters<BuilderAgent["onMessage"]>[0];
	await instance.onMessage(connection, encodeBuilderChatRequest(message, "localhost:5173"));
	const ack = sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === "builder_chat_ack");
	if (!ack) throw new Error("The server did not acknowledge the message");
	return ack;
}

export function settled(instance: BuilderAgent) {
	return (instance as unknown as { running?: Promise<void> }).running;
}

type Call = { name: string; args: object };
type Reply = string | Call | Call[] | ((signal: AbortSignal) => Promise<Response>);

/** Plays the model: one reply for each request, and the requests it was sent. */
export function gateway(...replies: Reply[]) {
	const bodies: {
		model: string;
		tools: { name: string }[];
		input: unknown[];
		store: boolean;
		tool_choice: unknown;
	}[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (!request.url.endsWith("/accounts/fixture/ai/v1/responses"))
			throw new Error("Unexpected provider");
		const body = await request.json<(typeof bodies)[number]>();
		bodies.push(body);
		const i = bodies.length;
		const reply = replies.shift();
		if (typeof reply === "function") return reply(request.signal);
		if (!reply) return new Response("No scripted reply", { status: 400 });
		const items =
			typeof reply === "string"
				? [
						{
							type: "message",
							role: "assistant",
							id: "msg_" + i,
							status: "completed",
							content: [{ type: "output_text", text: reply }],
						},
					]
				: [reply].flat().map((call, n) => ({
						type: "function_call",
						id: `fc_${i}_${n}`,
						call_id: `call_${i}_${n}`,
						arguments: JSON.stringify(call.args),
						name: call.name,
						status: "completed",
					}));
		const response = {
			id: "resp_" + i,
			model: body.model,
			output: items,
			status: "completed",
			usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 },
		};
		const events = [
			{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
			...items.map((item, output_index) => ({
				type: "response.output_item.done",
				output_index,
				item,
			})),
			{ type: "response.completed", response },
		];
		return new Response(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""), {
			headers: { "Content-Type": "text/event-stream" },
		});
	});
	return bodies;
}

/** A site that is set up, with a sandbox and a CMS that answer everything. */
export function readyWorkspace(agent: BuilderAgent) {
	Object.assign(agent, {
		provisionSite: async () => {
			agent.setState({ ...agent.state, siteReady: true });
			return { ready: true };
		},
		backupSite: async () => undefined,
		loadInitialScaffoldContext: async () => undefined,
		loadTemplateGuidance: async () => undefined,
		refreshSuggestions: async () => {},
		capturePreview: async () => ({
			ok: true,
			mediaType: "image/png",
			base64:
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=",
		}),
		getMcpServers: () => ({
			servers: {},
			tools: ["schema_list_collections", "schema_get_collection"].map((name) => ({
				name,
				serverId: "cms",
				inputSchema: { type: "object", properties: {} },
			})),
		}),
		sandboxOps: () => ({
			exec: async () => ({ success: true, exitCode: 0, stdout: "validated", stderr: "" }),
			fetchPort: async () =>
				new Response("<!doctype html><html><body><h1>Bonnie Bakes</h1></body></html>", {
					headers: { "Content-Type": "text/html" },
				}),
		}),
	});
	Object.assign(agent.mcp, {
		callTool: async () => ({ content: [{ type: "text", text: '{"items":[]}' }] }),
	});
}
