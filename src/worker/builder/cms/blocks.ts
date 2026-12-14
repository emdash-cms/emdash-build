import { jsonSchema, tool, type ToolSet } from "ai";
import { mutationKey } from "../../build-convergence.js";
import {
	validateBlockRendererContract,
	type BlockContractEvidence,
	type BlockRendererValidationResult,
	type ValidatedBlocksField,
} from "../../block-renderer-validation.js";
import { adaptMcpToolSchema } from "../../mcp-tool-guard.js";
import type { SandboxOps } from "../../sandbox-ops.js";
import { SITE_PATH } from "../../tools.js";
import { mcpResultJson, type CmsClient } from "./client.js";
import {
	blocksFieldUpdateInput,
	blocksFieldUpdateMatches,
	collectionFieldMap,
	extractedBlockType,
	extractedCollection,
	mcpItems,
	recordValue,
} from "./schema-contract.js";
import { runReconciledSchemaWrite } from "./schema-write.js";
import type { CmsToolContext } from "./site.js";

export function buildBlockEvolutionTools({ cms, convergence, sync }: CmsToolContext): ToolSet {
	const getBlockType = cms.find("schema_get_block_type");
	const activateBlockType = cms.find("schema_activate_block_type_version");
	const getCollection = cms.find("schema_get_collection");
	const updateField = cms.find("schema_update_field");
	const result: ToolSet = {};
	const reject = (error: string) => ({
		changed: false as const,
		result: { success: false as const, changed: false as const, error },
	});

	if (getCollection && updateField) {
		result.update_blocks_field = tool({
			description:
				"Safely update an existing blocks field. Validation changes must include the complete " +
				"allowedTypes/minItems/maxItems contract. This tool preserves core-owned retired types and refuses tighter limits.",
			inputSchema: blocksFieldUpdateInput,
			execute: async (args, { abortSignal }) =>
				convergence.runConditionalMutation<Record<string, unknown>>(
					async () => {
						const current = await cms.call(getCollection, { slug: args.collection }, abortSignal);
						const collection =
							current.status === "ok"
								? extractedCollection(mcpResultJson(current.result))
								: undefined;
						const field = collection
							? collectionFieldMap(collection).get(args.fieldSlug)
							: undefined;
						if (!field || field.type !== "blocks") {
							return reject(
								`${args.collection}.${args.fieldSlug} is not an existing blocks field.`,
							);
						}
						const liveValidation = recordValue(field.validation);
						const currentMin =
							typeof liveValidation?.minItems === "number" ? liveValidation.minItems : 0;
						const currentMax =
							typeof liveValidation?.maxItems === "number" ? liveValidation.maxItems : 100;
						if (
							args.validation &&
							(args.validation.minItems > currentMin || args.validation.maxItems < currentMax)
						) {
							return reject(
								"Tightening blocks-field limits requires a separately scoped content migration.",
							);
						}
						if (blocksFieldUpdateMatches(field, args)) {
							return {
								changed: false as const,
								result: { success: true as const, changed: false as const },
							};
						}
						return {
							changed: true as const,
							operation: async () => {
								const { collection: collectionSlug, ...input } = args;
								return runReconciledSchemaWrite(cms, sync, {
									call: () =>
										cms.call(updateField, { collection: collectionSlug, ...input }, abortSignal),
									reconcile: async () => {
										const reread = await cms.call(
											getCollection,
											{ slug: collectionSlug },
											abortSignal,
										);
										const after =
											reread.status === "ok"
												? extractedCollection(mcpResultJson(reread.result))
												: undefined;
										const updated = after
											? collectionFieldMap(after).get(args.fieldSlug)
											: undefined;
										return updated && blocksFieldUpdateMatches(updated, args) ? updated : undefined;
									},
									abortSignal,
									ambiguousCode: /CONFLICT|FIELD_EXISTS/,
									reconcileOnSuccess: true,
								});
							},
						};
					},
					{ key: mutationKey("update_blocks_field", args) },
				),
		});
	}

	if (getBlockType && activateBlockType) {
		result.schema_activate_block_type_version = {
			description:
				"Activate a retained block version only after validate_site proves exhaustive renderers for " +
				"the current schema. The result reports the bounded entries that still require explicit migration.",
			inputSchema: jsonSchema(
				adaptMcpToolSchema("schema_activate_block_type_version", activateBlockType.inputSchema),
			),
			execute: async (
				args: Record<string, unknown>,
				{ abortSignal }: { abortSignal?: AbortSignal },
			) =>
				convergence.runConditionalMutation<Record<string, unknown>>(
					async () => {
						const validation = convergence.currentValidation<{
							blockRendererValidation?: BlockRendererValidationResult;
						}>();
						const evidence = validation?.blockRendererValidation?.success
							? validation.blockRendererValidation.evidence
							: undefined;
						const slug = typeof args.slug === "string" ? args.slug : "";
						const targetVersion = typeof args.version === "number" ? args.version : 0;
						const validatedFields = evidence?.fields.filter((field) =>
							field.types.some(
								(type) => type.slug === slug && type.versions.includes(targetVersion),
							),
						);
						if (!evidence || !validatedFields?.length) {
							return reject(
								"Run validate_site with exhaustive current block renderers before activation.",
							);
						}
						const current = await cms.call(getBlockType, { slug }, abortSignal);
						const item =
							current.status === "ok"
								? extractedBlockType(mcpResultJson(current.result))
								: undefined;
						const versions = Array.isArray(item?.versions) ? item.versions.map(recordValue) : [];
						const active = versions.find((version) => version?.version === item?.currentVersion);
						const target = versions.find((version) => version?.version === targetVersion);
						if (
							!item ||
							!active ||
							!target ||
							(Array.isArray(target.unsupportedTypes) && target.unsupportedTypes.length > 0) ||
							active.fingerprint !== args.expectedFingerprint
						) {
							return reject(
								"The target version or active fingerprint no longer matches the activation request.",
							);
						}
						const live = await loadLiveBlockEvidence(cms, abortSignal);
						if (live.issues.length > 0) return reject(live.issues.join(" "));
						const liveFields = live.evidence.fields.filter((field) =>
							field.types.some((type) => type.slug === slug),
						);
						const validatedFingerprints = new Map(
							validatedFields.map((field) => [
								`${field.collection}.${field.field}`,
								field.fingerprint,
							]),
						);
						if (
							liveFields.length !== validatedFingerprints.size ||
							liveFields.some(
								(field) =>
									validatedFingerprints.get(`${field.collection}.${field.field}`) !==
									field.fingerprint,
							)
						) {
							return reject("The live blocks fields changed after validation.");
						}
						const discovery = await discoverAffectedBlockEntries(
							cms,
							slug,
							targetVersion,
							liveFields,
							abortSignal,
						);
						if (!discovery.success || discovery.incomplete || discovery.entries.length > 20) {
							return {
								changed: false as const,
								result: {
									success: false as const,
									changed: false as const,
									error:
										discovery.error ??
										"Activation needs a separately scoped migration because discovery exceeded 200 scanned or 20 affected entries.",
								},
							};
						}
						if (item.currentVersion === targetVersion) {
							return {
								changed: false as const,
								result: {
									success: true as const,
									changed: false as const,
									alreadyActive: true,
									affectedEntries: discovery.entries,
								},
							};
						}
						return {
							changed: true as const,
							operation: async () => {
								const activation = await runReconciledSchemaWrite(cms, sync, {
									call: () => cms.call(activateBlockType, args, abortSignal),
									reconcile: async () => {
										const reread = await cms.call(getBlockType, { slug }, abortSignal);
										return reread.status === "ok" &&
											extractedBlockType(mcpResultJson(reread.result))?.currentVersion ===
												targetVersion
											? reread.result
											: undefined;
									},
									abortSignal,
									ambiguousCode: /CONFLICT/,
								});
								if (activation.success !== true) return activation;
								const remaining = await discoverAffectedBlockEntries(
									cms,
									slug,
									targetVersion,
									liveFields,
									abortSignal,
								);
								return {
									...activation,
									affectedEntries: discovery.entries,
									remainingEntries: remaining.success ? remaining.entries : discovery.entries,
									remainingIncomplete: !remaining.success || remaining.incomplete,
									migrationComplete:
										remaining.success && !remaining.incomplete && remaining.entries.length === 0,
								};
							},
						};
					},
					{ key: mutationKey("schema_activate_block_type_version", args) },
				),
		};
	}
	return result;
}

