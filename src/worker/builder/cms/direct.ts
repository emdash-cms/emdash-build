import { jsonSchema, type ToolSet } from "ai";
import { mutationKey, UnsentWriteError, type MutationScope } from "../../build-convergence.js";
import type { SiteSync } from "../../cms-script.js";
import type { Replacing } from "../../tools.js";
import {
	McpToolFailureGuard,
	adaptMcpToolSchema,
	contentMutationFailureKey,
	mcpToolDescription,
	normalizeMcpToolArgs,
	stagedLiveUpdate,
} from "../../mcp-tool-guard.js";
import {
	MUTATING_MCP_TOOLS,
	UncertainCmsWriteError,
	coerceJsonArgs,
	mcpResultJson,
	type CmsClient,
} from "./client.js";
import { blockUpdateMatches } from "./schema-contract.js";
import { runReconciledSchemaWrite } from "./schema-write.js";

export const ALLOWED_MCP_TOOLS: ReadonlySet<string> = new Set([
	"schema_list_collections",
	"schema_get_collection",
	"schema_list_block_types",
	"schema_get_block_type",
	"schema_update_block_type",
	"content_create",
	"content_get",
	"content_update",
	"content_publish",
	"content_unpublish",
	"content_list",
	"content_delete",
	"content_permanent_delete",
	"content_duplicate",
	"search",
	"taxonomy_create",
	"taxonomy_get",
	"taxonomy_create_term",
	"taxonomy_list",
	"taxonomy_list_terms",
	"taxonomy_update_term",
	"taxonomy_delete_term",
	"byline_list",
	"byline_get",
	"byline_create",
	"byline_update",
	"settings_get",
	"settings_update",
	"media_list",
	"menu_list",
	"menu_get",
	"menu_create",
	"menu_update",
	"menu_set_items",
]);

export function prepareMcpModelArgs(name: string, args: unknown, schema: object) {
	if (!args || typeof args !== "object" || Array.isArray(args))
		throw new Error("Expected an object for CMS tool arguments.");
	const coerced = coerceJsonArgs(args as Record<string, unknown>, schema);
	const params = { ...normalizeMcpToolArgs(name, coerced.args).args };
	const { properties } = schema as { properties?: Record<string, unknown> };
	if (properties && Object.hasOwn(properties, "cursor") && !Object.hasOwn(params, "cursor"))
		params.cursor = null;
	if (name === "menu_set_items" && Array.isArray(params.items))
		params.items = params.items.map((item) =>
			item &&
			typeof item === "object" &&
			!Array.isArray(item) &&
			!Object.hasOwn(item, "parentIndex")
				? { ...item, parentIndex: null }
				: item,
		);
	return params;
}

