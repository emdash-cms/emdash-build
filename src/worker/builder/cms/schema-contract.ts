import { z } from "zod";

const schemaSlug = z
	.string()
	.min(1)
	.max(63)
	.regex(/^[a-z][a-z0-9_]*$/);
// Mirrors EmDash 1.1's RESERVED_FIELD_SLUGS for collection-plan preflight.
// Core remains authoritative; this prevents an otherwise-valid batch from
// partially mutating before schema_create_field reports the reserved name.
const RESERVED_COLLECTION_FIELD_SLUGS = new Set([
	"id",
	"slug",
	"status",
	"author_id",
	"primary_byline_id",
	"created_at",
	"updated_at",
	"published_at",
	"scheduled_at",
	"deleted_at",
	"version",
	"live_revision_id",
	"draft_revision_id",
	"terms",
	"bylines",
	"byline",
]);
const collectionFieldSlug = schemaSlug
	.refine(
		(slug) => !RESERVED_COLLECTION_FIELD_SLUGS.has(slug),
		"Do not declare built-in entry fields such as id, slug, status, timestamps, terms, or bylines",
	)
	.describe(
		"Field slug. Do not declare built-in entry fields: id, slug, status, timestamps, terms, or bylines.",
	);
// Mirrors EmDash 1.1's RESERVED_COLLECTION_SLUGS, names its own routes shadow, so a
// plan cannot create its earlier collections and then fail on this one.
const RESERVED_COLLECTION_SLUGS = new Set([
	"content",
	"media",
	"users",
	"revisions",
	"taxonomies",
	"options",
	"audit_logs",
	"reorder",
	"relations",
]);
const stringOptions = z.array(z.string().min(1)).min(1);
const mimeTypes = z.array(z.string().min(1)).min(1).max(64);
const blockFieldBase = z.object({
	slug: schemaSlug,
	label: z.string().min(1).max(200),
	required: z.boolean().optional(),
	defaultValue: z.unknown().optional(),
});
const blockTextValidation = z
	.object({
		minLength: z.number().int().min(0).optional(),
		maxLength: z.number().int().min(0).optional(),
		pattern: z.string().optional(),
	})
	.strict()
	.optional();
const blockNumberValidation = z
	.object({ min: z.number().optional(), max: z.number().optional() })
	.strict()
	.optional();
const blockMimeValidation = z
	.object({ allowedMimeTypes: mimeTypes.optional() })
	.strict()
	.optional();
const repeaterSubFieldSchema = z.discriminatedUnion("type", [
	z
		.object({
			slug: schemaSlug,
			label: z.string().min(1).max(200),
			type: z.literal("select"),
			required: z.boolean().optional(),
			options: stringOptions,
		})
		.strict(),
	z
		.object({
			slug: schemaSlug,
			label: z.string().min(1).max(200),
			type: z.enum(["string", "text", "url", "number", "integer", "boolean", "datetime", "image"]),
			required: z.boolean().optional(),
		})
		.strict(),
]);
const blockFieldSchema = z.discriminatedUnion("type", [
	blockFieldBase
		.extend({ type: z.enum(["string", "text", "url"]), validation: blockTextValidation })
		.strict(),
	blockFieldBase
		.extend({ type: z.enum(["number", "integer"]), validation: blockNumberValidation })
		.strict(),
	blockFieldBase.extend({ type: z.enum(["boolean", "datetime", "portableText"]) }).strict(),
	blockFieldBase
		.extend({
			type: z.enum(["select", "multiSelect"]),
			validation: z.object({ options: stringOptions }).strict(),
		})
		.strict(),
	blockFieldBase
		.extend({
			type: z.literal("image"),
			validation: blockMimeValidation,
			options: z.object({ darkVariant: z.boolean().optional() }).strict().optional(),
		})
		.strict(),
	blockFieldBase.extend({ type: z.literal("file"), validation: blockMimeValidation }).strict(),
	blockFieldBase
		.extend({
			type: z.literal("repeater"),
			validation: z
				.object({
					subFields: z.array(repeaterSubFieldSchema).min(1),
					minItems: z.number().int().min(0).optional(),
					maxItems: z.number().int().min(1).optional(),
				})
				.strict(),
		})
		.strict(),
]);

