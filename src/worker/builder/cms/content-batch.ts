import { generateText, tool, type LanguageModel } from "ai";
import { z } from "zod";
import { mutationKey } from "../../build-convergence.js";
import { batchEntryCreateArgs, reserveBatchSlugs } from "../../mcp-tool-guard.js";
import { builderProviderOptions, BUILDER_REASONING_EFFORT } from "../../model.js";
import { mapLimit } from "../../tools.js";
import type { TurnMetrics } from "../../turn-metrics.js";
import { UncertainCmsWriteError, mcpResultJson, type CmsClient } from "./client.js";
import { recordValue } from "./schema-contract.js";
import type { CmsToolContext } from "./site.js";

/**
 * Entry bodies are independent model calls with no tools, so they draft in
 * parallel; publishing them through the dev server stays serial.
 */
const ENTRY_BODY_CONCURRENCY = 6;
/** Reasoning counts against the limit, so leave room for it on top of 3-6 paragraphs. */
const ENTRY_BODY_MAX_OUTPUT_TOKENS = 4096;

/** True for retryable Workers AI errors (capacity/rate limits, transient unavailability). */
function isTransientAiError(message: string): boolean {
	return /capacity temporarily exceeded|\b3040\b|rate.?limit|too many requests|\b429\b|overloaded|temporarily unavailable|no healthy|please try again/i.test(
		message,
	);
}

/**
 * Best-effort extraction of the created item's id from a content_create MCP
 * result (the payload is JSON text, and the envelope shape varies:
 * `{ item }`, `{ data: { item } }`, or a bare id). Only used for the batch
 * result summary, so a miss is non-fatal.
 */
function extractContentId(result: unknown): string | undefined {
	const parsed = mcpResultJson(result) as
		| {
				id?: string;
				item?: { id?: string };
				data?: { id?: string; item?: { id?: string } };
		  }
		| undefined;
	return parsed?.item?.id ?? parsed?.data?.item?.id ?? parsed?.id ?? parsed?.data?.id;
}

/**
 * Collect the field slugs from a `schema_get_collection` MCP result. The
 * envelope shape varies (`{ fields }`, `{ item: { fields } }`,
 * `{ data: { fields } }`, ...), so probe the likely roots. Used to filter a
 * batch entry's data down to real schema fields.
 */
function collectFieldSlugs(parsed: unknown): Set<string> {
	const slugs = new Set<string>();
	const top = recordValue(parsed);
	const data = recordValue(top?.data);
	const roots = [top, top?.item, data, data?.item, top?.collection, data?.collection];
	for (const root of roots) {
		const fields = recordValue(root)?.fields;
		if (!Array.isArray(fields)) continue;
		for (const f of fields) {
			const field = recordValue(f);
			const slug = field?.slug ?? field?.name;
			if (typeof slug === "string") slugs.add(slug);
		}
	}
	return slugs;
}

export async function fetchCollectionFieldSlugs(
	cms: CmsClient,
	collection: string,
	abortSignal?: AbortSignal,
): Promise<Set<string> | null> {
	const meta = cms.find("schema_get_collection");
	if (!meta) return null;
	try {
		const outcome = await cms.call(meta, { slug: collection }, abortSignal);
		if (outcome.status !== "ok") return null;
		const slugs = collectFieldSlugs(mcpResultJson(outcome.result));
		return slugs.size > 0 ? slugs : null;
	} catch {
		return null;
	}
}

/**
 * Fan-out content creation tool (prototype).
 *
 * The wall-clock cost of seeding a set of entries is dominated by the model
 * writing each body serially, not by the D1 writes. This tool splits those:
 * the coordinator supplies a short brief per entry, and we generate every
 * body CONCURRENTLY with tool-less `generateText` calls (no shared state, no
 * dev-server contact -- so they parallelize safely), then create + publish
 * the entries SERIALLY (writes go through the single fragile dev server,
 * where the win is already banked). Bodies are sent as markdown: the EmDash
 * MCP write path converts markdown strings to Portable Text for
 * `portableText` fields, so we don't structure them ourselves.
 *
 * The generated body text never passes back through the coordinator's
 * context: the coordinator only sends short titles/briefs/metadata in and
 * gets a short result summary out.
 */
