import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	LiveDoc,
	ToolResultEntry,
	type ConversationView,
	type EntryId,
	type EntryRecord,
	type LiveState,
} from "@earendil-works/pi-durable";
import type { DynamicToolUIPart, ReasoningUIPart, TextUIPart, UIMessage } from "ai";
import { isBuilderTextPart, type BuilderChatReplyUpdate } from "../../shared/builder-chat.js";
import { ASK_QUESTIONS_TOOL_NAME, parseClarifyingQuestions } from "../../shared/questionnaire.js";

type MessagePart = UIMessage["parts"][number];
type ModelPart = AssistantMessage["content"][number];
type ProjectedModelPart = TextUIPart | ReasoningUIPart | DynamicToolUIPart;

interface ProjectionOptions {
	messageId: string;
	initialGenerationId?: string;
	afterEntryId?: EntryId;
}

export interface BuilderProjection {
	committed: UIMessage;
	visible: UIMessage;
	awaitingQuestionnaire: boolean;
}

function modelParts(
	content: AssistantMessage["content"],
	streaming: boolean,
	cache?: WeakMap<ModelPart, ProjectedModelPart>,
): MessagePart[] {
	return content.flatMap((part, index): MessagePart[] => {
		const state = streaming && index === content.length - 1 ? "streaming" : "done";
		const toolState = streaming ? "input-streaming" : "input-available";
		const cached = cache?.get(part);
		if (cached?.state === (part.type === "toolCall" ? toolState : state)) return [cached];
		let projected: ProjectedModelPart;
		if (part.type === "text") {
			if (!part.text) return [];
			projected = { type: "text", text: part.text, state };
		} else if (part.type === "thinking") {
			if (!part.thinking || part.redacted) return [];
			projected = { type: "reasoning", text: part.thinking, state };
		} else {
			// Pi runs a tool only after the whole model reply is committed.
			projected = {
				type: "dynamic-tool",
				toolName: part.name,
				toolCallId: part.id,
				state: toolState,
				input: part.arguments,
			};
		}
		cache?.set(part, projected);
		return [projected];
	});
}

export function createBuilderReplyUpdate(
	previous: UIMessage | undefined,
	message: UIMessage,
): BuilderChatReplyUpdate | undefined {
	if (previous?.id !== message.id) return;

	let keepParts = 0;
	const shared = Math.min(previous.parts.length, message.parts.length);
	while (keepParts < shared && previous.parts[keepParts] === message.parts[keepParts]) {
		keepParts += 1;
	}
	if (keepParts === previous.parts.length && keepParts === message.parts.length) return;

	const parts = message.parts.slice(keepParts);
	const before = previous.parts[keepParts];
	const after = parts[0];
	const update: BuilderChatReplyUpdate = {
		type: "builder_chat_reply",
		id: message.id,
		keepParts,
		parts,
	};
	if (
		isBuilderTextPart(before) &&
		isBuilderTextPart(after) &&
		before.type === after.type &&
		before.text.length > 0 &&
		after.text.startsWith(before.text)
	) {
		update.keepText = before.text.length;
		parts[0] = { ...after, text: after.text.slice(update.keepText) };
	}
	return update;
}

export function finishInterruptedReply(message: UIMessage): UIMessage {
	const parts = message.parts.map((part): MessagePart => {
		if (part.type !== "dynamic-tool" || part.state !== "input-available") return part;
		return {
			...part,
			state: "output-error",
			errorText: "The tool did not finish.",
		};
	});
	return { ...message, parts };
}

export function withTurnDuration(message: UIMessage, startedAt: number): UIMessage {
	const metadata =
		message.metadata && typeof message.metadata === "object" ? message.metadata : undefined;
	return {
		...message,
		metadata: { ...metadata, durationMs: Math.max(0, Date.now() - startedAt) },
	};
}

function toolOutput(result: ToolResultMessage): unknown {
	if (result.details !== undefined) return result.details;
	const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
	if (text[0]) {
		try {
			const value: unknown = JSON.parse(text[0]);
			if (value && typeof value === "object") return value;
		} catch {}
	}
	return { message: text.join("\n") };
}

function resultPart(part: DynamicToolUIPart, result: ToolResultMessage): DynamicToolUIPart {
	const call = {
		type: "dynamic-tool" as const,
		toolName: part.toolName,
		toolCallId: part.toolCallId,
		input: part.input,
	};
	if (!result.isError) {
		return { ...call, state: "output-available", output: toolOutput(result) };
	}
	if (
		part.toolName !== ASK_QUESTIONS_TOOL_NAME &&
		result.details &&
		typeof result.details === "object" &&
		!Array.isArray(result.details)
	) {
		return { ...call, state: "output-available", output: { ...result.details, success: false } };
	}
	const text = result.content.find((output) => output.type === "text")?.text;
	return {
		...call,
		state: "output-error",
		errorText: text?.slice(0, 2_000) || "The tool did not finish.",
	};
}

export function createBuilderProjection({
	messageId,
	initialGenerationId,
	afterEntryId,
}: ProjectionOptions) {
	const base = {
		id: messageId,
		role: "assistant" as const,
		...(initialGenerationId === undefined ? {} : { metadata: { initialGenerationId } }),
	};
	const parts: MessagePart[] = [];
	const tools = new Map<string, number>();
	const liveParts = new WeakMap<ModelPart, ProjectedModelPart>();
	let newest = afterEntryId;
	let committed: UIMessage = { ...base, parts: [] };
	let awaitingQuestionnaire = false;

	function seed(entries: readonly EntryRecord[]) {
		let changed = false;
		for (const entry of entries) {
			if (newest !== undefined && entry.id <= newest) continue;
			newest = entry.id;
			const message = entry.model?.[0];
			if (AssistantEntry.is(entry) && message?.role === "assistant") {
				if (message.stopReason === "aborted" || message.stopReason === "error") continue;
				for (const part of modelParts(message.content, false)) {
					if (part.type === "dynamic-tool") tools.set(part.toolCallId, parts.length);
					parts.push(part);
					changed = true;
				}
			} else if (ToolResultEntry.is(entry) && message?.role === "toolResult") {
				const index = tools.get(message.toolCallId);
				if (index === undefined) continue;
				const call = parts[index];
				if (call?.type !== "dynamic-tool") continue;
				const part = resultPart(call, message);
				parts[index] = part;
				changed = true;
				awaitingQuestionnaire ||=
					part.toolName === ASK_QUESTIONS_TOOL_NAME &&
					part.state === "output-available" &&
					!message.isError &&
					parseClarifyingQuestions(part.input).length > 0;
			}
		}
		if (changed) committed = { ...base, parts: [...parts] };
	}

	return {
		seed,
		update(view: ConversationView): BuilderProjection {
			seed(view.entries);
			const live = view.docs[LiveDoc.definition.kind] as LiveState | undefined;
			const partial = live?.generation?.message?.content;
			const visible = partial?.length
				? { ...base, parts: [...committed.parts, ...modelParts(partial, true, liveParts)] }
				: committed;
			return { committed, visible, awaitingQuestionnaire };
		},
	};
}
