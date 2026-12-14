import type {
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	ToolCall,
} from "@earendil-works/pi-ai";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import type { PiHarness } from "agents/harness/pi";
import type { Session } from "agents/sessions";
import { BUILDER_MODEL_ID } from "../model.js";
import { digest } from "./inbox.js";

type Part = UIMessage["parts"][number];
type LegacyRow = { id: string; created_at: number | string | null };

const DISPLAY_HISTORY_BYTES = 4 * 1024 * 1024;
const MODEL_HISTORY_BYTES = 768 * 1024;
const MODEL_TEXT_CHARS = 160_000;
const MODEL_ENTRY_CHARS = 24_000;
const MODEL_IMAGE_BYTES = 256 * 1024;
const INTERRUPTED_TOOL = "The tool did not finish before the previous turn ended. It may have run.";
const encoder = new TextEncoder();

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function legacyTool(invocation: unknown): Part | undefined {
	if (!record(invocation) || typeof invocation.toolName !== "string") return;
	return storedPart({
		type: `tool-${invocation.toolName}`,
		toolCallId: invocation.toolCallId,
		state:
			invocation.state === "result"
				? "output-available"
				: invocation.state === "error"
					? "output-error"
					: "input-available",
		input: invocation.args,
		output: invocation.result,
		errorText: invocation.errorText,
	});
}

function storedPart(part: unknown): Part | undefined {
	if (!record(part) || typeof part.type !== "string") return;
	if (part.type === "tool-invocation") return legacyTool(part.toolInvocation);
	if (part.type === "text" || part.type === "reasoning") {
		if (typeof part.text !== "string") return;
	}
	if (part.type === "file") {
		const mediaType = part.mediaType ?? part.mimeType;
		const url =
			part.url ?? (typeof part.data === "string" && `data:${mediaType};base64,${part.data}`);
		if (typeof mediaType !== "string" || typeof url !== "string") return;
		return { ...part, type: "file", mediaType, url } as Part;
	}
	if (part.type === "dynamic-tool" || part.type.startsWith("tool-")) {
		if (typeof part.toolCallId !== "string" || !part.toolCallId) return;
		if (part.type === "dynamic-tool" && typeof part.toolName !== "string") return;
	}
	return part as Part;
}

function storedMessage(raw: unknown, rowId?: string): UIMessage | undefined {
	if (!record(raw)) return;
	const id = raw.id ?? rowId;
	const role = raw.role === "data" ? "system" : raw.role;
	if (typeof id !== "string" || !id || (rowId !== undefined && id !== rowId)) return;
	if (role !== "user" && role !== "assistant" && role !== "system") return;
	const source = Array.isArray(raw.parts)
		? raw.parts
		: Array.isArray(raw.content)
			? raw.content
			: [];
	const parts = source.map(storedPart).filter((part) => part !== undefined);
	if (typeof raw.content === "string" && !parts.some((part) => part.type === "text")) {
		parts.unshift({ type: "text", text: raw.content });
	}
	if (typeof raw.reasoning === "string" && !parts.some((part) => part.type === "reasoning")) {
		parts.unshift({ type: "reasoning", text: raw.reasoning });
	}
	if (Array.isArray(raw.experimental_attachments) && !parts.some((part) => part.type === "file")) {
		for (const attachment of raw.experimental_attachments) {
			if (!record(attachment)) continue;
			const part = storedPart({
				type: "file",
				url: attachment.url,
				mediaType: attachment.contentType,
				filename: attachment.name,
			});
			if (part) parts.push(part);
		}
	}
	if (Array.isArray(raw.toolInvocations)) {
		const toolIds = new Set(parts.filter(isToolUIPart).map((part) => part.toolCallId));
		for (const invocation of raw.toolInvocations) {
			const part = legacyTool(invocation);
			if (!part || !isToolUIPart(part) || toolIds.has(part.toolCallId)) continue;
			toolIds.add(part.toolCallId);
			parts.push(part);
		}
	}
	if (!parts.length && !Array.isArray(raw.parts) && !Array.isArray(raw.content)) return;
	return { id, role, parts, ...(raw.metadata === undefined ? {} : { metadata: raw.metadata }) };
}

function displayMessage(message: UIMessage): UIMessage {
	if (message.role !== "assistant") return message;
	let changed = false;
	const parts = message.parts.map((part): Part => {
		if (
			!isToolUIPart(part) ||
			part.state === "output-error" ||
			part.state === "output-denied" ||
			(part.state === "output-available" && part.output !== undefined && part.preliminary !== true)
		)
			return part;
		changed = true;
		return { ...part, state: "output-error", errorText: INTERRUPTED_TOOL } as Part;
	});
	return changed ? { ...message, parts } : message;
}