const ordinaryFieldSchema = z.object({
	slug: collectionFieldSlug,
	label: z.string().min(1),
	// Block fields have a url type and collection fields do not, so the model
	// mixes them up: a collection's link field is a string. So is a reference:
	// EmDash 1.7+ ties each one to a relation, which no MCP tool can fill.
	type: z
		.enum([
			"string",
			"text",
			"number",
			"integer",
			"boolean",
			"datetime",
			"select",
			"multiSelect",
			"portableText",
			"image",
			"file",
			"reference",
			"json",
			"slug",
			"url",
		])
		.transform((type) => (type === "url" || type === "reference" ? "string" : type)),
	required: z.boolean().optional(),
	unique: z.boolean().optional(),
	defaultValue: z.unknown().optional(),
	validation: z
		.object({
			min: z.number().optional(),
			max: z.number().optional(),
			minLength: z.number().optional(),
			maxLength: z.number().optional(),
			pattern: z.string().optional(),
			options: z.array(z.string()).optional(),
		})
		.optional(),
	options: z.record(z.string(), z.unknown()).optional(),
	searchable: z.boolean().optional(),
	indexed: z.boolean().optional(),
	translatable: z.boolean().optional(),
});

const blocksFieldSchema = z
	.object({
		slug: collectionFieldSlug,
		label: z.string().min(1),
		type: z.literal("blocks"),
		translatable: z.boolean().optional(),
		validation: z
			.object({
				allowedTypes: z.array(schemaSlug),
				minItems: z.number().int().min(0).optional(),
				maxItems: z.number().int().min(1).optional(),
			})
			.strict(),
	})
	.strict();

const collectionPlanSchema = z.object({
	slug: schemaSlug.refine(
		(slug) => !RESERVED_COLLECTION_SLUGS.has(slug),
		`Collection slugs cannot be ${[...RESERVED_COLLECTION_SLUGS].join(", ")}`,
	),
	label: z.string().min(1),
	labelSingular: z.string().optional(),
	description: z.string().optional(),
	icon: z.string().trim().max(64).optional(),
	supports: z
		.array(z.enum(["drafts", "revisions", "preview", "scheduling", "search", "seo"]))
		.optional(),
	routable: z.boolean().optional(),
	editLocking: z.boolean().optional(),
	urlPattern: z
		.string()
		.regex(/^\/(?!\/)[^{}]*(?:\{(?:slug|id)\}[^{}]*)+$/)
		// EmDash 1.1 refuses two in one segment, and only once it has created the collection.
		.refine(
			(pattern) =>
				pattern
					.split("/")
					.every((segment) => (segment.match(/\{(?:slug|id)\}/g) ?? []).length <= 1),
			"Use at most one placeholder per path segment, e.g. /journal/{slug}, not /journal/{slug}-{id}. To keep an existing collection's URLs, leave urlPattern out",
		)
		.optional()
		.describe(
			'Public URL of one entry, matching its Astro detail route, e.g. "/{slug}" for ' +
				'pages or "/journal/{slug}". Menus and the sitemap link entries here; without ' +
				"it they use /{collection}/{slug}. Placeholders: {slug}, {id}, at most one per path segment.",
		),
	fields: z
		.array(z.union([ordinaryFieldSchema, blocksFieldSchema]))
		.min(1)
		.describe(
			"Collection fields. Do not use repeater here: the current schema MCP cannot create collection repeaters. For ordered structured values such as a gallery, declare a subject-specific block type and use a blocks field. Repeater is valid only inside blockTypes[].fields. A reference field is created as a string field: store the other entry's slug in it.",
		),
});

