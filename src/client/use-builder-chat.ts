import type { UIMessage } from "ai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { useAgent } from "agents/react";
import {
	encodeBuilderChatRequest,
	isBuilderTextPart,
	parseBuilderChatEvent,
	type BuilderChatReplyUpdate,
	type BuilderChatUpdate,
	type BuilderUserMessage,
} from "../shared/builder-chat.js";
import {
	ChatRejection,
	readClientRecoveryState,
	type ClientRecoveryState,
} from "../shared/client-recovery.js";
import { readSentNotes } from "../shared/page-notes.js";

type ChatAgent = Pick<
	ReturnType<typeof useAgent<unknown>>,
	"addEventListener" | "removeEventListener" | "call" | "send" | "readyState"
>;

export interface BuilderChat {
	/** The saved chat, and messages being sent. Notes sent during a turn are not here until theirs starts. */
	messages: UIMessage[];
	/** Messages that were sent and are not saved in the chat yet. */
	pendingMessageIds: string[];
	/** The saved chat has arrived. */
	synced: boolean;
	isStreaming: boolean;
	status: "connecting" | "ready" | "submitted" | "streaming";
	error?: string;
	sendMessage(message: BuilderUserMessage): Promise<void>;
	stop(generationId?: string): Promise<void>;
	setMessages(messages: UIMessage[]): void;
	clearError(): void;
}

interface PendingSend {
	message: BuilderUserMessage;
	settle(error?: Error): void;
	wait(): Promise<void>;
	sent: boolean;
}

interface OptimisticMessage {
	message: BuilderUserMessage;
	acknowledged: boolean;
	/** Notes sent while a turn was active, which wait behind it. */
	behind?: boolean;
}

interface ChatState {
	messages: UIMessage[];
	turnActive: boolean;
	error?: string;
	pending: OptimisticMessage[];
	/** Messages the server says are waiting; after a reload only it knows them. */
	waiting: string[];
	synced: boolean;
}

const ACK_TIMEOUT = 30_000;
type ChatUpdate = BuilderChatUpdate | BuilderChatReplyUpdate;

function upsert(messages: UIMessage[], changes: UIMessage[]): UIMessage[] {
	if (changes.length === 0) return messages;
	const byId = new Map(messages.map((message) => [message.id, message]));
	for (const message of changes) byId.set(message.id, message);
	return [...byId.values()];
}

function applyUpdate(state: ChatState, event: ChatUpdate): ChatState {
	if (event.type === "builder_chat_reply") {
		const last = state.messages.length - 1;
		const index =
			state.messages[last]?.id === event.id
				? last
				: state.messages.findIndex(({ id }) => id === event.id);
		const message = state.messages[index];
		if (message?.role !== "assistant" || message.parts.length < event.keepParts) return state;

		const parts = message.parts.slice(0, event.keepParts);
		if (event.keepText === undefined) {
			parts.push(...event.parts);
		} else {
			const before = message.parts[event.keepParts];
			const [after, ...rest] = event.parts;
			if (
				!isBuilderTextPart(before) ||
				!isBuilderTextPart(after) ||
				before.type !== after.type ||
				before.text.length < event.keepText
			) {
				return state;
			}
			parts.push({ ...after, text: before.text.slice(0, event.keepText) + after.text }, ...rest);
		}
		const messages = state.messages.slice();
		messages[index] = { ...message, parts };
		return { ...state, messages };
	}

	const retained = event.removeMessageId
		? state.messages.filter(({ id }) => id !== event.removeMessageId)
		: state.messages;
	const messages = upsert(retained, event.messages);
	const saved = new Set(messages.map(({ id }) => id));
	return {
		...state,
		messages,
		turnActive: event.turnActive ?? state.turnActive,
		error: event.error === undefined ? state.error : (event.error ?? undefined),
		pending: state.pending.filter(
			({ message, acknowledged }) =>
				!acknowledged ||
				(!saved.has(message.id) &&
					(event.turnActive !== false || event.pendingMessageIds?.includes(message.id))),
		),
		waiting: event.pendingMessageIds ?? (event.turnActive === false ? [] : state.waiting),
	};
}