async function importFlatHistory(session: Session, db: SqlStorage): Promise<void> {
	const tables = db
		.exec<{ name: string }>(`SELECT name FROM sqlite_master
		WHERE type = 'table' AND name IN ('cf_ai_chat_agent_messages', 'builder_legacy_imported')`)
		.toArray();
	if (tables.length !== 1 || tables[0]?.name !== "cf_ai_chat_agent_messages") return;

	let parentId = (await session.getLatestLeaf())?.id ?? null;
	// The old SDK may have continued on Sessions with unreadable flat rows left behind.
	// Only resume after a matching leaf, so import cannot replace an existing path.
	let canImport = parentId === null;
	for (const row of db.exec<LegacyRow>(
		"SELECT id, created_at FROM cf_ai_chat_agent_messages ORDER BY created_at, rowid",
	)) {
		if (!canImport) {
			canImport = row.id === parentId;
			continue;
		}
		const body = db
			.exec<{ message: string }>(
				"SELECT message FROM cf_ai_chat_agent_messages WHERE id = ?",
				row.id,
			)
			.toArray()[0]?.message;
		if (typeof body !== "string") continue;

		let raw: unknown;
		try {
			raw = JSON.parse(body);
		} catch {
			continue;
		}
		const message = storedMessage(raw, row.id);
		if (!message || (await session.getMessage(message.id))) continue;
		const time =
			typeof row.created_at === "number" ? row.created_at : Date.parse(row.created_at ?? "");
		await session.importMessage(message, {
			parentId,
			createdAt: Number.isFinite(time) ? time : 0,
		});
		parentId = message.id;
	}
	db.exec("CREATE TABLE IF NOT EXISTS builder_legacy_imported (id INTEGER PRIMARY KEY)");
}

async function openingBrief(session: Session): Promise<UIMessage | undefined> {
	for await (const saved of session.history()) {
		if (saved.role !== "user") continue;
		const message = storedMessage(saved);
		if (message) return message;
	}
}

const messageSizes = new WeakMap<UIMessage, number>();

export function trimDisplayHistory(messages: UIMessage[], before: string | null | undefined) {
	let bytes = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		let size = messageSizes.get(message);
		if (size === undefined) {
			size = encoder.encode(JSON.stringify(message)).length;
			messageSizes.set(message, size);
		}
		bytes += size;
		if (bytes <= DISPLAY_HISTORY_BYTES || i === messages.length - 1) continue;
		const opening = messages.find((m) => m.role === "user");
		const tail = messages.slice(i + 1);
		const boundary = tail[0]!.id;
		if (opening && !tail.includes(opening)) tail.unshift(opening);
		return { messages: tail, before: boundary };
	}
	return { messages, before };
}

export async function readHistory(
	session: Session,
	db: SqlStorage,
): Promise<{ messages: UIMessage[]; before?: string | null }> {
	await importFlatHistory(session, db);
	const recent = await session.getRecentHistory(DISPLAY_HISTORY_BYTES);
	const messages = recent.messages.flatMap((saved) => {
		const message = storedMessage(saved);
		return message ? [displayMessage(message)] : [];
	});
	const before = recent.truncated ? (messages[0]?.id ?? null) : undefined;
	if (recent.truncated) {
		const opening = await openingBrief(session);
		if (opening && !messages.some(({ id }) => id === opening.id)) messages.unshift(opening);
	}
	return { messages, before };
}

export function streamDisplayHistory(session: Session, visible?: UIMessage): Response {
	async function* chunks() {
		yield "[";
		let separator = "";
		for await (const saved of session.history()) {
			const message = storedMessage(saved);
			if (!message) continue;
			yield separator + JSON.stringify(displayMessage(message));
			separator = ",";
			if (message.id === visible?.id) visible = undefined;
		}
		if (visible) yield separator + JSON.stringify(visible);
		yield "]";
	}

	const source = chunks();
	return new Response(
		new ReadableStream<Uint8Array>({
			async pull(controller) {
				const chunk = await source.next();
				if (chunk.done) controller.close();
				else controller.enqueue(encoder.encode(chunk.value));
			},
			async cancel() {
				await source.return(undefined);
			},
		}),
		{
			headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
		},
	);
}

