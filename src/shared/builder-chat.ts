import type { FileUIPart, ReasoningUIPart, TextUIPart, UIMessage } from "ai";
import { readSentNotes } from "./page-notes.js";

export const MAX_CHAT_PHOTOS = 4;
export const MAX_CHAT_PHOTO_URL_LENGTH = 1_200_000;

export type BuilderUserMessage = Omit<UIMessage, "role" | "parts"> & {
	role: "user";
	parts: (TextUIPart | FileUIPart)[];
};

export interface BuilderChatRequest {
	id: string;
	appHost?: string;
	message: BuilderUserMessage;
}

export interface BuilderChatAck {
	type: "builder_chat_ack";
	id: string;
	error?: string;
}

export interface BuilderChatUpdate {
	type: "builder_chat_update";
	messages: UIMessage[];
	removeMessageId?: string;
	turnActive?: boolean;
	pendingMessageIds?: string[];
	error?: string | null;
}

export interface BuilderChatReplyUpdate {
	type: "builder_chat_reply";
	id: string;
	keepParts: number;
	parts: UIMessage["parts"];
	keepText?: number;
}

function object(value: unknown): Record<string, unknown> | undefined {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
}

function json(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

function isMessageId(value: unknown): value is string {
	return typeof value === "string" && value.length <= 256 && Boolean(value.trim());
}

function isOffset(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPartList(value: unknown): value is UIMessage["parts"] {
	return Array.isArray(value) && value.every((part) => typeof object(part)?.type === "string");
}

export function isBuilderTextPart(value: unknown): value is TextUIPart | ReasoningUIPart {
	const part = object(value);
	return (part?.type === "text" || part?.type === "reasoning") && typeof part.text === "string";
}

function readUserMessage(value: unknown): BuilderUserMessage | undefined {
	const message = object(value);
	if (message?.role !== "user" || !isMessageId(message.id) || !Array.isArray(message.parts)) return;
	const parts: BuilderUserMessage["parts"] = [];
	let photoCount = 0;
	let photoLength = 0;
	let hasText = false;
	for (const value of message.parts) {
		const part = object(value);
		if (part?.type === "text" && typeof part.text === "string") {
			hasText ||= Boolean(part.text.trim());
			parts.push({ type: "text", text: part.text });
		} else if (
			part?.type === "file" &&
			typeof part.mediaType === "string" &&
			/^image\/(jpeg|png|gif|webp)$/.test(part.mediaType) &&
			typeof part.url === "string"
		) {
			const prefix = `data:${part.mediaType};base64,`;
			photoCount += 1;
			photoLength += part.url.length;
			if (
				photoCount > MAX_CHAT_PHOTOS ||
				photoLength > MAX_CHAT_PHOTO_URL_LENGTH ||
				!part.url.startsWith(prefix) ||
				!/^[A-Za-z0-9+/]+={0,2}$/.test(part.url.slice(prefix.length))
			)
				return;
			parts.push({
				type: "file",
				mediaType: part.mediaType,
				url: part.url,
				...(typeof part.filename === "string" ? { filename: part.filename.slice(0, 255) } : {}),
			});
		} else {
			return;
		}
	}
	if (!hasText || parts.length > MAX_CHAT_PHOTOS + 1) return;
	const metadata = object(message.metadata);
	const questionnaire = metadata?.questionnaire;
	const notes = readSentNotes(metadata);
	if (metadata?.notes !== undefined && !notes) return;
	const saved = {
		...(object(questionnaire) && JSON.stringify(questionnaire).length <= 32_000
			? { questionnaire }
			: {}),
		...(notes ? { notes } : {}),
	};
	return {
		id: message.id,
		role: "user",
		parts,
		...(Object.keys(saved).length ? { metadata: saved } : {}),
	};
}

function readHost(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 300 || /[/\\?#@%\s]/.test(value)) return;
	try {
		return new URL(`http://${value}`).host || undefined;
	} catch {
		return undefined;
	}
}

export function encodeBuilderChatRequest(message: BuilderUserMessage, appHost: string): string {
	return JSON.stringify({ type: "builder_chat_submit", id: message.id, message, appHost });
}

export function parseBuilderChatRequest(
	value: unknown,
): BuilderChatRequest | { id: string; error: string } | undefined {
	const frame = object(json(value));
	if (frame?.type !== "builder_chat_submit" || !isMessageId(frame.id)) return;
	const message = readUserMessage(frame.message);
	if (!message)
		return { id: frame.id, error: "The message could not be read. Check the text and photos." };
	return { id: frame.id, message, appHost: readHost(frame.appHost) };
}

export function parseBuilderChatEvent(
	value: unknown,
): BuilderChatAck | BuilderChatUpdate | BuilderChatReplyUpdate | undefined {
	const event = object(json(value));
	if (event?.type === "builder_chat_ack" && isMessageId(event.id)) {
		if (event.error !== undefined && typeof event.error !== "string") return;
		return { type: event.type, id: event.id, error: event.error };
	}
	if (
		event?.type === "builder_chat_reply" &&
		isMessageId(event.id) &&
		isOffset(event.keepParts) &&
		isPartList(event.parts) &&
		(event.keepText === undefined ||
			(isOffset(event.keepText) && isBuilderTextPart(event.parts[0])))
	) {
		return {
			type: event.type,
			id: event.id,
			keepParts: event.keepParts,
			parts: event.parts,
			keepText: event.keepText,
		};
	}
	if (
		event?.type === "builder_chat_update" &&
		Array.isArray(event.messages) &&
		event.messages.every((value) => {
			const message = object(value);
			return (
				isMessageId(message?.id) &&
				(message.role === "user" || message.role === "assistant" || message.role === "system") &&
				isPartList(message.parts)
			);
		}) &&
		(event.removeMessageId === undefined || isMessageId(event.removeMessageId)) &&
		(event.turnActive === undefined || typeof event.turnActive === "boolean") &&
		(event.pendingMessageIds === undefined ||
			(Array.isArray(event.pendingMessageIds) && event.pendingMessageIds.every(isMessageId))) &&
		(event.error === undefined || event.error === null || typeof event.error === "string")
	) {
		return {
			type: event.type,
			messages: event.messages as UIMessage[],
			removeMessageId: event.removeMessageId,
			turnActive: event.turnActive,
			pendingMessageIds: event.pendingMessageIds,
			error: event.error,
		};
	}
}