export const schemaPlanInput = z
	.object({
		blockTypes: z
			.array(
				z
					.object({
						slug: schemaSlug,
						label: z.string().min(1).max(200),
						description: z.string().optional(),
						icon: z.string().optional(),
						category: z.string().optional(),
						// EmDash takes only absolute URLs in a url field, and the model fills
						// its link fields with internal paths such as "/events": a string.
						fields: z
							.array(blockFieldSchema)
							.transform((fields) =>
								fields.map((field) =>
									field.type === "url" ? { ...field, type: "string" as const } : field,
								),
							),
					})
					.strict(),
			)
			.default([]),
		collections: z.array(collectionPlanSchema).default([]),
	})
	.refine(
		({ blockTypes, collections }) => blockTypes.length > 0 || collections.length > 0,
		"The schema plan must contain at least one block type or collection",
	);

export const blocksFieldUpdateInput = z
	.object({
		collection: schemaSlug,
		fieldSlug: schemaSlug,
		label: z.string().min(1).optional(),
		sortOrder: z.number().int().min(0).optional(),
		translatable: z.boolean().optional(),
		validation: z
			.object({
				allowedTypes: z
					.array(schemaSlug)
					.refine(
						(values) => new Set(values).size === values.length,
						"allowedTypes must be unique",
					),
				minItems: z.number().int().min(0).max(100),
				maxItems: z.number().int().min(1).max(100),
			})
			.strict()
			.refine(
				(validation) => validation.minItems <= validation.maxItems,
				"maxItems must be greater than or equal to minItems",
			)
			.optional(),
	})
	.strict()
	.refine(
		(input) =>
			input.label !== undefined ||
			input.sortOrder !== undefined ||
			input.translatable !== undefined ||
			input.validation !== undefined,
		"Provide at least one blocks-field change",
	);

type SchemaPlan = z.infer<typeof schemaPlanInput>;
type BlockTypePlan = SchemaPlan["blockTypes"][number];
type BlocksFieldPlan = Extract<
	SchemaPlan["collections"][number]["fields"][number],
	{ type: "blocks" }
>;

export function recordValue(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function extractedBlockType(parsed: unknown): Record<string, unknown> | undefined {
	const item = recordValue(recordValue(parsed)?.item);
	return typeof item?.slug === "string" && Array.isArray(item.versions) ? item : undefined;
}

export function extractedCollection(parsed: unknown): Record<string, unknown> | undefined {
	const collection = recordValue(parsed);
	return typeof collection?.slug === "string" && Array.isArray(collection.fields)
		? collection
		: undefined;
}

function canonicalContract(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalContract);
	const record = recordValue(value);
	if (!record) return value;
	return Object.fromEntries(
		Object.entries(record)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => [key, canonicalContract(child)]),
	);
}

function comparableBlockField(field: unknown): unknown {
	const record = recordValue(canonicalContract(field));
	if (!record) return field;
	record.required = record.required === true;
	return canonicalContract(record);
}

/** A live block field as a plan would declare it now: plans make url fields strings. */
function asPlanned(field: unknown): unknown {
	const record = recordValue(field);
	return comparableBlockField(record?.type === "url" ? { ...record, type: "string" } : field);
}

export function inspectBlockType(
	parsed: unknown,
	plan?: BlockTypePlan,
): { ok: true; urlFields: string[] } | { ok: false; reason: string } {
	const item = extractedBlockType(parsed);
	if (!item) return { ok: false, reason: "the block type response was incomplete" };
	const versions = item.versions as unknown[];
	const active = versions
		.map(recordValue)
		.find((version) => version?.version === item.currentVersion);
	if (!active)
		return { ok: false, reason: `active version ${String(item.currentVersion)} is missing` };
	if (Array.isArray(active.unsupportedTypes) && active.unsupportedTypes.length > 0) {
		return { ok: false, reason: "its active version contains unsupported field types" };
	}
	if (!Array.isArray(active.fields)) {
		return { ok: false, reason: "its active fields are missing" };
	}
	if (!plan) return { ok: true, urlFields: [] };
	if (item.slug !== plan.slug || item.label !== plan.label) {
		return { ok: false, reason: "its slug or label differs from the plan" };
	}
	for (const key of ["description", "icon", "category"] as const) {
		if (plan[key] !== undefined && item[key] !== plan[key]) {
			return { ok: false, reason: `its ${key} differs from the plan` };
		}
	}
	if (
		JSON.stringify((active.fields as unknown[]).map(asPlanned)) !==
		JSON.stringify(plan.fields.map(comparableBlockField))
	) {
		return { ok: false, reason: "its active fields differ from the plan" };
	}
	const urlFields = (active.fields as unknown[])
		.map(recordValue)
		.filter((field) => field?.type === "url")
		.map((field) => String(field?.slug));
	return { ok: true, urlFields };
}