export function buildMcpTools(
	cms: CmsClient,
	failureGuard: McpToolFailureGuard,
	convergence: MutationScope,
	sync: SiteSync,
	log: (text: string) => void,
	{ quiet = false, replacing }: { quiet?: boolean; replacing?: Replacing } = {},
): ToolSet {
	const cmsTools = cms.listTools();
	const mcpToolEntries: ToolSet = {};
	for (const t of cmsTools) {
		if (!ALLOWED_MCP_TOOLS.has(t.name)) continue;
		const mutates = MUTATING_MCP_TOOLS.has(t.name);
		const inputSchema = t.inputSchema ?? { type: "object" };
		const modelInputSchema = adaptMcpToolSchema(t.name, inputSchema);
		mcpToolEntries[t.name] = {
			description: mcpToolDescription(t.name, t.description ?? t.name),
			// AI SDK v6 tools key the schema as `inputSchema`, not `parameters`.
			inputSchema: jsonSchema(modelInputSchema),
			execute: async (
				args: Record<string, unknown>,
				{ abortSignal }: { abortSignal?: AbortSignal },
			) => {
				abortSignal?.throwIfAborted();
				const normalized = normalizeMcpToolArgs(t.name, args);
				if (normalized.repaired) {
					log(`Normalized ${t.name} arguments.`);
				}
				if (failureGuard.isBlocked(t.name, normalized.args)) {
					return {
						success: false,
						error: `${t.name} rejected this exact input twice. Change the input before retrying; the tool remains available for a corrected call.`,
					};
				}
				const key = mutates ? mutationKey(t.name, normalized.args) : undefined;
				const entityFailureKey = contentMutationFailureKey(t.name, normalized.args);
				const executeCall = async () => {
					if (t.name === "content_update") {
						const unsafe = await checkUpdateDraft(cms, normalized.args, abortSignal);
						if (unsafe) {
							if (entityFailureKey && unsafe.recoveryTool) {
								convergence.recordUnresolvedFailure({
									key: entityFailureKey,
									toolName: unsafe.recoveryTool,
									error: unsafe.result.error,
								});
							}
							return unsafe.result;
						}
					}
					if (replacing) await keepOld(cms, t.name, normalized.args, replacing, abortSignal);
					const currentMeta = cms.find(t.name);
					if (!currentMeta) {
						return { success: false, error: `${t.name} is reconnecting. Try again shortly.` };
					}
					if (t.name === "schema_update_block_type") {
						const update = await runReconciledSchemaWrite(cms, sync, {
							call: () => cms.call(currentMeta, normalized.args, abortSignal),
							reconcile: async () => {
								const get = cms.find("schema_get_block_type");
								if (!get) return;
								const reread = await cms.call(get, { slug: normalized.args.slug }, abortSignal);
								return reread.status === "ok" &&
									blockUpdateMatches(mcpResultJson(reread.result), normalized.args)
									? reread.result
									: undefined;
							},
							abortSignal,
							ambiguousCode: /CONFLICT/,
						});
						if (update.success === true) failureGuard.recordSuccess(t.name);
						else
							failureGuard.recordFailure(
								t.name,
								normalized.args,
								String(update.error ?? "Block update failed"),
							);
						return update;
					}
					const outcome = await cms
						.call(currentMeta, normalized.args, abortSignal)
						.catch(async (error: unknown) => {
							if (error instanceof UncertainCmsWriteError) await sync.checkpoint();
							throw error;
						});
					if (outcome.status === "ok") {
						failureGuard.recordSuccess(t.name);
						const result =
							t.name === "content_update"
								? await publishStagedUpdate(cms, log, normalized.args, outcome.result, abortSignal)
								: outcome.result;
						if (entityFailureKey) convergence.resolveUnresolvedFailure(entityFailureKey);
						if (mutates) {
							await sync.refreshPreview();
							await sync.checkpoint();
						}
						return result;
					}
					// Genuine tool error: return it (tagged) so the model can
					// react; the UI marks the tool failed.
					log(`MCP ${t.name} error: ${outcome.text}`);
					const blocked = failureGuard.recordFailure(t.name, normalized.args, outcome.text);
					// With status "published", EmDash saves the draft before publishing it,
					// so a publish-stage failure leaves an entry behind.
					const publishStageFailure =
						t.name === "content_create" &&
						normalized.args.status === "published" &&
						/Cannot publish|PUBLISH_REJECTED|CONTENT_PUBLISH_ERROR/.test(outcome.text);
					const error = publishStageFailure
						? `${outcome.text} The entry may already exist as an unpublished draft. Find it with content_list before retrying, then fix it (for example, give it a slug) and publish it with content_publish rather than creating a duplicate.`
						: t.name === "content_create" && outcome.text.includes("[VALIDATION_ERROR]")
							? `${outcome.text} No content was created. Correct the content_create data and retry content_create; do not use content_update for this missing entry.`
							: outcome.text;
					// Forcing content_create again would duplicate a saved draft.
					if (
						entityFailureKey &&
						t.name === "content_create" &&
						!publishStageFailure &&
						outcome.text.includes("[VALIDATION_ERROR]")
					) {
						convergence.recordUnresolvedFailure({
							key: entityFailureKey,
							toolName: t.name,
							error,
						});
					}
					return {
						...(outcome.result as Record<string, unknown>),
						success: false,
						error: blocked
							? `${error} This exact input is now blocked; change it before retrying.`
							: error,
					};
				};
				return key ? convergence.runMutation(executeCall, { key }) : executeCall();
			},
		};
	}
	if (!quiet) {
		log(`MCP tools: ${Object.keys(mcpToolEntries).length} of ${cmsTools.length}`);
	}
	return mcpToolEntries;
}

/** Whether an update to a live entry can wait in a draft. A new slug does since EmDash 1.8. */
function stagesDraft(args: Record<string, unknown>): boolean {
	return Boolean(args.data || args.slug);
}

async function checkUpdateDraft(
	cms: CmsClient,
	args: Record<string, unknown>,
	abortSignal?: AbortSignal,
): Promise<
	| {
			result: { success: false; error: string };
			recoveryTool?: "content_create" | "content_update";
	  }
	| undefined
