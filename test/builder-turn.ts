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
