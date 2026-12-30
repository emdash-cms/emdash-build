import type { Message } from "@earendil-works/pi-ai";
import {
	ProviderDoc,
	ROOT_CONVERSATION_ID,
	type EntryId,
	type GenerationHooks,
} from "@earendil-works/pi-durable";
import type { ToolSet, UIMessage } from "ai";
import { formatDeferredRepairs, type BuildConvergence } from "../build-convergence.js";
import type { BuildStepLike } from "../readiness.js";
import type { TurnMetrics } from "../turn-metrics.js";
import type { SiteActions } from "./actions.js";
import type { ChangeLog } from "./changes.js";
import { addPreview, builderContext, nextCheck, usageForMetrics } from "./context.js";
import type { Phase } from "./inbox.js";

const MAX_COMPLETION_RETRIES = 3;
const MAX_FINAL_PREVIEW_ATTEMPTS = 2;
const CLOSE_FOLLOW_UP =
	"Close with a short plain reply to the owner: one or two sentences on what changed on their site, in their own words, or what you still need from them. Use a list only for several separate changes. Say only what did change, and name anything they asked for that is not done or looks wrong in the screenshot. No file names, and nothing about the checks or a deployment.";

export interface RunScope {
	id: string;
	phase: Phase;
	generationId?: string;
	instructions: string;
	tools: ToolSet;
	metrics: TurnMetrics;
	convergence: BuildConvergence;
	/** What a follow-up message changes and replaces, for the next ones. */
	changes?: ChangeLog;
	signal: AbortSignal;
	/** Wait for the site to be restored and its CMS connected; throws when it was not. */
	enter(signal: AbortSignal): Promise<void>;
	/** Whether the site is in place, once that is known. Asking is no use of the site. */
	opened(): Promise<boolean>;
	revision(intent?: "write"): Promise<string | null>;
	/** A change may have applied without a reply; the owner must review it first. */
	interrupted(): boolean;
	restoreNotice(): string | undefined;
	observe(name: string, output: unknown): void;
	checking(checked: boolean): void;
	capture(
		signal: AbortSignal,
	): Promise<{ ok: true; base64: string; mediaType: string } | { ok: false; error: string }>;
	planningContext(): string;
	emit(message: UIMessage, committed: UIMessage): void;
}

export type Runtime = RunScope & {
	steps: BuildStepLike[];
	screenshot?: { id: string; stamp: string; base64: string };
	validated?: string;
	delivered?: string;
	reviewed?: string;
	providerSession?: string;
	inputTime?: number;
	afterEntryId: number;
	force?: string;
	closing?: boolean;
	previewUnavailable?: boolean;
	previewChecks?: { revision: number; attempts: number };
	repairs: number;
	requestedCheck?: boolean;
};

interface GenerationHost {
	scope(): Promise<Runtime>;
	actions: SiteActions;
	checkpoint(scope: Runtime): void;
	certify(scope: Runtime, stamp: string): void;
}

async function attachCurrentPreview(scope: Runtime, messages: Message[]) {
	const { convergence, screenshot } = scope;
	scope.delivered = undefined;
	if (!screenshot && !scope.validated) return;
	const stamp = await scope.revision();
	if (!stamp || (scope.validated && scope.validated !== stamp)) {
		convergence.noteSiteReplaced();
		scope.validated = undefined;
	}
	if (
		!screenshot ||
		screenshot.stamp !== stamp ||
		!convergence.recordPreviewDelivery(convergence.currentRevision())
	) {
		scope.screenshot = undefined;
		return;
	}
	addPreview(messages, { base64: screenshot.base64, mediaType: "image/png" });
	return stamp;
}

interface ResponsesRequest {
	input?: { content?: { type?: string; image_url?: string }[] }[];
}

function providerRequest(request: unknown, scope: Runtime) {
	const body = request as ResponsesRequest;
	const payload = {
		...body,
		store: false,
		max_output_tokens: scope.phase === "interview" ? 8192 : 32768,
	};
	const shot = scope.screenshot;
	scope.delivered =
		shot &&
		body.input?.some(
			(item) =>
				Array.isArray(item.content) &&
				item.content.some(
					(part) => part.type === "input_image" && part.image_url?.endsWith(shot.base64),
				),
		)
			? shot.stamp
			: undefined;
	if (scope.closing) return { ...payload, tools: [], tool_choice: "none" };
	if (scope.force) return { ...payload, tool_choice: { type: "function", name: scope.force } };
	return payload;
}

