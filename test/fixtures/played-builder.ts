import type { UIMessage } from "ai";
import type { BuilderChatAck, BuilderChatUpdate } from "../../src/shared/builder-chat.js";
import type { ClientRecoveryState } from "../../src/shared/client-recovery.js";

/** The agent's side of a project's connection, played by hand: it queues, saves, answers and stops. */
export class PlayedBuilder extends EventTarget {
	readyState = 1;
	saved: UIMessage[] = [];
	queue: UIMessage[] = [];
	reply?: UIMessage;
	/** Every message that arrived, with the ones refused or lost. */
	arrived: UIMessage[] = [];
	refuse?: string;
	onMessage?: (event: MessageEvent) => void;
	private replies = 0;

	async call(method: string): Promise<unknown> {
		if (method === "getClientRecoveryState") return this.state();
		if (method === "stopGeneration") return this.stop();
		if (method === "resumePreview") return { ready: true };
		if (method === "getPreviewRouteSnapshot") return "current";
		return [];
	}

	private state(): ClientRecoveryState {
		return {
			messages: this.reply ? [...this.saved, this.reply] : this.saved,
			turnActive: Boolean(this.reply),
		};
	}

	send(wire: string): boolean {
		const { message } = JSON.parse(wire) as { message: UIMessage };
		this.arrived.push(message);
		if (this.refuse) {
			this.tell({ type: "builder_chat_ack", id: message.id, error: this.refuse });
			return true;
		}
		const known = [...this.saved, ...this.queue].some(({ id }) => id === message.id);
		if (!known) this.queue.push(message);
		this.tell({ type: "builder_chat_ack", id: message.id });
		if (!this.reply) this.start();
		return true;
	}

	private start() {
		const next = this.queue.shift();
		if (!next) return;
		this.saved.push(next);
		this.reply = { id: `reply-${++this.replies}`, role: "assistant", parts: [] };
		this.tell({ type: "builder_chat_update", messages: [next], turnActive: true });
	}

	/** End the running turn, and start the next that waits. */
	finish(text = "Done.") {
		if (!this.reply) return;
		this.saved.push({ ...this.reply, parts: [...this.reply.parts, { type: "text", text }] });
		this.reply = undefined;
		if (this.queue.length) this.start();
		this.tell({
			type: "builder_chat_update",
			messages: this.saved.slice(-2),
			turnActive: Boolean(this.reply),
			pendingMessageIds: this.queue.map(({ id }) => id),
		});
	}

	stop(): boolean {
		this.queue = [];
		this.finish("Stopped.");
		return true;
	}

	private tell(event: BuilderChatAck | BuilderChatUpdate) {
		const message = new MessageEvent("message", { data: JSON.stringify(event) });
		this.onMessage?.(message);
		this.dispatchEvent(new MessageEvent("message", { data: message.data }));
	}
}