> {
	if (args.status !== undefined || !stagesDraft(args)) return;
	const get = cms.find("content_get");
	if (!get || typeof args.collection !== "string" || typeof args.id !== "string") {
		return {
			result: { success: false, error: "Cannot inspect the entry before updating it." },
		};
	}
	const current = await cms.call(
		get,
		{ collection: args.collection, id: args.id, ...(args.locale ? { locale: args.locale } : {}) },
		abortSignal,
	);
	if (current.status === "toolError" && current.text.includes("[NOT_FOUND]")) {
		return {
			result: {
				success: false,
				error: `${args.collection}/${args.id} does not exist. content_update cannot create it; correct and retry content_create instead. No update was made.`,
			},
			recoveryTool: "content_create",
		};
	}
	if (current.status !== "ok") {
		return {
			result: {
				success: false,
				error: `Could not inspect ${args.collection}/${args.id} before updating: ${current.text}. No update was made.`,
			},
		};
	}
	const data = mcpResultJson(current.result) as
		| {
				_rev?: string;
				item?: {
					status?: string;
					draftRevisionId?: string | null;
					liveRevisionId?: string | null;
					scheduledAt?: string | null;
				};
		  }
		| undefined;
	if (!data?.item || typeof data._rev !== "string") {
		return {
			result: {
				success: false,
				error: "Cannot verify the entry's draft state. Read it and retry. No update was made.",
			},
		};
	}
	if (data._rev !== args._rev) {
		return {
			result: {
				success: false,
				error: "The entry changed since it was read. Read it and retry. No update was made.",
			},
		};
	}
	if (data.item.status !== "published") return;
	if (data.item.scheduledAt) {
		return {
			result: {
				success: false,
				error:
					"This entry has a scheduled change. Resolve its schedule before changing the live site.",
			},
		};
	}
	if (
		typeof data.item.draftRevisionId === "string" &&
		data.item.draftRevisionId !== data.item.liveRevisionId
	) {
		return {
			result: {
				success: false,
				error:
					"This entry already has an unpublished draft. Resolve it before changing the live site; no update was made.",
			},
		};
	}
}

/** The tool that shows what a write is about to replace, and the arguments that say where. */
const READS_OLD: Record<string, readonly [tool: string, ...args: string[]]> = {
	content_update: ["content_get", "collection", "id", "locale"],
	content_delete: ["content_get", "collection", "id"],
	menu_update: ["menu_get", "name", "locale"],
	menu_set_items: ["menu_get", "name", "locale"],
	settings_update: ["settings_get"],
	taxonomy_update_term: ["taxonomy_list_terms", "taxonomy", "locale"],
	taxonomy_delete_term: ["taxonomy_list_terms", "taxonomy", "locale"],
	byline_update: ["byline_get", "id"],
};

/** Reports what a write replaces. A read that fails never holds up the write. */
async function keepOld(
	cms: CmsClient,
	name: string,
	args: Record<string, unknown>,
	replacing: Replacing,
	abortSignal?: AbortSignal,
): Promise<void> {
	const [tool = "", ...keys] = READS_OLD[name] ?? [];
	const get = cms.find(tool);
	if (!get) return;
	const where = Object.fromEntries(keys.flatMap((key) => (args[key] ? [[key, args[key]]] : [])));
	const at = [name.split("_")[0], ...Object.values(where)].join("/");
	const read = await cms.call(get, where, abortSignal, 1).catch(() => undefined);
	if (abortSignal?.aborted) throw new UnsentWriteError(abortSignal.reason);
	if (read?.status !== "ok") return replacing(at, "not known");
	const old = mcpResultJson(read.result);
	replacing(at, name === "content_update" ? oldValues(args, old) : old);
}

/** What an entry holds for everything an update is about to set, as the update would write it. */
function oldValues({ data, ...args }: Record<string, unknown>, entry: unknown) {
	const item = (entry as { item?: Record<string, unknown> } | undefined)?.item ?? {};
	const pick = (from: Record<string, unknown>, keys: object) =>
		Object.fromEntries(Object.keys(keys).map((key) => [key, from[key] ?? null]));
	const { collection: _collection, id: _id, _rev, locale: _locale, ...own } = args;
	return {
		...pick(item, own),
		// No CMS tool reads an entry's terms.
		...(own.taxonomies ? { taxonomies: "not known" } : {}),
		...(data ? { data: pick((item.data ?? {}) as Record<string, unknown>, data) } : {}),
	};
}

async function publishStagedUpdate(
	cms: CmsClient,
	log: (text: string) => void,
	args: Record<string, unknown>,
	result: unknown,
	abortSignal?: AbortSignal,
): Promise<unknown> {
	if (args.status !== undefined || typeof args.collection !== "string" || !stagesDraft(args)) {
		return result;
	}
	const staged = stagedLiveUpdate(mcpResultJson(result));
	if (!staged) return result;
	const failed = (reason: string) => {
		log(`Publishing ${args.collection}/${staged.id} after content_update failed: ${reason}`);
		return {
			...(result as Record<string, unknown>),
			success: false,
			changed: true,
			error: `The change was saved, but is not confirmed live: ${reason}. Read the entry before retrying content_publish; it may already be live.`,
		};
	};
	if (staged.scheduled) return failed("the entry has a scheduled change");
	if (abortSignal?.aborted) return failed("the turn was stopped before publishing");
	const publish = cms.find("content_publish");
	if (!publish) return failed("content_publish is not connected");
	let reason: string;
	try {
		const outcome = await cms.call(
			publish,
			{ collection: args.collection, id: staged.id, _rev: staged.rev },
			abortSignal,
		);
		if (outcome.status === "ok") {
			return {
				...(outcome.result as Record<string, unknown>),
				note: "The change was published automatically and is live.",
			};
		}
		reason = outcome.text;
	} catch (error) {
		reason = error instanceof Error ? error.message : String(error);
	}
	return failed(reason);
}