export function collectionFieldMap(
	collection: Record<string, unknown>,
): Map<string, Record<string, unknown>> {
	const fields = new Map<string, Record<string, unknown>>();
	for (const value of collection.fields as unknown[]) {
		const field = recordValue(value);
		if (typeof field?.slug === "string") fields.set(field.slug, field);
	}
	return fields;
}

export function blocksFieldMatches(
	actual: Record<string, unknown>,
	plan: BlocksFieldPlan,
): boolean {
	const validation = recordValue(actual.validation);
	return (
		actual.type === "blocks" &&
		actual.label === plan.label &&
		(actual.translatable ?? true) === (plan.translatable ?? true) &&
		JSON.stringify(validation?.allowedTypes ?? []) ===
			JSON.stringify(plan.validation.allowedTypes) &&
		(validation?.minItems ?? 0) === (plan.validation.minItems ?? 0) &&
		(validation?.maxItems ?? 100) === (plan.validation.maxItems ?? 100)
	);
}

export function blockUpdateMatches(parsed: unknown, args: Record<string, unknown>): boolean {
	const item = extractedBlockType(parsed);
	if (!item || typeof args.slug !== "string" || item.slug !== args.slug) return false;
	for (const key of ["label", "description", "icon", "category"] as const) {
		if (!(key in args)) continue;
		const expected = args[key] === null ? undefined : args[key];
		if (item[key] !== expected) return false;
	}
	const versions = Array.isArray(item.versions) ? item.versions.map(recordValue) : [];
	const active = versions.find((version) => version?.version === item.currentVersion);
	if (!active || (Array.isArray(active.unsupportedTypes) && active.unsupportedTypes.length > 0)) {
		return false;
	}
	if (!Array.isArray(args.fields)) return active.fingerprint === args.expectedFingerprint;
	const desired = JSON.stringify(args.fields.map(comparableBlockField));
	if (
		Array.isArray(active.fields) &&
		JSON.stringify(active.fields.map(comparableBlockField)) === desired
	) {
		return true;
	}
	if (args.breaking !== true || active.fingerprint !== args.expectedFingerprint) return false;
	return (
		versions.filter(
			(version) =>
				version?.active !== true &&
				Array.isArray(version?.fields) &&
				JSON.stringify(version.fields.map(comparableBlockField)) === desired &&
				(!Array.isArray(version.unsupportedTypes) || version.unsupportedTypes.length === 0),
		).length === 1
	);
}

export function blocksFieldUpdateMatches(
	actual: Record<string, unknown>,
	args: Record<string, unknown>,
): boolean {
	if (actual.type !== "blocks") return false;
	for (const key of ["label", "sortOrder", "translatable"] as const) {
		if (args[key] !== undefined && actual[key] !== args[key]) return false;
	}
	const desired = recordValue(args.validation);
	if (!desired) return true;
	const validation = recordValue(actual.validation);
	return (
		JSON.stringify(validation?.allowedTypes ?? []) === JSON.stringify(desired.allowedTypes) &&
		(validation?.minItems ?? 0) === desired.minItems &&
		(validation?.maxItems ?? 100) === desired.maxItems
	);
}

export function mcpItems(parsed: unknown): Record<string, unknown>[] {
	const items = recordValue(parsed)?.items;
	return Array.isArray(items) ? items.map(recordValue).filter((item) => item !== undefined) : [];
}