export function generationHooks(host: GenerationHost): Partial<GenerationHooks> {
	return {
		beforeRequest: async (request, api, context) => {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return;
			const scope = await host.scope();
			if (scope.phase === "follow-up" && scope.inputTime === undefined) {
				const page = await api.entries(
					{ minEntryId: (scope.afterEntryId + 1) as EntryId, order: "ascending" },
					4,
					undefined,
					context,
				);
				const input = page.items.find(
					(entry) => entry.kind === "builder.request" && entry.data === scope.id,
				);
				scope.inputTime = input?.model?.[0]?.timestamp;
			}
			const messages = builderContext(request.messages, scope.inputTime);
			const { convergence } = scope;
			scope.metrics.stepStarted({ effort: "low" });
			if (scope.phase === "interview") return { messages };
			const preview = await attachCurrentPreview(scope, messages);
			const check = nextCheck(convergence);
			const revision = convergence.currentRevision();
			const needsFinalPreview = check?.name === "view_preview" && !check.key;
			const previewAttempts =
				scope.previewChecks?.revision === revision ? scope.previewChecks.attempts : 0;
			scope.previewUnavailable = needsFinalPreview && previewAttempts >= MAX_FINAL_PREVIEW_ATTEMPTS;
			scope.closing =
				scope.previewUnavailable || (!check && preview !== undefined && scope.reviewed === preview);
			const deferred = formatDeferredRepairs(convergence);
			if (deferred) messages.push({ role: "user", content: deferred, timestamp: Date.now() });
			scope.force =
				!scope.closing &&
				check &&
				(check.key || convergence.hasCurrentValidation() || scope.requestedCheck) &&
				Object.hasOwn(scope.tools, check.name)
					? check.name
					: undefined;
			scope.requestedCheck = false;
			if (check?.key && scope.force) {
				convergence.noteForcedRecovery(check.key);
				host.checkpoint(scope);
				messages.push({ role: "user", content: check.reason, timestamp: Date.now() });
			}
			if (scope.closing)
				messages.push({
					role: "user",
					content: scope.previewUnavailable
						? "The final screenshot is unavailable. Summarize the changes and tell the user that visual verification could not be completed."
						: scope.phase === "follow-up"
							? CLOSE_FOLLOW_UP
							: "Review the validated screenshot and summarize the changes and any remaining limitations. Do not claim a deployment.",
					timestamp: Date.now(),
				});
			else if (preview && !check)
				messages.push({
					role: "user",
					content:
						"Inspect the validated screenshot now. Fix any visible defects with the available tools. If it looks sound, briefly say the visual check is complete.",
					timestamp: Date.now(),
				});
			return { messages };
		},
		beforeProviderRequest: async (request, api, context) => {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return;
			const scope = await host.scope();
			scope.providerSession ??= (
				await api.snapshot(ProviderDoc, ROOT_CONVERSATION_ID, context)
			)?.sessionId;
			const payload = providerRequest(request.payload, scope);
			return { payload };
		},
		afterResponse: async (message, api) => {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return;
			const scope = await host.scope();
			if (message.stopReason !== "error" && !scope.validated) scope.screenshot = undefined;
			const first = message.content[0];
			if (first)
				scope.metrics.observeChunk(
					first.type === "text"
						? "text-delta"
						: first.type === "toolCall"
							? "tool-call"
							: "reasoning-delta",
				);
			scope.metrics.onStep({ usage: usageForMetrics(message.usage) });
		},
		afterTools: async (_assistant, results, api, context) => {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return;
			const scope = await host.scope();
			const entries = await Promise.all(results.map((id) => api.entry(id, context)));
			const toolResults = entries
				.flatMap((entry) => entry?.model ?? [])
				.filter((message) => message.role === "toolResult")
				.map((message) => ({
					toolName: message.toolName,
					output: message.isError ? { success: false } : (message.details ?? { success: true }),
				}));
			if (scope.restoreNotice()) {
				for (const entry of entries) {
					const result = entry?.model?.[0];
					if (result?.role === "toolResult") scope.observe(result.toolName, result.content);
				}
			}
			const step = {
				toolCalls: toolResults.map(({ toolName }) => ({ toolName })),
				toolResults,
			};
			scope.steps.push(step);
			scope.convergence.finishStep(step);
			if (
				scope.force === "view_preview" &&
				scope.convergence.hasCurrentValidation() &&
				!scope.screenshot &&
				toolResults.some(({ toolName }) => toolName === "view_preview")
			) {
				const revision = scope.convergence.currentRevision();
				const attempts =
					scope.previewChecks?.revision === revision ? scope.previewChecks.attempts : 0;
				scope.previewChecks = { revision, attempts: attempts + 1 };
			}
			host.checkpoint(scope);
			scope.checking(scope.convergence.hasCurrentValidation());
			return undefined;
		},
		onYield: async (answer, api) => {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return;
			const scope = await host.scope();
			await host.actions.settled();
			if (scope.phase === "interview" || host.actions.pending() || scope.interrupted()) return;
			if (scope.previewUnavailable) return;
			const { convergence } = scope;
			if (
				scope.phase === "follow-up" &&
				!host.actions.changed(scope.id) &&
				!convergence.currentRevision() &&
				!scope.validated &&
				!convergence.hasUnresolvedFailures()
			)
				return;
			const stamp = await scope.revision();
			if (
				stamp &&
				scope.validated === stamp &&
				scope.delivered === stamp &&
				convergence.hasCompleteEvidence() &&
				!convergence.hasUnresolvedFailures() &&
				!convergence.abandonedFailures().length &&
				!convergence.bypassedRepairs().length &&
				answer.stopReason === "stop" &&
				answer.content.some((part) => part.type === "text" && part.text.trim())
			) {
				if (scope.closing) {
					host.certify(scope, stamp);
					return;
				}
				scope.reviewed = stamp;
				return {
					kind: "continue",
					continue:
						scope.phase === "follow-up"
							? CLOSE_FOLLOW_UP
							: "Summarize the reviewed site for the user.",
				};
			}
			if (scope.validated && stamp !== scope.validated) convergence.noteSiteReplaced();
			if (
				++scope.repairs > MAX_COMPLETION_RETRIES ||
				convergence.abandonedFailures().length ||
				convergence.bypassedRepairs().length
			)
				return;
			scope.requestedCheck = true;
			host.checkpoint(scope);
			return {
				kind: "continue",
				continue:
					nextCheck(convergence)?.reason ??
					"Report the validated result in a short final response.",
			};
		},
	};
}
