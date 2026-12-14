import { createModels } from "@earendil-works/pi-ai/models";
import { createAI } from "agents/models/pi-ai";
import type { TurnMetrics } from "../turn-metrics.js";

interface ActiveRequest {
	metrics: TurnMetrics;
	providerSession?: string;
}

export function builderModels(env: Env, current: () => ActiveRequest | undefined) {
	let configured: ReturnType<typeof createModels> | undefined;
	return () => {
		if (configured) return configured;
		const models = createModels();
		const ai = createAI({
			accountId: env.AI_GATEWAY_ACCOUNT_ID,
			apiToken: env.AI_GATEWAY_TOKEN,
			id: env.AI_GATEWAY_ID,
		});
		models.setProvider(ai.provider);
		const stream = models.streamSimple.bind(models);
		models.streamSimple = (model, transcript, options) => {
			const run = current();
			return stream(model, transcript, {
				...options,
				onResponse(response, provider) {
					const step =
						options?.sessionId !== undefined && options.sessionId === run?.providerSession;
					run?.metrics.noteModelResponse(response.status, { step });
					return options?.onResponse?.(response, provider);
				},
			});
		};
		return (configured = models);
	};
}
