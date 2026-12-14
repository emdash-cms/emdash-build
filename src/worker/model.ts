import { createOpenAI, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";

export const BUILDER_MODEL_ID = "openai/gpt-6.1-terra";

type BuilderReasoningEffort = "low" | "medium" | "high";

export const BUILDER_REASONING_EFFORT = { entryBody: "low" } as const;

export function builderProviderOptions(
	effort: BuilderReasoningEffort,
	{ reasoningSummary = true }: { reasoningSummary?: boolean } = {},
) {
	return {
		openai: {
			forceReasoning: true,
			reasoningEffort: effort,
			// @ai-sdk/openai 4 asks for a detailed summary when this is left out.
			reasoningSummary: reasoningSummary ? "auto" : null,
			store: false,
		} satisfies OpenAIResponsesProviderOptions,
	};
}

type GatewayEnv = Pick<Env, "AI_GATEWAY_TOKEN" | "AI_GATEWAY_ACCOUNT_ID" | "AI_GATEWAY_ID">;

export interface BuilderModelOptions {
	/** AI Gateway custom metadata, so gateway logs can be joined to builder turns. */
	metadata?: Record<string, string | number | boolean>;
	/** Called once per HTTP attempt, retries included; 0 means the request failed. */
	onResponse?: (status: number) => void;
	fetch?: typeof fetch;
}

/** Create the frontier model routed through the configured Cloudflare AI Gateway. */
export function createBuilderModel(env: GatewayEnv, options: BuilderModelOptions = {}) {
	const baseFetch = options.fetch ?? fetch;
	const onResponse = options.onResponse;
	const gatewayFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		let response: Response;
		try {
			response = await baseFetch(input, init);
		} catch (error) {
			// A Stop is not a network error.
			if (!init?.signal?.aborted) onResponse?.(0);
			throw error;
		}
		onResponse?.(response.status);
		return response;
	};
	const gateway = createOpenAI({
		apiKey: env.AI_GATEWAY_TOKEN,
		baseURL: `https://api.cloudflare.com/client/v4/accounts/${env.AI_GATEWAY_ACCOUNT_ID}/ai/v1`,
		headers: {
			"cf-aig-gateway-id": env.AI_GATEWAY_ID,
			...(options.metadata ? { "cf-aig-metadata": JSON.stringify(options.metadata) } : {}),
		},
		fetch: gatewayFetch,
	});
	return gateway.responses(BUILDER_MODEL_ID);
}
