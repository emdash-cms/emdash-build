import { tool } from "ai";
import { mutationKey } from "../../build-convergence.js";
import { refreshLiveTypes, typeDeclarationsForModel } from "../../tools.js";
import { mcpResultJson, type CmsTool } from "./client.js";
import {
	blocksFieldMatches,
	collectionFieldMap,
	extractedCollection,
	inspectBlockType,
	schemaPlanInput,
} from "./schema-contract.js";
import type { CmsToolContext, RunSandboxRead } from "./site.js";

export function buildSchemaPlanTool({
	cms,
	convergence,
	sync,
	statusLine,
	runSandboxRead,
}: CmsToolContext & { runSandboxRead: RunSandboxRead }) {
	const getCollection = cms.find("schema_get_collection");
	const createCollection = cms.find("schema_create_collection");
	const createField = cms.find("schema_create_field");
	const updateCollection = cms.find("schema_update_collection");
	const getBlockType = cms.find("schema_get_block_type");
	const createBlockType = cms.find("schema_create_block_type");

	return {
		apply_schema_plan: tool({
			description:
				"Create the site's EmDash block types, collections, and fields in one idempotent pass. " +
				"Block types are resolved before any blocks field references them. Existing ordinary " +
				"fields are left intact; existing block types and blocks fields must exactly match. Give each " +
				"collection with detail pages a urlPattern matching its route. Collection fields cannot use " +
				"repeater because the current schema MCP does not expose it; model ordered structured values " +
				"such as a project gallery as a subject-specific block type plus a blocks field. Repeater is " +
				"valid only inside blockTypes[].fields. The plan is " +
				"checkpointed once at the end. A successful plan regenerates emdash-env.d.ts and returns its " +
				"declarations in `types`; use those names directly rather than calling refresh_types or reading the file.",
			inputSchema: schemaPlanInput,
			execute: async ({ blockTypes = [], collections = [] }, { abortSignal }) => {
				const hasBlocksFields = collections.some((collection) =>
					collection.fields.some((field) => field.type === "blocks"),
				);
				const missing = [
					...(blockTypes.length > 0 || hasBlocksFields
						? [
								!getBlockType && "schema_get_block_type",
								blockTypes.length > 0 && !createBlockType && "schema_create_block_type",
							]
						: []),
					...(collections.length > 0
						? [
								!getCollection && "schema_get_collection",
								!createCollection && "schema_create_collection",
								!createField && "schema_create_field",
							]
						: []),
					...(collections.some((collection) => collection.urlPattern !== undefined)
						? [!updateCollection && "schema_update_collection"]
						: []),
				].filter((name): name is string => typeof name === "string");
				if (missing.length > 0) {
					return {
						success: false as const,
						changed: false as const,
						error: `This project cannot apply the requested schema plan because ${missing.join(
							", ",
						)} ${missing.length === 1 ? "is" : "are"} unavailable. No schema changes were made.`,
					};
				}
				const progress = statusLine();
				return convergence
					.runMutation(
						async () => {
							let createdBlockTypes = 0;
							let skippedBlockTypes = 0;
							let createdCollections = 0;
							let createdFields = 0;
							let skippedFields = 0;
							let createdBlockFields = 0;
							let skippedBlockFields = 0;
							let updatedUrlPatterns = 0;
							const notes: string[] = [];
							let mutationDispatched = false;
							let ambiguousCommit = false;
							let checkpointed = false;
							const failureText = (outcome: { status: string; text?: string }) =>
								outcome.text ?? "the EmDash MCP connection did not stabilize";
							const counters = () => ({
								createdBlockTypes,
								skippedBlockTypes,
								createdCollections,
								createdFields,
								skippedFields,
								createdBlockFields,
								skippedBlockFields,
								updatedUrlPatterns,
							});
							const confirmedChanged = () =>
								createdBlockTypes > 0 ||
								createdCollections > 0 ||
								createdFields > 0 ||
								updatedUrlPatterns > 0;
							const checkpointChanges = async () => {
								if (checkpointed) return;
								if (updatedUrlPatterns > 0) {
									// Menus render entry links from the pattern.
									await sync.refreshPreview();
								}
								if (confirmedChanged() || mutationDispatched || ambiguousCommit) {
									await sync.checkpoint();
								}
								checkpointed = true;
							};
							const fail = async (error: string) => {
								await checkpointChanges();
								return {
									success: false as const,
									changed: confirmedChanged() || ambiguousCommit,
									error,
									...counters(),
								};
							};
							const stopIfAborted = async () => {
								if (!abortSignal?.aborted) return;
								await checkpointChanges();
								abortSignal.throwIfAborted();
							};
							const callSchema = async (
								endpoint: CmsTool,
								args: Record<string, unknown>,
								reconcileWrite = false,
							) => {
								try {
									return await cms.call(endpoint, args, abortSignal);
								} catch (error) {
									if (abortSignal?.aborted) {
										await checkpointChanges();
										abortSignal.throwIfAborted();
									}
									if (reconcileWrite) {
										return {
											status: "thrown" as const,
											text: error instanceof Error ? error.message : String(error),
											error,
										};
									}
									await checkpointChanges();
									throw error;
								}
							};

							const resolvedBlockTypes = new Set<string>();
							for (const [index, blockType] of blockTypes.entries()) {
								await stopIfAborted();
								progress.set(
									`Block type ${blockType.label}${blockTypes.length > 1 ? ` (${index + 1}/${blockTypes.length})` : ""}...`,
								);
								const existing = await callSchema(getBlockType!, { slug: blockType.slug });
								if (existing.status === "ok") {
									const inspected = inspectBlockType(mcpResultJson(existing.result), blockType);
									if (!inspected.ok) {
										return fail(
											`Block type ${blockType.slug} already exists but ${inspected.reason}. Use the renderer-aware block update workflow instead.`,
										);
									}
									for (const slug of inspected.urlFields) {
										notes.push(
											`${blockType.slug}.${slug} is still a url field, which takes only absolute URLs. Store absolute URLs in it, or change it with schema_update_block_type to store a path such as "/events".`,
										);
									}
									skippedBlockTypes += 1;
									resolvedBlockTypes.add(blockType.slug);
									continue;
								}
								if (
									existing.status !== "toolError" ||
									!/BLOCK_TYPE_NOT_FOUND|not found/i.test(existing.text)
								) {
									return fail(
										`Could not inspect block type ${blockType.slug}: ${failureText(existing)}`,
									);
								}

								mutationDispatched = true;
								const created = await callSchema(createBlockType!, blockType, true);
								mutationDispatched = false;
								if (created.status === "ok") {
									createdBlockTypes += 1;
									resolvedBlockTypes.add(blockType.slug);
									continue;
								}
								ambiguousCommit =
									created.status === "thrown" ||
									(created.status === "toolError" && /BLOCK_TYPE_EXISTS/i.test(created.text));
								await stopIfAborted();
								const reread = await callSchema(getBlockType!, { slug: blockType.slug });
								if (
									reread.status === "ok" &&
									inspectBlockType(mcpResultJson(reread.result), blockType).ok
								) {
									if (created.status === "thrown") cms.confirmWrite(created.error);
									ambiguousCommit = false;
									createdBlockTypes += 1;
									resolvedBlockTypes.add(blockType.slug);
									continue;
								}
								return fail(
									`Could not create block type ${blockType.slug}: ${failureText(created)}. A reread did not confirm the requested definition.`,
								);
							}

							for (const collection of collections) {
								for (const field of collection.fields) {
									if (field.type !== "blocks") continue;
									for (const slug of field.validation.allowedTypes) {
										if (resolvedBlockTypes.has(slug)) continue;
										await stopIfAborted();
										const referenced = await callSchema(getBlockType!, { slug });
										if (referenced.status !== "ok") {
											return fail(
												`Blocks field ${collection.slug}.${field.slug} references unavailable block type ${slug}: ${failureText(referenced)}`,
											);
										}
										const inspected = inspectBlockType(mcpResultJson(referenced.result));
										if (!inspected.ok) {
											return fail(
												`Blocks field ${collection.slug}.${field.slug} cannot use ${slug}: ${inspected.reason}.`,
											);
										}
										resolvedBlockTypes.add(slug);
									}
								}
							}

							for (const [index, collection] of collections.entries()) {
								await stopIfAborted();
								const place = collections.length > 1 ? ` (${index + 1}/${collections.length})` : "";
								progress.set(`${collection.label}${place}...`);
								const existing = await callSchema(getCollection!, { slug: collection.slug });
								let existingFields = new Map<string, Record<string, unknown>>();
								let currentPattern: unknown;
								if (existing.status === "ok") {
									const current = extractedCollection(mcpResultJson(existing.result));
									if (!current) {
										return fail(
											`Could not inspect collection ${collection.slug}: response was incomplete`,
										);
									}
									existingFields = collectionFieldMap(current);
									currentPattern = current.urlPattern;
								} else if (
									existing.status === "toolError" &&
									/NOT_FOUND|not found/i.test(existing.text)
								) {
									// schema_create_collection has no urlPattern; it is set below.
									const { fields, urlPattern, ...collectionInput } = collection;
									mutationDispatched = true;
									const created = await callSchema(createCollection!, collectionInput);
									if (created.status !== "ok") {
										mutationDispatched = false;
										return fail(
											`Could not create collection ${collection.slug}: ${failureText(created)}`,
										);
									}
									mutationDispatched = false;
									createdCollections += 1;
								} else {
									return fail(
										`Could not inspect collection ${collection.slug}: ${failureText(existing)}`,
									);
								}

								if (
									collection.urlPattern !== undefined &&
									collection.urlPattern !== currentPattern
								) {
									await stopIfAborted();
									mutationDispatched = true;
									const updated = await callSchema(updateCollection!, {
										slug: collection.slug,
										urlPattern: collection.urlPattern,
									});
									if (updated.status !== "ok") {
										mutationDispatched = false;
										return fail(
											`Could not set the URL pattern for ${collection.slug}: ${failureText(updated)}`,
										);
									}
									mutationDispatched = false;
									updatedUrlPatterns += 1;
								}

								for (const [fieldIndex, field] of collection.fields.entries()) {
									await stopIfAborted();
									const existingField = existingFields.get(field.slug);
									if (existingField) {
										if (field.type === "blocks" && !blocksFieldMatches(existingField, field)) {
											return fail(
												`Blocks field ${collection.slug}.${field.slug} already exists with a different contract. Inspect it and use update_blocks_field instead.`,
											);
										}
										skippedFields += 1;
										if (field.type === "blocks") skippedBlockFields += 1;
										continue;
									}
									progress.set(
										`${collection.label}${place}: field ${fieldIndex + 1} of ${collection.fields.length}...`,
									);
									mutationDispatched = true;
									const created = await callSchema(
										createField!,
										{ collection: collection.slug, ...field },
										field.type === "blocks",
									);
									mutationDispatched = false;
									if (created.status === "ok") {
										createdFields += 1;
										if (field.type === "blocks") createdBlockFields += 1;
										existingFields.set(field.slug, field);
										continue;
									}
									if (field.type === "blocks") {
										ambiguousCommit =
											created.status === "thrown" ||
											(created.status === "toolError" && /FIELD_EXISTS/i.test(created.text));
										await stopIfAborted();
										const reread = await callSchema(getCollection!, { slug: collection.slug });
										const rereadCollection =
											reread.status === "ok"
												? extractedCollection(mcpResultJson(reread.result))
												: undefined;
										const rereadField = rereadCollection
											? collectionFieldMap(rereadCollection).get(field.slug)
											: undefined;
										if (rereadField && blocksFieldMatches(rereadField, field)) {
											if (created.status === "thrown") cms.confirmWrite(created.error);
											ambiguousCommit = false;
											createdFields += 1;
											createdBlockFields += 1;
											existingFields.set(field.slug, rereadField);
											continue;
										}
									}
									return fail(
										`Could not create ${collection.slug}.${field.slug}: ${failureText(created)}${
											field.type === "blocks"
												? ". A reread did not confirm the requested blocks field."
												: ""
										}`,
									);
								}
							}
							progress.set("Generating types...");
							let types: Awaited<ReturnType<typeof regenerateSiteTypes>>;
							try {
								types = await regenerateSiteTypes(runSandboxRead, abortSignal);
							} finally {
								// A Stop here must not strand the schema changes outside the snapshot.
								await checkpointChanges();
							}
							return {
								success: true as const,
								changed: confirmedChanged(),
								...counters(),
								...(notes.length > 0 ? { notes } : {}),
								types,
							};
						},
						{ key: mutationKey("apply_schema_plan", { blockTypes, collections }) },
					)
					.finally(() => progress.clear());
			},
		}),
	};
}