export function buildContentBatchTool({
	cms,
	convergence,
	sync,
	statusLine,
	metrics,
	log,
	createEntryBodyModel,
}: CmsToolContext & { metrics?: TurnMetrics; createEntryBodyModel: () => LanguageModel }) {
	const genModel = createEntryBodyModel();
	return {
		create_entries_batch: tool({
			description: [
				"Create MANY content entries of one collection at once, generating each entry's long",
				"body text in PARALLEL. Prefer this over many separate content_create calls whenever you",
				"are seeding multiple entries of the same collection (several blog posts, portfolio",
				"projects, etc.). You give a short brief per entry and the body prose is written for you;",
				"entries are created AND published. Inspect the collection with schema_get_collection first, unless you created it with apply_schema_plan in this turn.",
				"Put ONLY real schema fields (excerpt, image fieldValue from upload_media, date, etc.) in",
				"each entry's `fields` -- unknown fields are dropped. Credit authors via the per-entry",
				"`bylines` (byline ids from byline_create), NOT in `fields`. Upload images first.",
			].join(" "),
			inputSchema: z.object({
				collection: z.string().describe("Collection slug, e.g. 'posts' or 'projects'"),
				bodyField: z
					.string()
					.describe(
						"The collection's Portable Text body field name (from schema_get_collection), e.g. 'body' or 'content'",
					),
				voice: z
					.string()
					.describe(
						"Shared tone/voice/context applied to EVERY entry: who the site is for, the brand personality, any constraints.",
					),
				entries: z
					.array(
						z.object({
							title: z
								.string()
								.describe(
									"The entry title. Saved to the `title` field when the collection has one; the slug is derived from it when omitted.",
								),
							brief: z
								.string()
								.describe(
									"1-3 sentences on what THIS entry should cover. The body is written from this.",
								),
							slug: z
								.string()
								.optional()
								.describe("URL slug (auto-generated from the title if omitted)"),
							bylines: z
								.array(
									z.object({
										bylineId: z.string().describe("Byline id from byline_create / byline_list"),
										roleLabel: z.string().optional().describe("Optional role, e.g. 'Author'"),
									}),
								)
								.optional()
								.describe(
									"Authors to credit (the first is primary). Passed to content_create's top-level bylines param -- do NOT put bylines in `fields`.",
								),
							fields: z
								.record(z.string(), z.unknown())
								.optional()
								.describe(
									"Only REAL schema fields for this collection (from schema_get_collection): excerpt, image fieldValue (from upload_media), date, etc. Do NOT put the body, bylines, or taxonomy terms here. Keys that aren't in the schema are dropped.",
								),
						}),
					)
					.min(1)
					.describe("All entries to create"),
			}),
			execute: async (
				{
					collection,
					bodyField,
					voice,
					entries,
				}: {
					collection: string;
					bodyField: string;
					voice: string;
					entries: Array<{
						title: string;
						brief: string;
						slug?: string;
						bylines?: Array<{ bylineId: string; roleLabel?: string }>;
						fields?: Record<string, unknown>;
					}>;
				},
				{ abortSignal }: { abortSignal?: AbortSignal },
			) => {
				abortSignal?.throwIfAborted();
				const meta = cms.find("content_create");
				if (!meta) {
					return {
						success: false as const,
						changed: false as const,
						error: "content_create is not available (CMS not connected).",
					};
				}
				const batchKey = mutationKey("create_entries_batch", {
					collection,
					bodyField,
					voice,
					entries,
				});
				const cachedBatch = await convergence.reusedMutationResultQueued<unknown>(batchKey);
				if (cachedBatch.hit) return cachedBatch.value;
				abortSignal?.throwIfAborted();
				// Learn the collection's real fields so we can drop keys the
				// model invented/misplaced (bylines, category, tag) before they
				// fail content_create. Null = couldn't read schema; don't filter.
				const validFields = await fetchCollectionFieldSlugs(cms, collection, abortSignal);
				abortSignal?.throwIfAborted();
				const { usedSlugs, duplicate } = reserveBatchSlugs(entries);
				if (duplicate) {
					return {
						success: false as const,
						changed: false as const,
						error: `Duplicate explicit slug "${duplicate}" in the batch. Choose unique slugs.`,
					};
				}

				// 1. Generate every body concurrently -- the slow part, and it
				//    parallelizes cleanly (no tools, no shared state). Bounded
				//    so we don't open an unbounded number of model calls. Retry
				//    once on an empty result (the model occasionally returns
				//    nothing) before giving up on that entry.
				const drafting = statusLine();
				const publishing = statusLine();
				let draftedCount = 0;
				drafting.set(`Drafting (0/${entries.length})...`);
				log(`Generating ${entries.length} entry bodies in parallel...`);
				const generateBody = async (entry: {
					title: string;
					brief: string;
				}): Promise<{ body: string } | { body: null; error: string }> => {
					const MAX = 4;
					let problem = "empty body generated";
					for (let attempt = 0; attempt < MAX; attempt++) {
						abortSignal?.throwIfAborted();
						try {
							const { text, usage, finishReason } = await generateText({
								model: genModel,
								abortSignal,
								instructions: [
									"You write the BODY of a single web content entry, in markdown.",
									voice,
									"Rules: 3-6 substantive paragraphs of real, specific writing, separated by blank",
									"lines. Use ## and ### for section headings where they help. Do NOT repeat the title as a heading. No",
									"frontmatter, no title line, no preamble such as 'Here is'. Output only the body markdown.",
								].join("\n"),
								prompt: `Title: ${entry.title}\n\nWrite about: ${entry.brief}`,
								maxOutputTokens: ENTRY_BODY_MAX_OUTPUT_TOKENS,
								providerOptions: builderProviderOptions(BUILDER_REASONING_EFFORT.entryBody, {
									reasoningSummary: false,
								}),
							});
							metrics?.addSubcall(usage);
							// A body cut off at the token limit would publish half an article.
							if (finishReason === "length") {
								problem = "body generation was cut off at the length limit";
								continue;
							}
							const body = text.trim();
							if (body.length > 0) return { body };
							problem = "empty body generated";
						} catch (err) {
							abortSignal?.throwIfAborted();
							// Retry capacity/rate errors with backoff; rethrow the rest.
							const msg = err instanceof Error ? err.message : String(err);
							if (attempt < MAX - 1 && isTransientAiError(msg)) {
								await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
								continue;
							}
							throw err;
						}
					}
					return { body: null, error: problem };
				};
				const drafted = await mapLimit(entries, ENTRY_BODY_CONCURRENCY, async (entry) => {
					abortSignal?.throwIfAborted();
					try {
						const generated = await generateBody(entry);
						return {
							entry,
							body: generated.body,
							error: generated.body === null ? generated.error : undefined,
						};
					} catch (err) {
						return {
							entry,
							body: null as string | null,
							error: err instanceof Error ? err.message : String(err),
						};
					} finally {
						drafting.set(`Drafting (${++draftedCount}/${entries.length})...`);
					}
				}).catch((error: unknown) => {
					drafting.clear();
					throw error;
				});
				if (abortSignal?.aborted) {
					drafting.clear();
					abortSignal.throwIfAborted();
				}

				// 2. Create + publish serially. Writes go through the single
				//    dev server + D1, which the codebase repeatedly shows is
				//    fragile under concurrency; the parallel win is in step 1.
				//    `status: "published"` creates and publishes in one call.
				return convergence
					.runMutation(
						async () => {
							const results: Array<{ title: string; id?: string; ok: boolean; error?: string }> =
								[];
							const droppedFields: Array<{ title: string; fields: string[] }> = [];
							const saveProgress = async (uncertainWrite = false) => {
								publishing.set("Saving...");
								await sync.refreshPreview();
								if (uncertainWrite || results.some((result) => result.ok)) {
									await sync.checkpoint();
								}
							};
							for (const [index, d] of drafted.entries()) {
								if (abortSignal?.aborted) {
									await saveProgress();
									abortSignal.throwIfAborted();
								}
								publishing.set(`Publishing (${index + 1}/${drafted.length})...`);
								if (!d.body) {
									results.push({
										title: d.entry.title,
										ok: false,
										error: d.error ?? "body generation failed",
									});
									continue;
								}
								const { args, dropped } = batchEntryCreateArgs({
									collection,
									bodyField,
									body: d.body,
									entry: d.entry,
									validFields,
									usedSlugs,
								});
								if (dropped.length > 0) {
									droppedFields.push({ title: d.entry.title, fields: dropped });
									log(
										`create_entries_batch: dropped non-schema field(s) on ${collection}: ${dropped.join(", ")}`,
									);
								}
								try {
									let outcome = await cms.call(meta, args, abortSignal);
									for (
										let retry = 0;
										retry < 4 &&
										outcome.status === "toolError" &&
										outcome.text.includes("[SLUG_CONFLICT]") &&
										!d.entry.slug &&
										typeof args.slug === "string";
										retry++
									) {
										const next = batchEntryCreateArgs({
											collection,
											bodyField,
											body: d.body,
											entry: d.entry,
											validFields,
											usedSlugs,
										});
										outcome = await cms.call(meta, next.args, abortSignal);
									}
									if (outcome.status === "ok") {
										results.push({
											title: d.entry.title,
											id: extractContentId(outcome.result),
											ok: true,
										});
									} else {
										results.push({ title: d.entry.title, ok: false, error: outcome.text });
									}
								} catch (err) {
									if (err instanceof UncertainCmsWriteError) {
										await saveProgress(true);
										throw err;
									}
									results.push({
										title: d.entry.title,
										ok: false,
										error: err instanceof Error ? err.message : String(err),
									});
								}
							}

							await saveProgress();
							const created = results.filter((r) => r.ok).length;
							log(`create_entries_batch: ${created}/${entries.length} created.`);
							return {
								success: created > 0,
								created,
								total: entries.length,
								results,
								...(droppedFields.length > 0 && {
									droppedFields,
									note: `Dropped fields are not in the ${collection} schema and were not saved. Use the collection's real field slugs to update those entries.`,
								}),
							};
						},
						{
							key: batchKey,
							cacheResult: (result) => result.success && result.created === result.total,
						},
					)
					.finally(() => {
						// Drafting's last line stays up while publishing waits in the mutation queue.
						drafting.clear();
						publishing.clear();
					});
			},
		}),
	};
}
