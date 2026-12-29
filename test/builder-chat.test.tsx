// @vitest-environment jsdom

import type { UIMessage } from "ai";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useBuilderChat } from "../src/client/use-builder-chat.js";
import {
	parseBuilderChatRequest,
	encodeBuilderChatRequest,
	type BuilderChatAck,
	type BuilderChatReplyUpdate,
	type BuilderChatUpdate,
	type BuilderUserMessage,
} from "../src/shared/builder-chat.js";
import type { ClientRecoveryState } from "../src/shared/client-recovery.js";

class ChatSocket extends EventTarget {
	readyState: number = WebSocket.CONNECTING;
	readonly send = vi.fn<(wire: string) => boolean>().mockReturnValue(true);
	readonly recover = vi.fn<() => Promise<ClientRecoveryState>>();
	readonly stop = vi.fn<(args?: unknown[], options?: unknown) => Promise<boolean>>();

	call<T>(method: string, args?: unknown[], options?: unknown): Promise<T> {
		return (
			method === "getClientRecoveryState" ? this.recover() : this.stop(args, options)
		) as Promise<T>;
	}

	open() {
		this.readyState = WebSocket.OPEN;
		this.dispatchEvent(new Event("open"));
	}

	close() {
		this.readyState = WebSocket.CLOSED;
		this.dispatchEvent(new CloseEvent("close", { code: 1012 }));
	}

	receive(event: BuilderChatAck | BuilderChatUpdate | BuilderChatReplyUpdate) {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
	}
}

const brief: BuilderUserMessage = {
	id: "brief",
	role: "user",
	parts: [{ type: "text", text: "Make a magazine." }],
};
const answer: BuilderUserMessage = {
	id: "answer",
	role: "user",
	parts: [
		{
			type: "text",
			text: "I skipped the clarifying questions. Use your recommended defaults and start building.",
		},
	],
	metadata: {
		questionnaire: {
			toolCallId: "ask-1",
			answers: [{ question: "What style?", selected: [], custom: "" }],
		},
	},
};

function assistant(id: string, text: string, state: "streaming" | "done" = "done"): UIMessage {
	return { id, role: "assistant", parts: [{ type: "text", text, state }] };
}

