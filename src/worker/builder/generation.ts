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
import { addPreview, builderContext, nextCheck, usageForMetrics } from "./context.js";
import type { Phase } from "./inbox.js";

const MAX_COMPLETION_RETRIES = 3;

export interface RunScope {
	id: string;
	phase: Phase;
	generationId?: string;
	instructions: string;
	tools: ToolSet;
	metrics: TurnMetrics;
	convergence: BuildConvergence;
	signal: AbortSignal;
	revision(intent?: "write"): Promise<string | null>;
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
	providerSession?: string;
	inputTime?: number;
	afterEntryId: number;
	force?: string;
	closing?: boolean;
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
	if (!screenshot && !scope.validated) return;
	const stamp = await scope.revision();
	scope.delivered = undefined;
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
	if (!scope.closing)
		return scope.force
			? { ...payload, tool_choice: { type: "function", name: scope.force } }
			: payload;
	const shot = scope.screenshot;
	if (
		shot &&
		body.input?.some(
			(item) =>
				Array.isArray(item.content) &&
				item.content.some(
					(part) => part.type === "input_image" && part.image_url?.endsWith(shot.base64),
				),
		)
	)
		scope.delivered = shot.stamp;
	return { ...payload, tools: [], tool_choice: "none" };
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
			await attachCurrentPreview(scope, messages);
			const check = nextCheck(convergence);
			scope.closing = !check;
			const deferred = formatDeferredRepairs(convergence);
			if (deferred) messages.push({ role: "user", content: deferred, timestamp: Date.now() });
			scope.force =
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
					content:
						"Review the validated screenshot and summarize the changes and any remaining limitations. Do not claim a deployment.",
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
			host.checkpoint(scope);
			scope.checking(scope.convergence.hasCurrentValidation());
			return undefined;
		},
		onYield: async (answer, api) => {
			if (api.conversationId !== ROOT_CONVERSATION_ID) return;
			const scope = await host.scope();
			if (scope.phase === "interview" || host.actions.pending()) return;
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
				scope.closing &&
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
				host.certify(scope, stamp);
				return;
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