/**
 * Regenerate emdash-env.d.ts after a schema change and return what the model
 * needs from it. Never throws: a failed refresh leaves the schema change in
 * place and tells the model to run refresh_types.
 */
export async function regenerateSiteTypes(
	runSandboxRead: RunSandboxRead,
	abortSignal?: AbortSignal,
): Promise<
	| ({ success: true; file: string } & ReturnType<typeof typeDeclarationsForModel>)
	| { success: true; file: string; note: string }
	| { success: false; error: string }
> {
	try {
		const result = await runSandboxRead(
			(sandbox) => refreshLiveTypes(sandbox, abortSignal),
			abortSignal,
		);
		abortSignal?.throwIfAborted();
		if (result.success && result.declarations) {
			return {
				success: true,
				file: result.generatedFile ?? "emdash-env.d.ts",
				...typeDeclarationsForModel(result.declarations),
			};
		}
		if (result.success) {
			// The legacy CLI writes the types without returning them.
			const file = result.generatedFile ?? "emdash-env.d.ts";
			return { success: true, file, note: `Read ${file} for the generated names.` };
		}
		return {
			success: false,
			error: `Types were not regenerated (${(result.stderr || result.stdout || "no declarations returned").slice(0, 300)}). Call refresh_types before writing typed code.`,
		};
	} catch (error) {
		abortSignal?.throwIfAborted();
		return {
			success: false,
			error: `Types were not regenerated (${error instanceof Error ? error.message : String(error)}). Call refresh_types before writing typed code.`,
		};
	}
}
