import type { Message, Usage } from "@earendil-works/pi-ai";
import type { LanguageModelUsage } from "ai";
import {
	formatForcedRepair,
	PREVIEW_IMAGE_CAPTION,
	type BuildConvergence,
} from "../build-convergence.js";
import { isChangesBrief } from "./changes.js";
import { isPicksBrief } from "./picks.js";

export function usageForMetrics(usage: Usage): LanguageModelUsage {
	return {
		inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
		inputTokenDetails: {
			noCacheTokens: usage.input,
			cacheReadTokens: usage.cacheRead,
			cacheWriteTokens: usage.cacheWrite,
		},
		outputTokens: usage.output,
		outputTokenDetails: {
			textTokens: usage.output - (usage.reasoning ?? 0),
			reasoningTokens: usage.reasoning,
		},
		totalTokens: usage.totalTokens,
	};
}

export function builderContext(messages: readonly Message[], inputTime?: number) {
	const current =
		inputTime === undefined
			? -1
			: messages.findIndex((message) => message.role === "user" && message.timestamp === inputTime);
	const kept: Message[] = [];
	for (const [index, message] of messages.entries()) {
		if (index < current) {
			if (message.role === "toolResult") continue;
			if (message.role === "assistant") {
				const content = message.content.filter((part) => part.type === "text");
				if (content.length) kept.push({ ...message, content, stopReason: "stop" });
				continue;
			}
			if (message.role === "user" && Array.isArray(message.content)) {
				const text = message.content.filter(
					(part) => part.type === "text" && !isPicksBrief(part.text) && !isChangesBrief(part.text),
				);
				if (text.length) kept.push({ ...message, content: text });
				continue;
			}
		}
		kept.push(message);
	}
	return kept;
}

export function addPreview(messages: Message[], shot: { base64: string; mediaType: string }) {
	messages.push({
		role: "user",
		timestamp: Date.now(),
		content: [
			{ type: "text", text: PREVIEW_IMAGE_CAPTION },
			{ type: "image", mimeType: shot.mediaType, data: shot.base64 },
		],
	});
}

export function nextCheck(convergence: BuildConvergence) {
	const failure = convergence.nextUnresolvedFailure();
	if (failure)
		return { name: failure.toolName, reason: formatForcedRepair(failure), key: failure.key };
	if (!convergence.hasCurrentValidation())
		return { name: "validate_site", reason: "Validate the current site before finishing." };
	if (!convergence.hasCompleteEvidence())
		return {
			name: "view_preview",
			reason: "Review a screenshot of the validated site before finishing.",
		};
}
