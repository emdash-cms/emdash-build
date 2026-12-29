import { UnsentWriteError } from "../../build-convergence.js";

export interface CmsTool {
	name: string;
	serverId: string;
	description?: string;
	inputSchema: unknown;
}

export const MUTATING_MCP_TOOLS: ReadonlySet<string> = new Set([
	"schema_create_block_type",
	"schema_create_collection",
	"schema_create_field",
	"schema_update_collection",
	"schema_update_field",
	"schema_update_block_type",
	"schema_activate_block_type_version",
	"content_create",
	"content_update",
	"content_publish",
	"content_unpublish",
	"content_delete",
	"content_permanent_delete",
	"content_duplicate",
	"taxonomy_create",
	"taxonomy_create_term",
	"taxonomy_update_term",
	"taxonomy_delete_term",
	"byline_create",
	"byline_update",
	"settings_update",
	"menu_create",
	"menu_update",
	"menu_set_items",
]);

interface CmsTransport {
	listTools(): readonly CmsTool[];
	callTool(
		request: { name: string; serverId: string; arguments: Record<string, unknown> },
		signal: AbortSignal | undefined,
		markDispatched: () => void,
	): Promise<unknown>;
	waitForDevServer(signal?: AbortSignal): Promise<void>;
	log(text: string): void;
	onUncertainWrite?(name: string): void;
	onReconciledWrite?(name: string): void;
	/** A write is about to leave for the CMS; from here it may apply. */
	onWriteSent?(name: string): void;
}

export type CmsCallResult =
	| { status: "ok"; result: unknown }
	| { status: "toolError"; text: string; result: unknown };

export interface CmsClient {
	listTools(): readonly CmsTool[];
	find(name: string): CmsTool | undefined;
	assertWritable(): void;
	call(
		tool: CmsTool,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		/** How often a read is tried while the site restarts. */
		maxAttempts?: number,
	): Promise<CmsCallResult>;
	confirmWrite(error: unknown): void;
}

export class UncertainCmsWriteError extends Error {
	constructor(
		readonly toolName: string,
		cause: unknown,
	) {
		super(`The CMS outcome for ${toolName} is unknown. Read the live state before retrying.`, {
			cause,
		});
	}
}

export function createCmsClient(transport: CmsTransport): CmsClient {
	let uncertainWrite: UncertainCmsWriteError | undefined;
	const assertWritable = () => {
		if (uncertainWrite) {
			throw new Error(
				`CMS writes are paused because the outcome of ${uncertainWrite.toolName} is unknown.`,
			);
		}
	};
	return {
		listTools: () => transport.listTools(),
		find: (name) => transport.listTools().find((tool) => tool.name === name),
		assertWritable,
		confirmWrite(error) {
			if (!uncertainWrite || uncertainWrite !== error) return;
			transport.onReconciledWrite?.(uncertainWrite.toolName);
			uncertainWrite = undefined;
		},
		async call({ name, serverId, inputSchema }, args, signal, maxAttempts = 6) {
			const writes = MUTATING_MCP_TOOLS.has(name);
			if (writes) assertWritable();
			const { args: repairedArgs, repaired } = coerceJsonArgs(args, inputSchema);
			if (repaired.length > 0) {
				transport.log(`Repaired stringified ${name} args: ${repaired.join(", ")}`);
			}
			for (let attempt = 1; ; attempt++) {
				let result: unknown;
				let dispatched = false;
				try {
					signal?.throwIfAborted();
					result = await transport.callTool(
						{ name, serverId, arguments: repairedArgs },
						signal,
						() => {
							if (writes) {
								assertWritable();
								transport.onWriteSent?.(name);
							}
							dispatched = true;
						},
					);
				} catch (error) {
					if (writes) {
						if (!dispatched) throw new UnsentWriteError(error);
						uncertainWrite = new UncertainCmsWriteError(name, error);
						transport.onUncertainWrite?.(name);
						throw uncertainWrite;
					}
					signal?.throwIfAborted();
					if (attempt === maxAttempts) throw error;
					await waitToRetry(transport, signal);
					continue;
				}
				if (!(result as { isError?: boolean } | null)?.isError) return { status: "ok", result };
				const text = mcpResultText(result) || `${name} failed`;
				if (writes || attempt === maxAttempts || !isTransientDevServerError(text)) {
					return { status: "toolError", text, result };
				}
				await waitToRetry(transport, signal);
			}
		},
	};
}