async function discoverAffectedBlockEntries(
	cms: CmsClient,
	slug: string,
	targetVersion: number,
	fields: ValidatedBlocksField[],
	abortSignal?: AbortSignal,
): Promise<{
	success: boolean;
	incomplete: boolean;
	entries: Array<{ collection: string; id: string; fields: string[] }>;
	error?: string;
}> {
	const list = cms.find("content_list");
	const get = cms.find("content_get");
	if (!list || !get)
		return {
			success: false,
			incomplete: true,
			entries: [],
			error: "Content inspection tools are unavailable.",
		};
	const byCollection = new Map<string, string[]>();
	for (const field of fields) {
		const names = byCollection.get(field.collection) ?? [];
		if (!names.includes(field.field)) names.push(field.field);
		byCollection.set(field.collection, names);
	}
	let scanned = 0;
	const entries: Array<{ collection: string; id: string; fields: string[] }> = [];
	for (const [collection, fieldNames] of byCollection) {
		let cursor: string | undefined;
		do {
			if (scanned >= 200) return { success: true, incomplete: true, entries };
			const listed = await cms.call(
				list,
				{
					collection,
					limit: Math.min(100, 200 - scanned),
					orderBy: "createdAt",
					order: "asc",
					...(cursor ? { cursor } : {}),
				},
				abortSignal,
			);
			if (listed.status !== "ok")
				return {
					success: false,
					incomplete: true,
					entries,
					error: `Could not scan ${collection}.`,
				};
			const page = recordValue(mcpResultJson(listed.result));
			for (const item of mcpItems(page)) {
				const id = typeof item.id === "string" ? item.id : undefined;
				if (!id)
					return {
						success: false,
						incomplete: true,
						entries,
						error: `${collection} returned an entry without an id.`,
					};
				scanned += 1;
				const read = await cms.call(get, { collection, id }, abortSignal);
				const payload = read.status === "ok" ? recordValue(mcpResultJson(read.result)) : undefined;
				const data = recordValue(recordValue(payload?.item)?.data);
				if (!data)
					return {
						success: false,
						incomplete: true,
						entries,
						error: `Could not inspect ${collection}/${id}.`,
					};
				const affectedFields = fieldNames.filter(
					(field) =>
						Array.isArray(data[field]) &&
						(data[field] as unknown[]).some((value) => {
							const block = recordValue(value);
							return block?._type === slug && block._version !== targetVersion;
						}),
				);
				if (affectedFields.length > 0) entries.push({ collection, id, fields: affectedFields });
				if (entries.length > 20) return { success: true, incomplete: false, entries };
			}
			cursor = typeof page?.nextCursor === "string" ? page.nextCursor : undefined;
		} while (cursor);
	}
	return { success: true, incomplete: false, entries };
}