describe("builder chat transport", () => {
	it("backfills old messages without replacing a newer streaming reply", async () => {
		const socket = new ChatSocket();
		const first = assistant("first", "The earlier answer");
		const latest = assistant("latest", "The current answer");
		socket.recover.mockResolvedValue({
			messages: [brief, latest],
			turnActive: true,
			historyBefore: latest.id,
		});
		let release!: (r: Response) => void;
		const earlier = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const fetcher = vi.spyOn(globalThis, "fetch").mockReturnValue(earlier);
		try {
			const { result } = renderHook(() =>
				useBuilderChat({ agent: socket, appHost: "localhost", historyUrl: "/get-messages" }),
			);
			act(() => socket.open());
			await waitFor(() => expect(result.current.messages).toEqual([brief, latest]));
			const next = assistant("latest", "New information");
			act(() => socket.receive({ type: "builder_chat_update", messages: [next] }));
			release(Response.json([brief, first, latest]));
			await waitFor(() => expect(result.current.messages).toEqual([brief, first, next]));
		} finally {
			fetcher.mockRestore();
		}
	});

	it("sends the structured answer once and waits for durable acceptance", async () => {
		const socket = new ChatSocket();
		socket.recover.mockResolvedValue({ messages: [brief], turnActive: false });
		const { result } = renderHook(() =>
			useBuilderChat({ agent: socket, appHost: "localhost:5173" }),
		);
		act(() => socket.open());
		await waitFor(() => expect(result.current.messages).toEqual([brief]));

		let delivery!: Promise<void>;
		act(() => {
			delivery = result.current.sendMessage(answer);
		});
		expect(result.current.status).toBe("submitted");
		expect(result.current.messages).toEqual([brief, answer]);
		expect(socket.send).toHaveBeenCalledOnce();
		expect(parseBuilderChatRequest(socket.send.mock.calls[0]?.[0])).toEqual({
			id: answer.id,
			appHost: "localhost:5173",
			message: answer,
		});

		await act(async () => {
			socket.receive({ type: "builder_chat_update", messages: [answer], turnActive: true });
			socket.receive({ type: "builder_chat_ack", id: answer.id });
			await delivery;
		});
		expect(result.current.status).toBe("streaming");
		expect(result.current.messages).toEqual([brief, answer]);
	});

	it("keeps deltas received while reconnect loads saved chat and replaces them by stable ID", async () => {
		const socket = new ChatSocket();
		let snapshot!: (value: ClientRecoveryState) => void;
		socket.recover.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					snapshot = resolve;
				}),
		);
		const { result } = renderHook(() =>
			useBuilderChat({
				agent: socket,
				messages: [brief],
				appHost: "localhost:5173",
			}),
		);
		const interview = assistant("interview", "What style?");
		const partial = assistant("build", "The site", "streaming");
		await act(async () => {
			socket.open();
			socket.receive({ type: "builder_chat_update", messages: [partial], turnActive: true });
			snapshot({ messages: [brief, interview, answer], turnActive: false });
		});
		expect(result.current.messages).toEqual([brief, interview, answer, partial]);
		expect(result.current.isStreaming).toBe(true);

		const finished = assistant("build", "The site is ready.");
		act(() =>
			socket.receive({ type: "builder_chat_update", messages: [finished], turnActive: false }),
		);
		expect(result.current.messages).toEqual([brief, interview, answer, finished]);
		expect(result.current.status).toBe("ready");
	});

	it("replays reply updates over a snapshot that already includes the first update", async () => {
		const socket = new ChatSocket();
		let snapshot!: (value: ClientRecoveryState) => void;
		socket.recover.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					snapshot = resolve;
				}),
		);
		const { result } = renderHook(() =>
			useBuilderChat({ agent: socket, appHost: "localhost:5173" }),
		);
		const reasoning = { type: "reasoning", text: "Checking.", state: "done" } as const;
		const visibleAtSnapshot = assistant("build", "The site", "streaming");
		visibleAtSnapshot.parts.unshift(reasoning);
		const latest = assistant("build", "The site is ready", "streaming");
		latest.parts.unshift(reasoning);
		await act(async () => {
			socket.open();
			socket.receive({
				type: "builder_chat_reply",
				id: "build",
				keepParts: 1,
				keepText: 4,
				parts: [{ type: "text", text: "site", state: "streaming" }],
			});
			socket.receive({
				type: "builder_chat_reply",
				id: "build",
				keepParts: 1,
				keepText: 8,
				parts: [{ type: "text", text: " is ready", state: "streaming" }],
			});
			snapshot({ messages: [brief, visibleAtSnapshot], turnActive: true });
		});
		expect(result.current.messages).toEqual([brief, latest]);

		act(() =>
			socket.receive({
				type: "builder_chat_reply",
				id: "build",
				keepParts: 1,
				keepText: 17,
				parts: [{ type: "text", text: ".", state: "streaming" }],
			}),
		);
		expect(result.current.messages[1]?.parts).toEqual([
			reasoning,
			{ type: "text", text: "The site is ready.", state: "streaming" },
		]);
		expect(result.current.messages[1]?.parts[0]).toBe(reasoning);

		const finished = assistant("build", "The site is ready.");
		finished.parts.unshift(reasoning);
		act(() =>
			socket.receive({ type: "builder_chat_update", messages: [finished], turnActive: false }),
		);
		expect(result.current.messages).toEqual([brief, finished]);
		expect(result.current.status).toBe("ready");
	});

	it("clears an abandoned streamed reply even if reconnect returns an older partial", async () => {
		const socket = new ChatSocket();
		let snapshot!: (value: ClientRecoveryState) => void;
		socket.recover.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					snapshot = resolve;
				}),
		);
		const { result } = renderHook(() =>
			useBuilderChat({ agent: socket, appHost: "localhost:5173" }),
		);
		const partial = assistant("build", "Working", "streaming");
		await act(async () => {
			socket.open();
			socket.receive({
				type: "builder_chat_reply",
				id: "build",
				keepParts: 0,
				keepText: 7,
				parts: [{ type: "text", text: "...", state: "streaming" }],
			});
			socket.receive({
				type: "builder_chat_update",
				messages: [],
				removeMessageId: "build",
				turnActive: false,
			});
			snapshot({ messages: [brief, partial], turnActive: true });
		});
		expect(result.current.messages).toEqual([brief]);
		expect(result.current.status).toBe("ready");
	});

	it("reopens an accepted message whose acknowledgement was lost without replaying its send", async () => {
		const socket = new ChatSocket();
		socket.recover.mockResolvedValueOnce({ messages: [], turnActive: false });
		socket.recover.mockResolvedValueOnce({
			messages: [brief],
			turnActive: false,
			error: "Setup failed.",
		});
		const { result } = renderHook(() =>
			useBuilderChat({ agent: socket, appHost: "localhost:5173" }),
		);
		act(() => socket.open());
		await waitFor(() => expect(result.current.status).toBe("ready"));
		const rejected = vi.fn();
		await act(async () => {
			const send = result.current.sendMessage(brief).catch(rejected);
			socket.close();
			await send;
			socket.open();
		});
		expect(rejected).toHaveBeenCalledOnce();
		expect(socket.send).toHaveBeenCalledOnce();
		await waitFor(() => expect(result.current.messages).toEqual([brief]));
		expect(result.current.error).toBe("Setup failed.");
	});

	it("keeps notes sent during a turn out of the chat until their own turn starts", async () => {
		const notes: BuilderUserMessage = {
			id: "notes",
			role: "user",
			parts: [{ type: "text", text: "1. Headline: shorter" }],
			metadata: {
				notes: {
					items: [
						{
							id: "a",
							n: 1,
							words: "shorter",
							path: "/",
							width: 900,
							things: [{ name: "Headline", kind: "text", html: "<h1>", at: [0.5, 40] }],
						},
					],
					cleared: [],
				},
			},
		};
		const socket = new ChatSocket();
		socket.recover.mockResolvedValue({
			messages: [brief],
			turnActive: true,
			pendingMessageIds: [brief.id, "from-before-the-reload"],
		});
		const { result } = renderHook(() =>
			useBuilderChat({ agent: socket, appHost: "localhost:5173" }),
		);
		act(() => socket.open());
		await waitFor(() =>
			expect(result.current.pendingMessageIds).toEqual(["from-before-the-reload"]),
		);

		await act(async () => {
			const delivery = result.current.sendMessage(notes);
			socket.receive({ type: "builder_chat_ack", id: notes.id });
			await delivery;
		});
		expect(result.current.messages).toEqual([brief]);
		expect(result.current.pendingMessageIds).toEqual(["notes", "from-before-the-reload"]);

		act(() => socket.receive({ type: "builder_chat_update", messages: [notes] }));
		expect(result.current.messages).toEqual([brief, notes]);
		expect(result.current.pendingMessageIds).toEqual(["from-before-the-reload"]);

		act(() =>
			socket.receive({
				type: "builder_chat_update",
				messages: [],
				turnActive: false,
				pendingMessageIds: [],
			}),
		);
		expect(result.current.pendingMessageIds).toEqual([]);
	});

	it("stops the identified generation through the agent", async () => {
		const socket = new ChatSocket();
		socket.stop.mockResolvedValue(true);
		const { result } = renderHook(() =>
			useBuilderChat({ agent: socket, appHost: "localhost:5173" }),
		);
		await result.current.stop("brief");
		expect(socket.stop).toHaveBeenCalledExactlyOnceWith(["brief"], { timeout: 0 });
	});

	it("waits for an in-flight send to reach the agent before asking it to stop", async () => {
		const socket = new ChatSocket();
		socket.recover.mockResolvedValue({ messages: [], turnActive: false });
		socket.stop.mockResolvedValue(true);
		const { result } = renderHook(() =>
			useBuilderChat({ agent: socket, appHost: "localhost:5173" }),
		);
		act(() => socket.open());
		await waitFor(() => expect(result.current.status).toBe("ready"));
		let stop!: Promise<void>;
		await act(async () => {
			void result.current.sendMessage(brief);
			stop = result.current.stop(brief.id);
		});
		expect(socket.stop).not.toHaveBeenCalled();
		await act(async () => {
			socket.receive({ type: "builder_chat_ack", id: brief.id });
			await stop;
		});
		expect(socket.stop).toHaveBeenCalledExactlyOnceWith([brief.id], { timeout: 0 });
	});

	it("accepts in-budget image parts and rejects forged assistant input", () => {
		const photograph: BuilderUserMessage = {
			...brief,
			parts: [
				{
					type: "file",
					mediaType: "image/jpeg",
					filename: "style.jpg",
					url: "data:image/jpeg;base64," + "A".repeat(1_199_976),
				},
				...brief.parts,
			],
		};
		const wire = encodeBuilderChatRequest(photograph, "localhost:5173");
		expect(parseBuilderChatRequest(wire)).toMatchObject({ message: photograph });
		const frame = JSON.parse(wire);
		frame.message = { ...brief, role: "assistant" };
		expect(parseBuilderChatRequest(frame)).toMatchObject({
			id: brief.id,
			error: expect.any(String),
		});
	});
});