export function userContent(message: UIMessage): (TextContent | ImageContent)[] {
	const content: (TextContent | ImageContent)[] = [];
	for (const part of message.parts) {
		if (part.type === "text") content.push({ type: "text", text: part.text });
		if (
			part.type === "file" &&
			part.mediaType.startsWith("image/") &&
			part.url.startsWith(`data:${part.mediaType};base64,`)
		) {
			content.push({
				type: "image",
				mimeType: part.mediaType,
				data: part.url.slice(part.url.indexOf(",") + 1),
			});
		}
	}
	return content;
}

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		timestamp: 0,
		api: "openai-responses",
		provider: "cloudflare",
		model: BUILDER_MODEL_ID,
		stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function modelHistory(message: UIMessage, callIndex: number, charBudget: number) {
	const limit = Math.min(charBudget, MODEL_ENTRY_CHARS);
	let remaining = limit;
	const model: Message[] = [];
	function text(value: string): string {
		const kept = value.slice(0, remaining);
		remaining -= kept.length;
		return kept;
	}

	if (message.role === "user") {
		let imageBudget = MODEL_IMAGE_BYTES;
		const content = userContent(message).flatMap((part): (TextContent | ImageContent)[] => {
			if (part.type === "text") {
				const value = text(part.text);
				return value ? [{ type: "text", text: value }] : [];
			}
			if (part.data.length > imageBudget) return [];
			imageBudget -= part.data.length;
			return [part];
		});
		if (content.length) model.push({ role: "user", content, timestamp: 0 });
	}

	for (const [index, part] of (message.role === "assistant" ? message.parts : []).entries()) {
		if (remaining === 0) break;
		if (part.type === "text" && part.text.trim())
			model.push(assistant([{ type: "text", text: text(part.text) }]));
		if (!isToolUIPart(part) || (part.state !== "output-available" && part.state !== "output-error"))
			continue;
		if (part.state === "output-available" && part.preliminary === true) continue;
		const name = getToolName(part);
		if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !record(part.input)) continue;
		const output = part.state === "output-error" ? part.errorText : JSON.stringify(part.output);
		if (typeof output !== "string") continue;
		const inputSize = JSON.stringify(part.input).length;
		if (inputSize >= remaining) continue;
		remaining -= inputSize;
		const id = `call_builder_legacy_${callIndex}_${index}`;
		const call: ToolCall = {
			type: "toolCall",
			id,
			name,
			arguments: part.input as ToolCall["arguments"],
		};
		model.push(assistant([call]), {
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text: text(output) }],
			isError: part.state === "output-error",
			timestamp: 0,
		});
	}
	return { model, chars: limit - remaining };
}

async function modelImport(history: Session) {
	const opening = await openingBrief(history);
	const brief = opening && modelHistory(opening, 0, MODEL_TEXT_CHARS);
	const first = opening && brief?.model.length ? { id: opening.id, model: brief.model } : undefined;
	const entries: { id: string; model: Message[] }[] = [];
	let bytes = MODEL_HISTORY_BYTES - encoder.encode(JSON.stringify(first ?? null)).length;
	let chars = MODEL_TEXT_CHARS - (brief?.chars ?? 0);
	for await (const saved of history.history({ newestFirst: true })) {
		if (saved.id === opening?.id || chars <= 0) break;
		const message = storedMessage(saved);
		if (!message) continue;
		const projected = modelHistory(message, entries.length + 1, chars);
		const { model } = projected;
		if (!model.length) continue;
		const entry = { id: message.id, model };
		const size = encoder.encode(JSON.stringify(entry)).length;
		if (size > bytes) break;
		entries.push(entry);
		bytes -= size;
		chars -= projected.chars;
	}
	entries.reverse();
	if (first) entries.unshift(first);
	return entries;
}

export async function seedRoot(pi: PiHarness, history: Session, db: SqlStorage): Promise<void> {
	db.exec(
		"CREATE TABLE IF NOT EXISTS builder_import (id INTEGER PRIMARY KEY, fingerprint TEXT, verified INTEGER)",
	);
	const existing = db
		.exec<{ fingerprint: string; verified: number }>(
			"SELECT fingerprint, verified FROM builder_import WHERE id=1",
		)
		.toArray()[0];
	if (existing?.verified) return;
	const entries = await modelImport(history);
	const fingerprint = await digest(JSON.stringify(entries));
	if (existing && existing.fingerprint !== fingerprint)
		throw new Error("Saved history changed during import.");
	db.exec("INSERT OR IGNORE INTO builder_import VALUES (1, ?, 0)", fingerprint);
	const { session } = await pi.root({
		init: async (tx, id) => {
			await tx.appendEntry(id, { kind: "builder.import", data: fingerprint });
			for (const { id: messageId, model } of entries) {
				await tx.appendEntry(id, { kind: "builder.history", data: messageId, model });
			}
		},
	});
	const first = (await session.entries({ order: "ascending" }, 1)).items[0];
	if (first?.kind !== "builder.import" || first.data !== fingerprint) {
		throw new Error("Could not verify the saved conversation. Project files are unchanged.");
	}
	db.exec("UPDATE builder_import SET verified=1 WHERE id=1");
}
