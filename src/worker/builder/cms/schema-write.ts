import { UnsentWriteError } from "../../build-convergence.js";
import type { SiteSync } from "../../cms-script.js";
import type { CmsCallResult, CmsClient } from "./client.js";

export async function runReconciledSchemaWrite(
	cms: CmsClient,
	sync: SiteSync,
	options: {
		call: () => Promise<CmsCallResult>;
		reconcile: () => Promise<unknown | undefined>;
		abortSignal?: AbortSignal;
		ambiguousCode: RegExp;
		reconcileOnSuccess?: boolean;
	},
): Promise<Record<string, unknown>> {
	let outcome: CmsCallResult | { status: "thrown"; text: string; error: unknown };
	try {
		outcome = await options.call();
	} catch (error) {
		// Never sent, so there is nothing to reconcile or save.
		if (error instanceof UnsentWriteError) throw error;
		outcome = {
			status: "thrown",
			text: error instanceof Error ? error.message : String(error),
			error,
		};
	}
	const ambiguous =
		outcome.status === "thrown" ||
		(outcome.status === "toolError" && options.ambiguousCode.test(outcome.text));
	const committed = outcome.status === "ok";
	if (options.abortSignal?.aborted) {
		if (committed || ambiguous) await sync.checkpoint();
		options.abortSignal.throwIfAborted();
	}

	let response =
		outcome.status === "ok" && !options.reconcileOnSuccess ? outcome.result : undefined;
	let reconciled = false;
	if (ambiguous || (committed && options.reconcileOnSuccess)) {
		try {
			response = await options.reconcile();
			reconciled = response !== undefined;
		} catch (error) {
			if (committed || ambiguous) await sync.checkpoint();
			throw error;
		}
	}
	if (!response) {
		if (committed || ambiguous) await sync.checkpoint();
		const detail =
			outcome.status === "toolError" || outcome.status === "thrown"
				? outcome.text
				: "The MCP connection did not stabilize";
		return {
			success: false,
			changed: committed || ambiguous,
			error: `${detail}. A live reread did not confirm the requested schema state.`,
		};
	}
	if (outcome.status === "thrown") cms.confirmWrite(outcome.error);
	await sync.refreshPreview();
	await sync.checkpoint();
	return { success: true, changed: true, reconciled, result: response };
}