async function waitToRetry(transport: CmsTransport, signal?: AbortSignal): Promise<void> {
	await transport.waitForDevServer(signal);
	await new Promise((resolve) => setTimeout(resolve, 1000));
}

/**
 * Repair tool arguments where the model serialized a structured value to a
 * JSON string. Smaller models frequently send `data: "{...}"` for an object
 * (or `"[...]"` for an array) parameter, which MCP rejects with a type error.
 * Schema-driven: for each top-level property typed `object`/`array`, if the
 * received value is a string that parses to the expected shape, replace it with
 * the parsed value. Nested object properties are coerced one level deep too
 * (e.g. a stringified field inside `data`).
 */
export function coerceJsonArgs(
	args: Record<string, unknown>,
	inputSchema: unknown,
): { args: Record<string, unknown>; repaired: string[] } {
	const props = (
		inputSchema as {
			properties?: Record<
				string,
				{ type?: string; additionalProperties?: unknown; properties?: unknown; items?: unknown }
			>;
		}
	)?.properties;
	if (!props || typeof args !== "object" || args === null) return { args, repaired: [] };
	const out: Record<string, unknown> = { ...args };
	const repaired: string[] = [];
	for (const [key, schema] of Object.entries(props)) {
		if (typeof out[key] !== "string") continue;
		const type = schema?.type;
		const isArray = type === "array" || schema?.items != null;
		const isObject =
			type === "object" ||
			(type == null && (schema?.additionalProperties != null || schema?.properties != null));
		if (isArray || isObject) {
			const parsed = tryParseShaped(out[key] as string, isArray ? "array" : "object");
			if (parsed !== undefined) {
				out[key] = parsed;
				repaired.push(key);
			}
		}
	}
	// One level deeper into a top-level object (e.g. content_create `data`),
	// where individual field values may also arrive as stringified JSON.
	for (const key of Object.keys(out)) {
		const val = out[key];
		if (val && typeof val === "object" && !Array.isArray(val)) {
			const inner = val as Record<string, unknown>;
			const copy: Record<string, unknown> = { ...inner };
			for (const [k, v] of Object.entries(inner)) {
				if (typeof v === "string" && (v.startsWith("{") || v.startsWith("["))) {
					const parsed = tryParseShaped(v, v.startsWith("[") ? "array" : "object");
					if (parsed !== undefined) {
						copy[k] = parsed;
						repaired.push(`${key}.${k}`);
					}
				}
			}
			if (repaired.some((r) => r.startsWith(`${key}.`))) out[key] = copy;
		}
	}
	return { args: out, repaired };
}

/** Parse `text` as JSON and return it only if it matches the expected shape. */
function tryParseShaped(text: string, type: "object" | "array"): unknown {
	try {
		const parsed = JSON.parse(text);
		const ok =
			type === "array"
				? Array.isArray(parsed)
				: parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
		return ok ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Heuristic: does an MCP error message look like a transient dev-server hiccup
 * (the Vite SSR optimizer re-bundling a newly-discovered dep, a mid-reload
 * 500, or a dropped connection) rather than a real tool-level error? Those
 * self-heal, so we retry through them instead of surfacing them to the model.
 */
function isTransientDevServerError(text: string): boolean {
	return /optimize deps|deps_ssr|does not exist|program reload|internal server error|server error|econnrefused|connection refused|fetch failed|socket hang up|502|503|504/i.test(
		text,
	);
}

function mcpResultText(result: unknown): string {
	const content = (result as { content?: Array<{ type?: string; text?: string }> })?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p) => p?.type === "text" && typeof p.text === "string")
		.map((p) => p.text)
		.join(" ")
		.trim();
}

/** Parse the JSON text block of an MCP success envelope; `undefined` if it isn't JSON. */
export function mcpResultJson(result: unknown): unknown {
	const text = mcpResultText(result);
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
