/**
 * System prompts for the EmDash Build agent.
 *
 * Two phases:
 *   1. INTERVIEW -- first turn. The site is provisioning in the background.
 *      The model has only the ask_questions tool; it runs a short,
 *      domain-neutral intake while provisioning continues.
 *   2. BUILD -- subsequent turns. Provisioning is done; the full tool set
 *      is available. The model designs from the blank scaffold and creates
 *      the schema, public frontend, and real content.
 *
 * Prose lives in the sibling `prompts/` directory as markdown so it can
 * be edited as prose. CMS tool descriptions come from MCP at runtime
 * and are not duplicated here.
 */

import blankBuildPrompt from "./prompts/build-blank.md?raw";
import blocksContract from "./prompts/blocks-contract.md?raw";
import blocksFollowUp from "./prompts/blocks-follow-up.md?raw";
import followUpPrompt from "./prompts/build-follow-up.md?raw";
import interviewHeader from "./prompts/interview.md?raw";
import interviewBlank from "./prompts/interview-blank.md?raw";
import { directionsPrompt, type Direction } from "./directions.js";
import type { InitialScaffoldContext } from "./initial-scaffold.js";

export function buildInterviewPrompt(): string {
	return [interviewHeader, interviewBlank].join("\n\n");
}

export interface BuildPromptOptions {
	/** The blank scaffold's AGENTS.md body, if available. */
	templateGuidance?: string;
	/** Immutable source captured before the first model-authored mutation. */
	initialScaffoldContext?: InitialScaffoldContext;
	editMode?: boolean;
	/** `run_cms_script` is available this turn. */
	cmsScripts?: boolean;
	/** The direction a first build follows, and its fallback. */
	directions?: readonly Direction[];
	/** What the user asked for, which decides whether the page may leave both. */
	brief?: string;
}

const CMS_PROGRAMS = [
	"## CMS programs",
	"`run_cms_script` runs one short program of CMS calls in a single step and checkpoints once. Use it for three or more CMS calls that belong together, such as site settings and menus, or bylines, uploaded images, entries and the menus that link them, and for one change repeated across many entries. Use direct tools for a single change, for a result you must read before deciding what to do next, and for schema plans, block-type changes, `create_entries_batch`, files, validation and preview. Pass explicit slugs. If a program fails partway, fix only the calls its `log` marks as failed; do not re-run it whole.",
].join("\n\n");

const FIRST_CONTENT_PROGRAM = [
	"## This build's content program",
	"On this first build, `run_cms_script` returns at once and runs in the background while you write the site, so all of the content goes in one program, in the step after `apply_schema_plan` and the photo searches: site settings, menus, every photo, every entry.",
	'- Upload photos inside it: `const { results: [hero, story] } = await cms.upload_media({ images: [{ photo: "<id from the search>", shape: "wide", alt: "…" }, …] });`, then put `hero.fieldValue` in the entry\'s image field.',
	"- In the next step write everything else in one `write_files` call: tokens, layout, components and all pages. You know every slug and field, so do not read the content back first. That call waits for the program and reports how it went.",
	"- A write that changes the page also measures it, and its `designNotes` list what `validate_site` would reject. Fix all of them in one `edit_files` call. Call `validate_site` once the notes are clear.",
].join("\n");

function initialScaffoldSection(context: InitialScaffoldContext): string {
	const files = context.files.map(
		(file) => `<file path="${file.path}" bytes="${file.bytes}">\n${file.content}\n</file>`,
	);
	const missing =
		context.missingPaths.length > 0
			? `Missing from the snapshot: ${context.missingPaths.join(", ")}. Read only those paths if they are needed.`
			: "All fixed scaffold files were captured successfully.";
	return [
		"## Initial blank-scaffold snapshot",
		"This source was read from the current blank scaffold before any model-authored mutation. Do not re-read an included file before its first mutation.",
		...files,
		missing,
	].join("\n\n");
}

export function buildBuildPrompt({
	templateGuidance,
	initialScaffoldContext,
	editMode = false,
	cmsScripts = false,
	directions = [],
	brief,
}: BuildPromptOptions): string {
	if (editMode) {
		return [followUpPrompt, ...(cmsScripts ? [CMS_PROGRAMS] : []), blocksFollowUp].join("\n\n");
	}

	const sections = [
		blankBuildPrompt,
		"## What you're building\n\nA new site from a blank EmDash/Astro/Tailwind scaffold. Design and implement the site described by the conversation.",
	];
	if (templateGuidance) {
		sections.push(`## Template-specific guidance\n\n${templateGuidance.trim()}`);
	}
	if (initialScaffoldContext) sections.push(initialScaffoldSection(initialScaffoldContext));
	if (cmsScripts) sections.push(CMS_PROGRAMS, FIRST_CONTENT_PROGRAM);
	if (directions.length) sections.push(directionsPrompt(directions, brief));
	// Runtime-owned and last so stale guidance pinned in recovered sessions cannot override it.
	sections.push(blocksContract);
	return sections.join("\n\n");
}
