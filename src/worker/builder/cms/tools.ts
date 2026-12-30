import type { Executor } from "@cloudflare/codemode";
import type { LanguageModel, ToolSet } from "ai";
import { mutationKey } from "../../build-convergence.js";
import {
	CMS_SCRIPT_TOOL,
	CMS_SCRIPT_TOOLS,
	CmsScriptRun,
	DeferredSiteSync,
	cmsScriptOutput,
	createCmsScriptExecutor,
	createCmsScriptTool,
} from "../../cms-script.js";
import type { ImageSources } from "../../image-sources.js";
import { McpToolFailureGuard } from "../../mcp-tool-guard.js";
import { createMediaTools, type Replacing } from "../../tools.js";
import type { TurnMetrics } from "../../turn-metrics.js";
import { buildBlockEvolutionTools } from "./blocks.js";
import { buildContentBatchTool } from "./content-batch.js";
import { buildMcpTools } from "./direct.js";
import { buildSchemaPlanTool } from "./schema-plan.js";
import type { CmsToolContext, RunSandboxRead } from "./site.js";

export { validateLiveBlockContracts } from "./blocks.js";

interface ScriptOptions extends CmsToolContext {
	replacing?: Replacing;
	metrics?: TurnMetrics;
	abortSignal: AbortSignal;
	unsplashAccessKey?: string;
	imageSources: ImageSources;
	apiToken?: () => string | undefined;
	cmsBaseUrl?: () => string | undefined;
	/** Photos go through a program: `upload_media` is not offered on its own, so a program repairs it. */
	uploadsInProgram?: boolean;
}

interface CmsToolOptions extends ScriptOptions {
	runSandboxRead: RunSandboxRead;
	createEntryBodyModel(): LanguageModel;
	loader?: WorkerLoader;
	scriptsEnabled: boolean;
	availableToolNames: readonly string[];
}

export async function createCmsTools(options: CmsToolOptions): Promise<ToolSet> {
	const { cms, convergence, sync, log, loader, scriptsEnabled } = options;
	const failureGuard = new McpToolFailureGuard();
	const direct = {
		...buildMcpTools(cms, failureGuard, convergence, sync, log, { replacing: options.replacing }),
		...buildSchemaPlanTool(options),
		...buildBlockEvolutionTools(options),
		...buildContentBatchTool(options),
	};
	if (!loader || !scriptsEnabled) return direct;
	const executor = await createCmsScriptExecutor(loader);
	return {
		...direct,
		...buildCmsScriptTool(options, executor, failureGuard, [
			...options.availableToolNames,
			...Object.keys(direct),
		]),
	};
}

/** A program's calls share one mutation window, refresh and checkpoint. */
export function buildCmsScriptTool(
	options: ScriptOptions,
	executor: Executor,
	failureGuard: McpToolFailureGuard,
	toolNames: readonly string[],
) {
	const { cms, convergence, sync, log, metrics } = options;
	const names = CMS_SCRIPT_TOOLS.filter((name) => toolNames.includes(name));
	return {
		[CMS_SCRIPT_TOOL]: createCmsScriptTool(names, (code, { toolCallId, abortSignal }) => {
			const signal = abortSignal ?? options.abortSignal;
			return convergence.runScript(
				async (scope) => {
					const progress = options.statusLine();
					const deferred = new DeferredSiteSync();
					const run = new CmsScriptRun({
						toolCallId,
						abortSignal: signal,
						onCall: (name, ms, ok) => metrics?.onScriptCall(name, ms, ok),
						onActivity: () => progress.set("Updating content..."),
					});
					const inner: ToolSet = {
						...buildMcpTools(cms, failureGuard, scope, deferred, log, {
							quiet: true,
							replacing: options.replacing,
						}),
						...createMediaTools({
							mutations: {
								...scope,
								runMutation: (operation, runOptions) =>
									scope.runMutation(() => {
										cms.assertWritable();
										return operation();
									}, runOptions),
								recordUnresolvedFailure: (failure) =>
									scope.recordUnresolvedFailure(
										options.uploadsInProgram ? { ...failure, toolName: CMS_SCRIPT_TOOL } : failure,
									),
							},
							checkpoint: () => deferred.checkpoint(),
							abortSignal: run.signal,
							unsplashAccessKey: options.unsplashAccessKey,
							imageSources: options.imageSources,
							apiToken: options.apiToken,
							cmsBaseUrl: options.cmsBaseUrl,
						}),
					};
					const fns = Object.fromEntries(
						names.filter((name) => inner[name]).map((name) => [name, run.bind(name, inner[name]!)]),
					);
					let outcome: Awaited<ReturnType<CmsScriptRun["execute"]>> | undefined;
					try {
						outcome = await run.execute(executor, code, fns);
					} finally {
						await run.close(outcome ? outcome.stop : "aborted");
						await deferred.flush(sync, scope.mutated);
						progress.clear();
					}
					if (outcome.stop === "aborted") signal.throwIfAborted();
					return cmsScriptOutput(outcome, run, scope.mutated);
				},
				{
					key: mutationKey(CMS_SCRIPT_TOOL, { code }),
					cacheResult: (output) => output.success,
				},
			);
		}),
	};
}
