import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	ToolResultEntry,
	type ConversationView,
	type EntryId,
	type EntryRecord,
	type LiveState,
} from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { findPendingQuestionnaire } from "../src/shared/questionnaire.js";
import {
	createBuilderProjection,
	createBuilderReplyUpdate,
	finishInterruptedReply,
	withTurnDuration,
} from "../src/worker/builder/projection.js";

const conversation = { id: 1 as ConversationView["conversation"]["id"] };
const entryId = (number: number) => number as EntryId;
type LiveAssistant = NonNullable<NonNullable<LiveState["generation"]>["message"]>;

function assistant(...content: LiveAssistant["content"]): LiveAssistant {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

function entry(id: number, message: LiveAssistant | ToolResultMessage): EntryRecord {
	return {
		id: entryId(id),
		conversationId: conversation.id,
		kind: message.role === "assistant" ? AssistantEntry.kind : ToolResultEntry.kind,
		model: [message],
	};
}

function view(entries: EntryRecord[], live: LiveState = {}): ConversationView {
	return { conversation, entries, docs: { "pi.live": live } };
}

describe("Pi builder projection", () => {
	it("keeps the earlier parts and sends only the new text in a streaming reply", () => {
		const projection = createBuilderProjection({ messageId: "reply" });
		const committed = entry(1, assistant({ type: "text", text: "I checked the site." }));
		const reasoning = { type: "thinking", thinking: "Checking the layout" } as const;
		const start = projection.update(
			view([committed], {
				generation: {
					attempt: 1,
					message: assistant(reasoning, { type: "text", text: "The site" }),
				},
			}),
		).visible;
		const nextView = view([], {
			generation: {
				attempt: 1,
				message: assistant(reasoning, { type: "text", text: "The site is ready" }),
			},
		});
		const next = projection.update(nextView).visible;

		expect(next.parts[0]).toBe(start.parts[0]);
		expect(next.parts[1]).toBe(start.parts[1]);
		expect(createBuilderReplyUpdate(start, next)).toEqual({
			type: "builder_chat_reply",
			id: "reply",
			keepParts: 2,
			keepText: 8,
			parts: [{ type: "text", text: " is ready", state: "streaming" }],
		});
		expect(createBuilderReplyUpdate(next, projection.update(nextView).visible)).toBeUndefined();

		const replaced = projection.update(
			view([], {
				generation: {
					attempt: 1,
					message: assistant(reasoning, { type: "text", text: "Ready." }),
				},
			}),
		).visible;
		expect(createBuilderReplyUpdate(next, replaced)).toEqual({
			type: "builder_chat_reply",
			id: "reply",
			keepParts: 2,
			parts: [{ type: "text", text: "Ready.", state: "streaming" }],
		});
	});

	it.each(["aborted", "error"] as const)(
		"clears an %s partial and closes unfinished committed tool calls",
		(stopReason) => {
			const projection = createBuilderProjection({ messageId: "reply" });
			const call = entry(
				1,
				assistant(
					{ type: "toolCall", id: "finished", name: "read_file", arguments: {} },
					{ type: "toolCall", id: "interrupted", name: "write_file", arguments: {} },
				),
			);
			const result = entry(2, {
				role: "toolResult",
				toolName: "read_file",
				toolCallId: "finished",
				content: [{ type: "text", text: "File contents" }],
				details: undefined,
				isError: false,
				timestamp: 0,
			});
			const partial = assistant(
				{ type: "text", text: "Unfinished draft" },
				{ type: "toolCall", id: "never-started", name: "write_file", arguments: {} },
			);
			const streaming = projection.update(
				view([call, result], { generation: { attempt: 1, message: partial } }),
			).visible;
			const stopped = projection.update(view([entry(3, { ...partial, stopReason })])).committed;

			expect(createBuilderReplyUpdate(streaming, stopped)).toEqual({
				type: "builder_chat_reply",
				id: "reply",
				keepParts: 2,
				parts: [],
			});
			expect(finishInterruptedReply(stopped).parts).toEqual([
				{
					type: "dynamic-tool",
					toolCallId: "finished",
					toolName: "read_file",
					state: "output-available",
					input: {},
					output: { message: "File contents" },
				},
				{
					type: "dynamic-tool",
					toolCallId: "interrupted",
					toolName: "write_file",
					state: "output-error",
					input: {},
					errorText: "The tool did not finish.",
				},
			]);
		},
	);

	it("replaces a delta with the committed step and carries earlier window entries forward", () => {
		const older = entry(1, assistant({ type: "text", text: "Earlier turn" }));
		const first = assistant({ type: "thinking", thinking: "Checking the layout" });
		const final = assistant({ type: "text", text: "Done" });
		const projection = createBuilderProjection({ messageId: "reply", afterEntryId: older.id });
		projection.seed([older, entry(2, first)]);
		const { committed, visible } = projection.update(
			view([], {
				generation: { attempt: 1, message: final },
			}),
		);
		expect(committed.parts).toEqual([
			{ type: "reasoning", text: "Checking the layout", state: "done" },
		]);
		expect(visible.parts.at(-1)).toEqual({ type: "text", text: "Done", state: "streaming" });

		const end = projection.update(view([entry(3, final)]));
		expect(end.visible.id).toBe("reply");
		expect(end.visible.parts).toEqual([
			...committed.parts,
			{ type: "text", text: "Done", state: "done" },
		]);
	});

	it("retains questionnaire input and models screenshots by thumbnail ID without copying image data", () => {
		const question = { question: "What style?" };
		const questionCall = entry(
			2,
			assistant({
				id: "q",
				type: "toolCall",
				name: "ask_questions",
				arguments: { questions: [question] },
			}),
		);
		const questionResult = entry(3, {
			role: "toolResult",
			toolName: "ask_questions",
			toolCallId: "q",
			content: [],
			details: { questions: [question] },
			isError: false,
			timestamp: 0,
		});
		const interview = createBuilderProjection({
			messageId: "interview",
			initialGenerationId: "brief",
		});
		const result = interview.update(view([questionCall, questionResult]));
		expect(result.awaitingQuestionnaire).toBe(true);
		expect(result.visible.metadata).toEqual({ initialGenerationId: "brief" });
		expect(findPendingQuestionnaire([result.visible])).toMatchObject({
			toolCallId: "q",
			questions: [question],
		});

		const review = createBuilderProjection({
			messageId: "review",
			afterEntryId: questionResult.id,
		});
		const call = entry(
			4,
			assistant({
				id: "preview",
				type: "toolCall",
				name: "validate_site",
				arguments: {},
			}),
		);
		expect(review.update(view([call])).visible.parts).toMatchObject([{ state: "input-available" }]);
		const toolResult = entry(5, {
			role: "toolResult",
			toolName: "validate_site",
			toolCallId: "preview",
			details: { success: true, preview: { shotId: "thumb-1" } },
			content: [{ type: "image", mimeType: "image/png", data: "BASE64-ONLY-FOR-PI" }],
			isError: false,
			timestamp: 0,
		});
		const { visible } = review.update(view([toolResult]));
		expect(visible.parts).toMatchObject([
			{
				toolCallId: "preview",
				state: "output-available",
				output: { success: true, preview: { shotId: "thumb-1" } },
			},
		]);
		expect(JSON.stringify(visible)).not.toContain("BASE64-ONLY-FOR-PI");
	});
});

describe("turn duration", () => {
	it("records how long the turn ran without dropping the reply's other metadata", () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		try {
			const reply = {
				id: "reply",
				role: "assistant" as const,
				metadata: { initialGenerationId: "user-1" },
				parts: [{ type: "text" as const, text: "Done." }],
			};
			expect(withTurnDuration(reply, 4_800)).toEqual({
				...reply,
				metadata: { initialGenerationId: "user-1", durationMs: 5_200 },
			});
			expect(withTurnDuration({ ...reply, metadata: undefined }, 7_000).metadata).toEqual({
				durationMs: 3_000,
			});
		} finally {
			vi.useRealTimers();
		}
	});
});