async function loadLiveBlockEvidence(
	cms: CmsClient,
	abortSignal?: AbortSignal,
): Promise<{ evidence: BlockContractEvidence; issues: string[] }> {
	const listCollections = cms.find("schema_list_collections");
	const getCollection = cms.find("schema_get_collection");
	const evidence: BlockContractEvidence = { fields: [] };
	const issues: string[] = [];
	if (!listCollections || !getCollection) {
		return { evidence, issues: ["Collection schema tools are unavailable."] };
	}
	const listed = await cms.call(listCollections, {}, abortSignal);
	if (listed.status !== "ok")
		return {
			evidence,
			issues: ["Could not list collections for block validation."],
		};
	for (const summary of mcpItems(mcpResultJson(listed.result))) {
		if (typeof summary.slug !== "string") continue;
		const read = await cms.call(getCollection, { slug: summary.slug }, abortSignal);
		const collection =
			read.status === "ok" ? extractedCollection(mcpResultJson(read.result)) : undefined;
		if (!collection) {
			issues.push(`Could not inspect collection ${summary.slug}.`);
			continue;
		}
		for (const field of collectionFieldMap(collection).values()) {
			if (field.type !== "blocks") continue;
			const validation = recordValue(field.validation);
			const allowedTypes = Array.isArray(validation?.allowedTypes)
				? validation.allowedTypes.filter((value): value is string => typeof value === "string")
				: [];
			const retiredTypes = Array.isArray(validation?.retiredTypes)
				? validation.retiredTypes.filter((value): value is string => typeof value === "string")
				: [];
			const referenced = [...new Set([...allowedTypes, ...retiredTypes])];
			const returnedTypes = Array.isArray(field.blockTypes)
				? field.blockTypes.map(recordValue)
				: [];
			const types = referenced.flatMap((slug) => {
				const item = returnedTypes.find((type) => type?.slug === slug);
				const versions = Array.isArray(item?.versions) ? item.versions.map(recordValue) : [];
				const active = versions.find((version) => version?.version === item?.currentVersion);
				if (
					!item ||
					!active ||
					versions.some(
						(version) =>
							Array.isArray(version?.unsupportedTypes) && version.unsupportedTypes.length > 0,
					)
				) {
					issues.push(
						`${summary.slug}.${String(field.slug)} references unavailable or unsupported block type ${slug}.`,
					);
					return [];
				}
				return [
					{
						slug,
						currentVersion: item.currentVersion as number,
						versions: versions
							.map((version) => version!.version)
							.filter((version): version is number => typeof version === "number"),
					},
				];
			});
			if (typeof field.slug !== "string" || typeof field.blockTypeFingerprint !== "string") {
				issues.push(`${summary.slug}.${String(field.slug)} has incomplete block schema evidence.`);
				continue;
			}
			evidence.fields.push({
				collection: summary.slug,
				field: field.slug,
				fingerprint: field.blockTypeFingerprint,
				allowedTypes,
				retiredTypes,
				types,
			});
		}
	}
	return { evidence, issues };
}

export async function validateLiveBlockContracts(
	cms: CmsClient,
	sandbox: SandboxOps,
	abortSignal?: AbortSignal,
): Promise<BlockRendererValidationResult> {
	const { evidence, issues } = await loadLiveBlockEvidence(cms, abortSignal);
	if (issues.length > 0) return { success: false, evidence, issues };
	return validateBlockRendererContract(evidence, {
		listAstroFiles: async () => {
			const listedFiles = await sandbox.listFiles(`${SITE_PATH}/src`, { recursive: true });
			if (!listedFiles.success) return [];
			return listedFiles.files
				.filter((file) => file.type === "file" && file.absolutePath.endsWith(".astro"))
				.map((file) => ({
					path: file.absolutePath.slice(`${SITE_PATH}/`.length),
					size: file.size,
				}));
		},
		read: async (path) => {
			const file = await sandbox.readFile(`${SITE_PATH}/${path}`, { encoding: "utf-8" });
			return file.success ? file.content : undefined;
		},
	});
}
