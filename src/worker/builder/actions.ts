import { asSchema, type ToolSet } from "ai";
import { ANSWER_NOTE_TOOL } from "../../shared/page-notes.js";
import {
	ROOT_CONVERSATION_ID,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { mutationKey, UnsentWriteError, type BuildConvergence } from "../build-convergence.js";
import { MUTATING_BUILD_TOOLS } from "../readiness.js";
import { READ_FILES_MAX_BYTES } from "../tools.js";
import { ALLOWED_MCP_TOOLS, prepareMcpModelArgs } from "./cms/direct.js";
import type { TurnMetrics } from "../turn-metrics.js";
import { digest } from "./inbox.js";
import type { NoteTurn } from "./notes.js";

const READ_ONLY = new Set([
	"ask_questions",
	ANSWER_NOTE_TOOL,
	"read_file",
	"read_files",
	"search_unsplash",
	"offer_clone",
	"validate_site",
	"view_preview",
	"schema_list_collections",
	"schema_get_collection",
	"schema_list_block_types",
	"schema_get_block_type",
	"content_get",
	"content_list",
	"search",
	"taxonomy_get",
	"taxonomy_list",
	"taxonomy_list_terms",
	"byline_list",
	"byline_get",
	"settings_get",
	"media_list",
	"menu_get",
	"menu_list",
]);

// These report or reset live state, so a repeated call must run again.
const REPEATABLE = new Set(["exec", "refresh_types", "restart_dev_server"]);

// JSON can take six bytes per source byte, plus the surrounding file metadata.
const SOURCE_OUTPUT_LIMITS = { maxBytes: 6 * READ_FILES_MAX_BYTES + 16 * 1024 };

export type ActionSpec = Pick<ToolRegistration, "name" | "description" | "parameters">;

export async function describeActions(tools: ToolSet): Promise<ActionSpec[]> {
	const specs: ActionSpec[] = [];
	for (const [name, tool] of Object.entries(tools)) {
		if (!READ_ONLY.has(name) && !MUTATING_BUILD_TOOLS.has(name) && name !== "restart_dev_server")
			continue;
		if (!tool.execute) continue;
		const parameters = await asSchema(tool.inputSchema).jsonSchema;
		if (typeof parameters === "object")
			specs.push({
				name,
				parameters,
				description: typeof tool.description === "string" ? tool.description : name,
			});
	}
	return specs;
}

interface ActionScope {
	id: string;
	tools: ToolSet;
	signal: AbortSignal;
	metrics: TurnMetrics;
	convergence: BuildConvergence;
	notes?: NoteTurn;
	enter(signal: AbortSignal): Promise<void>;
	revision(intent?: "write"): Promise<string | null>;
	interrupted(): boolean;
	restoreNotice(): string | undefined;
	observe(
		name: string,
		output: unknown,
		shot?: { id: string; base64: string },
		stamp?: string,
	): void;
}

function failure(text: string): ToolExecutionResult {
	return {
		isError: true,
		output: [{ type: "text", text }],
		details: { success: false, error: text },
	};
}

export class SiteActions {
	private sentWrites = 0;

	constructor(
		private readonly db: SqlStorage,
		private readonly interrupt: (name: string) => void,
	) {
		db.exec(`CREATE TABLE IF NOT EXISTS builder_effects (
			task INTEGER PRIMARY KEY, operation TEXT, name TEXT, input_hash TEXT,
			revision TEXT, applied TEXT, result TEXT, acknowledged INTEGER DEFAULT 0
		)`);
		db.exec(
			"CREATE INDEX IF NOT EXISTS builder_effect_operation ON builder_effects(operation,task)",
		);
		db.exec(
			"CREATE INDEX IF NOT EXISTS builder_effect_pending ON builder_effects(task) WHERE result IS NULL AND acknowledged=0",
		);
	}

	/** Called as each CMS write leaves; an abort after this may have applied it. */
	noteWriteSent() {
		this.sentWrites++;
	}

	changed(operation: string) {
		return (
			this.db
				.exec("SELECT task FROM builder_effects WHERE operation=? LIMIT 1", operation)
				.toArray().length > 0
		);
	}

	pending() {
		return this.db
			.exec<{ name: string }>(
				"SELECT name FROM builder_effects WHERE result IS NULL AND acknowledged=0 ORDER BY task LIMIT 1",
			)
			.toArray()[0]?.name;
	}

	acknowledge() {
		this.db.exec("UPDATE builder_effects SET acknowledged = 1 WHERE result IS NULL");
	}

	recover(task: number): ToolExecutionResult | undefined {
		const row = this.db
			.exec<{ result: string | null; name: string }>(
				"SELECT result, name FROM builder_effects WHERE task = ? AND acknowledged=0",
				task,
			)
			.toArray()[0];
		if (row?.result) return JSON.parse(row.result);
		if (row) this.interrupt(row.name);
	}

	register(spec: ActionSpec, getScope: () => Promise<ActionScope>): ToolRegistration {
		const read = READ_ONLY.has(spec.name);
		return {
			...spec,
			replay: read ? "safe" : "unsafe",
			// An answer counts the changes called before it in the same step.
			executionMode: read && spec.name !== ANSWER_NOTE_TOOL ? "parallel" : "sequential",
			...(spec.name === "read_file" || spec.name === "read_files"
				? { outputLimits: SOURCE_OUTPUT_LIMITS }
				: {}),
			...(ALLOWED_MCP_TOOLS.has(spec.name)
				? {
						prepareArguments: (args: unknown) =>
							prepareMcpModelArgs(spec.name, args, spec.parameters),
					}
				: {}),
			execute: async (args, api, context) => {
				const scope = await getScope();
				const signal = context.abortSignal
					? AbortSignal.any([context.abortSignal, scope.signal])
					: scope.signal;
				signal.throwIfAborted();
				// Before the stamp and the effect row: a call that waited here sent nothing.
				try {
					await scope.enter(signal);
				} catch (error) {
					signal.throwIfAborted();
					scope.metrics.onToolCallFinish({
						toolCall: { toolName: spec.name, toolCallId: api.callId },
						durationMs: 0,
						success: false,
					});
					// With no site the turn can do nothing more: it ends, and fails with the restore's error.
					return {
						...failure(error instanceof Error ? error.message : String(error)),
						control: { terminate: true },
					};
				}
				const name = spec.name;
				const tool = scope.tools[name];
				if (!tool?.execute || api.conversationId !== ROOT_CONVERSATION_ID)
					return failure("This action is unavailable.");
				const schema = asSchema(tool.inputSchema);
				const checked = await schema.validate?.(args);
				if (checked && !checked.success) return failure(checked.error.message);
				const input = checked?.value ?? args;
				if (name === "exec" && scope.convergence.hasCurrentValidation())
					return failure("The current revision has already passed validation.");
				const observes = name === "validate_site" || name === "view_preview";
				if (observes && scope.interrupted())
					return failure("A previous change needs review before the site can be checked.");
				const stamp = observes
					? await scope.revision()
					: !read
						? await scope.revision("write")
						: null;
				const hash = read ? undefined : await digest(mutationKey(name, input));
				signal.throwIfAborted();
				const restored = scope.restoreNotice();
				if (restored) return failure(restored);
				if (hash) {
					if (!stamp || this.pending())
						return failure("A previous change needs review before another write.");
					const latest = this.db
						.exec<{ input_hash: string; applied: string | null; result: string | null }>(
							"SELECT input_hash,applied,result FROM builder_effects WHERE operation=? ORDER BY task DESC LIMIT 1",
							scope.id,
						)
						.toArray()[0];
					if (
						!REPEATABLE.has(name) &&
						latest?.input_hash === hash &&
						latest.applied === stamp &&
						latest.result
					) {
						const prior: ToolExecutionResult = JSON.parse(latest.result);
						if (!prior.isError) return prior;
					}
					this.db.exec(
						"INSERT INTO builder_effects(task,operation,name,input_hash,revision) VALUES (?,?,?,?,?)",
						api.taskId,
						scope.id,
						name,
						hash,
						stamp,
					);
				}
				const started = Date.now();
				const sentBefore = this.sentWrites;
				const toolCall = { toolName: name, toolCallId: api.callId };
				scope.notes?.starting();
				try {
					const output = await tool.execute(input, {
						toolCallId: api.callId,
						messages: [],
						abortSignal: signal,
						context: undefined,
					});
					const details = JSON.parse(JSON.stringify(output ?? null));
					const converted = await tool.toModelOutput?.({ toolCallId: api.callId, input, output });
					const text =
						converted?.type === "content"
							? converted.value
									.map((part) => (part.type === "text" ? part.text : ""))
									.filter(Boolean)
									.join("\n")
							: converted?.type === "text" || converted?.type === "error-text"
								? converted.value
								: JSON.stringify(details);
					const file =
						converted?.type === "content"
							? converted.value.find((p) => p.type === "file")
							: undefined;
					const shotId = details?.preview?.shotId ?? details?.shotId;
					const shot =
						typeof shotId === "string" &&
						file?.type === "file" &&
						file.data.type === "data" &&
						typeof file.data.data === "string"
							? { id: shotId, base64: file.data.data }
							: undefined;
					const success = details?.success !== false && converted?.type !== "error-text";
					const result: ToolExecutionResult = {
						output: [{ type: "text", text }],
						details,
						isError: !success,
						...(name === "ask_questions" && success ? { control: { terminate: true } } : {}),
					};
					if (hash) {
						if (details?.changed ?? success) scope.notes?.changed(name, input, details);
						scope.observe(name, output);
						const encoded = JSON.stringify(result);
						const saved =
							encoded.length < 400000
								? encoded
								: JSON.stringify(
										failure("This change ran. Read the current site to check its result."),
									);
						const applied = success ? await scope.revision("write") : null;
						this.db.exec(
							"UPDATE builder_effects SET result=?,applied=? WHERE task=? AND input_hash=? AND revision=?",
							saved,
							applied,
							api.taskId,
							hash,
							stamp,
						);
					}
					if (observes && (!stamp || (await scope.revision()) !== stamp)) {
						scope.convergence.noteSiteReplaced();
						return failure("The site changed while checking it. Validate the current site again.");
					}
					if (!hash) scope.observe(name, output, shot, stamp ?? undefined);
					scope.metrics.onToolCallFinish({
						toolCall,
						durationMs: Date.now() - started,
						success,
						output,
					});
					return result;
				} catch (error) {
					scope.metrics.onToolCallFinish({
						toolCall,
						durationMs: Date.now() - started,
						success: false,
					});
					if (hash && error instanceof UnsentWriteError && this.sentWrites === sentBefore) {
						const unsent = failure(`The change was not made: ${error.message}`);
						this.db.exec(
							"UPDATE builder_effects SET result=? WHERE task=? AND input_hash=? AND revision=?",
							JSON.stringify(unsent),
							api.taskId,
							hash,
							stamp,
						);
						return unsent;
					}
					if (hash) {
						this.interrupt(name);
						return failure(
							"The change may have applied before the reply was lost. The owner must review the site before further changes.",
						);
					}
					throw error;
				}
			},
		};
	}
}