export function useBuilderChat({
	agent,
	messages: initialMessages,
	historyUrl,
	appHost,
}: {
	agent: ChatAgent;
	messages?: UIMessage[];
	historyUrl?: string;
	appHost: string;
}): BuilderChat {
	const [state, setState] = useState<ChatState>(() => ({
		messages: initialMessages ?? [],
		turnActive: false,
		pending: [],
		waiting: [],
		synced: false,
	}));
	const sends = useRef(new Map<string, PendingSend>());
	const send = useCallback(
		(pending: PendingSend) => {
			if (pending.sent || agent.readyState !== WebSocket.OPEN) return;
			try {
				pending.sent = agent.send(encodeBuilderChatRequest(pending.message, appHost));
			} catch {
				pending.settle(new Error("The chat connection was interrupted."));
			}
		},
		[agent, appHost],
	);

	useEffect(() => {
		let sync: ChatUpdate[] | undefined;
		let older: AbortController | undefined;
		const pending = sends.current;
		const onOpen = () => {
			older?.abort();
			const updates: ChatUpdate[] = [];
			sync = updates;
			void readClientRecoveryState(() =>
				agent.call<ClientRecoveryState>("getClientRecoveryState"),
			).then((snapshot) => {
				if (sync !== updates) return;
				sync = undefined;
				if (!snapshot) {
					setState((current) => ({ ...current, synced: true }));
					return;
				}
				setState((current) => {
					const recovered = updates.reduce<ChatState>(applyUpdate, {
						...current,
						messages: snapshot.messages,
						turnActive: snapshot.turnActive,
						error: snapshot.error,
						synced: true,
						pending: [],
						waiting: snapshot.pendingMessageIds ?? [],
					});
					const saved = new Set(recovered.messages.map(({ id }) => id));
					return {
						...recovered,
						pending: current.pending.filter(
							({ message, acknowledged }) =>
								!acknowledged ||
								(!saved.has(message.id) && snapshot.pendingMessageIds?.includes(message.id)),
						),
					};
				});
				if (snapshot.historyBefore !== undefined && historyUrl) {
					const controller = new AbortController();
					older = controller;
					void fetch(historyUrl, { signal: controller.signal })
						.then(async (response) => {
							if (!response.ok) throw new Error("History is unavailable.");
							const full: UIMessage[] = await response.json();
							if (controller.signal.aborted) return;
							const boundary =
								snapshot.historyBefore === null
									? full.length
									: full.findIndex((message) => message.id === snapshot.historyBefore);
							if (boundary > 0)
								setState((current) => ({
									...current,
									messages: upsert(full.slice(0, boundary), current.messages),
								}));
						})
						.catch(() => {
							if (!controller.signal.aborted)
								setState((current) => ({
									...current,
									error:
										current.error ??
										"Earlier messages could not be loaded. Reopen the site to retry.",
								}));
						});
				}
			});
			for (const message of pending.values()) send(message);
		};
		const onMessage = (message: MessageEvent) => {
			const event = parseBuilderChatEvent(message.data);
			if (event?.type === "builder_chat_ack") {
				pending.get(event.id)?.settle(event.error ? new ChatRejection(event.error) : undefined);
			} else if (event) {
				sync?.push(event);
				setState((current) => applyUpdate(current, event));
			}
		};
		const onClose = (event: CloseEvent) => {
			older?.abort();
			sync = undefined;
			setState((current) => ({ ...current, synced: false }));
			const final = event.code === 1008 || (event.code >= 4000 && event.code < 5000);
			for (const message of pending.values()) {
				if (message.sent || final)
					message.settle(new Error("The chat connection was interrupted."));
			}
		};

		agent.addEventListener("open", onOpen);
		agent.addEventListener("message", onMessage);
		agent.addEventListener("close", onClose);
		if (agent.readyState === WebSocket.OPEN) onOpen();
		return () => {
			older?.abort();
			sync = undefined;
			agent.removeEventListener("open", onOpen);
			agent.removeEventListener("message", onMessage);
			agent.removeEventListener("close", onClose);
			for (const message of pending.values()) {
				message.settle(new Error("The chat connection was closed."));
			}
		};
	}, [agent, send, historyUrl]);

	const sendMessage = useCallback(
		(message: BuilderUserMessage) => {
			if (sends.current.has(message.id)) {
				return Promise.reject(new Error("This message is already being sent."));
			}
			setState((current) => ({
				...current,
				pending: [
					...current.pending,
					{
						message,
						acknowledged: false,
						behind: current.turnActive && readSentNotes(message.metadata) !== undefined,
					},
				],
				error: undefined,
			}));
			const delivery: Promise<void> = new Promise((resolve, reject) => {
				const pending: PendingSend = {
					message,
					sent: false,
					wait: () => delivery,
					settle(error) {
						sends.current.delete(message.id);
						clearTimeout(timer);
						setState((current) => ({
							...current,
							pending: current.pending.flatMap((item) => {
								if (item.message.id !== message.id) return [item];
								if (error || current.messages.some(({ id }) => id === message.id)) return [];
								return [{ ...item, acknowledged: true }];
							}),
						}));
						if (error) reject(error);
						else resolve();
					},
				};
				const timer = setTimeout(
					() => pending.settle(new Error("The server did not acknowledge the message.")),
					ACK_TIMEOUT,
				);
				sends.current.set(message.id, pending);
				send(pending);
			});
			return delivery;
		},
		[send],
	);
	const stop = useCallback(
		async (generationId?: string) => {
			const pending = [...sends.current.values()];
			for (const message of pending) {
				if (!message.sent) message.settle(new Error("The message was stopped before it was sent."));
			}
			await Promise.allSettled(pending.map((message) => message.wait()));
			const stopped = await agent.call<boolean>("stopGeneration", [generationId], { timeout: 0 });
			if (!stopped) throw new Error("Could not confirm the build stopped. Check its activity.");
		},
		[agent],
	);
	const setMessages = useCallback(
		(messages: UIMessage[]) =>
			setState((current) => ({ ...current, messages: upsert(current.messages, messages) })),
		[],
	);
	const clearError = useCallback(
		() => setState((current) => (current.error ? { ...current, error: undefined } : current)),
		[],
	);
	const messages = useMemo(() => {
		const present = new Set(state.messages.map(({ id }) => id));
		const optimistic = state.pending
			.filter(({ message, behind }) => !behind && !present.has(message.id))
			.map(({ message }) => message);
		return optimistic.length ? [...state.messages, ...optimistic] : state.messages;
	}, [state.messages, state.pending]);
	const pendingMessageIds = useMemo(() => {
		const saved = new Set(state.messages.map(({ id }) => id));
		const sent = [...state.pending.map(({ message }) => message.id), ...state.waiting];
		return [...new Set(sent)].filter((id) => !saved.has(id));
	}, [state.messages, state.pending, state.waiting]);
	const awaitingAck = state.pending.some(({ acknowledged }) => !acknowledged);

	return useMemo(
		() => ({
			messages,
			pendingMessageIds,
			synced: state.synced,
			isStreaming: state.turnActive,
			status: awaitingAck
				? "submitted"
				: state.turnActive
					? "streaming"
					: state.synced
						? "ready"
						: "connecting",
			error: state.error,
			sendMessage,
			stop,
			setMessages,
			clearError,
		}),
		[
			messages,
			pendingMessageIds,
			state.turnActive,
			awaitingAck,
			state.synced,
			state.error,
			sendMessage,
			stop,
			setMessages,
			clearError,
		],
	);
}
