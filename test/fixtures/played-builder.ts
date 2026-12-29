import type { UIMessage } from "ai";
import type { BuilderChatAck, BuilderChatUpdate } from "../../src/shared/builder-chat.js";
import type { ClientRecoveryState } from "../../src/shared/client-recovery.js";
import type { NoteAnswer } from "../../src/shared/page-notes.js";

/** The agent's side of a project's connection, played by hand: it queues, saves, answers and stops. */
export class PlayedBuilder extends EventTarget {
	readyState = 1;
	saved: UIMessage[] = [];
	queue: UIMessage[] = [];
	reply?: UIMessage;
	/** Every message that arrived, with the ones refused or lost. */
	arrived: UIMessage[] = [];
	refuse?: string;
	/** Take the message and drop the connection before saying so. */
	drop = false;
	onMessage?: (event: MessageEvent) => void;
	onSend?: () => void;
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
			pendingMessageIds: this.queue.map(({ id }) => id),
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
		if (this.drop) {
			this.drop = false;
			setTimeout(() => this.dispatchEvent(new CloseEvent("close", { code: 1006 })));
			return true;
		}
		this.tell({ type: "builder_chat_ack", id: message.id });
		if (!this.reply) this.start();
		this.onSend?.();
		return true;
	}

	/** What had arrived was taken up in the meantime. */
	reconnect() {
		if (!this.reply) this.start();
		this.dispatchEvent(new Event("open"));
	}

	private start() {
		const next = this.queue.shift();
		if (!next) return;
		this.saved.push(next);
		this.reply = { id: `reply-${++this.replies}`, role: "assistant", parts: [] };
		this.tell({ type: "builder_chat_update", messages: [next], turnActive: true });
	}

	/** Do something in the running turn. */
	work(toolName: string, input: unknown, output: unknown = { success: true }) {
		if (!this.reply) return;
		const part = {
			type: "dynamic-tool" as const,
			toolName,
			toolCallId: crypto.randomUUID(),
			state: "output-available" as const,
			input,
			output,
		};
		this.reply = { ...this.reply, parts: [...this.reply.parts, part] };
		this.tell({ type: "builder_chat_update", messages: [this.reply] });
	}

	answer(note: number, say: string, result: NoteAnswer["result"] = "done") {
		this.work("answer_note", { note, result, say } satisfies NoteAnswer);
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

	/** The preview has a new version of the page. */
	reloadPreview() {
		this.tell({ type: "reload" });
	}

	private tell(event: BuilderChatAck | BuilderChatUpdate | { type: "reload" }) {
		const message = new MessageEvent("message", { data: JSON.stringify(event) });
		this.onMessage?.(message);
		this.dispatchEvent(new MessageEvent("message", { data: message.data }));
	}
}
