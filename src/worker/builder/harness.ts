import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	GenerationTask,
	Harness,
	hook,
	ROOT_CONVERSATION_ID,
	ToolTask,
	type EntryId,
	type Extension,
	type UserInput,
} from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";

import type { SavedBuildProgress } from "../build-convergence.js";
import { BUILDER_MODEL_ID } from "../model.js";
import { describeActions, SiteActions, type ActionSpec } from "./actions.js";
import { usageForMetrics } from "./context.js";
import { builderModels } from "./gateway.js";
import { generationHooks, type Runtime, type RunScope } from "./generation.js";
import { createBuilderProjection } from "./projection.js";
import { createBuilderSpecialists } from "./specialists.js";

export const BUILD_STEP_CAP = 256;

function readyScope() {
	let resolve!: (scope: Runtime | null) => void;
	const promise = new Promise<Runtime | null>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}

/** Pi may wake a tool before the project has reconnected its Sandbox and MCP client. */
export class BuilderHarness {
	readonly pi: PiHarness;
	readonly actions: SiteActions;
	private readonly registry = createRegistry();
	private readonly specialists: Extension;
	private ready: ReturnType<typeof readyScope> | undefined = readyScope();
	private active?: Runtime;

	constructor(
		private readonly db: SqlStorage,
		env: Env,
		project: () => string,
		interrupt: (name: string) => void,
	) {
		this.actions = new SiteActions(db, interrupt);
		this.specialists = createBuilderSpecialists({
			readRevision: async (signal) => {
				const scope = await this.scope();
				signal.throwIfAborted();
				return scope.phase === "initial-build" ? scope.revision() : null;
			},
			readPlanningContext: async () => (await this.scope()).planningContext(),
			readPreview: async (revision, signal) => {
				const scope = await this.scope();
				const saved = scope.screenshot?.stamp === revision ? scope.screenshot : undefined;
				const shot = saved ?? (await scope.capture(AbortSignal.any([scope.signal, signal])));
				return "base64" in shot
					? [{ label: "Desktop", mediaType: "image/png", base64: shot.base64 }]
					: [];
			},
			onSettled: ({ models }) => {
				for (const usage of Object.values(models))
					this.active?.metrics.addSubcall(usageForMetrics(usage));
			},
		});
		this.registry.install(this.specialists);
		db.exec(
			"CREATE TABLE IF NOT EXISTS builder_runtime (id INTEGER PRIMARY KEY, operation TEXT, specs TEXT, progress TEXT, certified TEXT)",
		);
		const saved = db
			.exec<{ specs: string }>("SELECT specs FROM builder_runtime WHERE id=1")
			.toArray()[0];
		this.install(saved ? JSON.parse(saved.specs) : []);
		this.pi = new PiHarness({
			defaults: {
				model: { id: BUILDER_MODEL_ID, provider: "cloudflare" },
				thinkingLevel: "low",
				maxTurns: BUILD_STEP_CAP,
			},
			harness: ({ storage, context, instrument }) => {
				return Harness.open(
					storage,
					instrument({
						models: builderModels(env, () => this.active),
						registry: this.registry,
						settings: () => ({
							stream: {
								maxRetries: 0,
								headers: {
									"cf-aig-metadata": JSON.stringify({
										session: project(),
										turn: this.active?.id,
										kind: this.active?.phase,
									}),
								},
							},
							retry: { maxRetries: 5 },
							afterFailedRun: "withdraw",
							toolExecution: "parallel",
							compaction: { enabled: true, reserveTokens: 40000, keepRecentTokens: 24000 },
						}),
					}),
					context,
				);
			},
		});
	}

	private async scope() {
		const scope = this.active ?? (await this.ready?.promise);
		if (!scope || scope !== this.active) throw new Error("The builder operation ended.");
		scope.signal.throwIfAborted();
		return scope;
	}

	release() {
		this.ready?.resolve(null);
		this.ready = undefined;
		this.active = undefined;
	}

	private checkpoint(scope: Runtime) {
		this.db.exec(
			"UPDATE builder_runtime SET progress=? WHERE id=1 AND operation=?",
			JSON.stringify({
				site: scope.convergence.snapshot(),
				repairs: scope.repairs,
			}),
			scope.id,
		);
	}

	private install(specs: ActionSpec[]) {
		const extension: Extension = {
			name: "builder",
			tools: specs.map((spec) =>
				this.actions.register(spec, async () => {
					const scope = await this.scope();
					return {
						...scope,
						observe: (name, output, shot, stamp) => {
							scope.observe(name, output);
							if (scope.phase !== "interview") this.checkpoint(scope);
							if (name === "validate_site")
								scope.validated = scope.convergence.hasCurrentValidation() ? stamp : undefined;
							if (shot && stamp) scope.screenshot = { ...shot, stamp };
						},
					};
				}),
			),
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call, api) => {
						if (api.conversationId !== ROOT_CONVERSATION_ID)
							return { block: "Specialists cannot use site tools." };
						const scope = await this.scope();
						if (scope.closing || (scope.force && scope.force !== call.name))
							return { block: "This step is reserved for checking the site." };
					},
					afterTool: (_call, result, api) => {
						if (result.diagnostics?.some((d) => d.code === "interrupted"))
							return this.actions.recover(api.taskId);
					},
				}),
				hook(
					GenerationTask,
					generationHooks({
						scope: () => this.scope(),
						actions: this.actions,
						checkpoint: (scope) => this.checkpoint(scope),
						certify: (scope, stamp) => {
							this.db.exec(
								"UPDATE builder_runtime SET certified=? WHERE id=1 AND operation=?",
								JSON.stringify({ id: scope.id, stamp, shotId: scope.screenshot?.id }),
								scope.id,
							);
						},
					}),
				),
			],
		};
		this.registry.install(extension);
		return extension;
	}

	async run(input: UserInput, options: RunScope, afterEntryId: number, resuming: boolean) {
		const scope: Runtime = { ...options, steps: [], repairs: 0, afterEntryId };

		const specs = await describeActions(scope.tools);
		const extension = this.install(specs);
		const extensions =
			scope.phase === "initial-build" ? [extension, this.specialists] : [extension];
		const tools = extensions.flatMap((e) => e.tools ?? []);
		scope.metrics.streamStarted({
			promptChars: scope.instructions.length,
			toolCount: tools.length,
		});
		const previous =
			resuming &&
			this.db
				.exec<{ progress: string | null }>(
					"SELECT progress FROM builder_runtime WHERE id=1 AND operation=?",
					scope.id,
				)
				.toArray()[0];
		if (previous) {
			this.db.exec("UPDATE builder_runtime SET specs=? WHERE id=1", JSON.stringify(specs));
			if (previous.progress) {
				const saved: { site: SavedBuildProgress; repairs: number } = JSON.parse(previous.progress);
				scope.convergence.restore(saved.site);
				scope.repairs = saved.repairs;
			}
		} else
			this.db.exec(
				"INSERT OR REPLACE INTO builder_runtime(id,operation,specs) VALUES(1,?,?)",
				scope.id,
				JSON.stringify(specs),
			);
		this.active = scope;
		this.ready?.resolve(scope);
		const pi = this.pi;
		const root = await pi.conversation("1");
		await root.configure(
			{
				extensions,
				tools,
				instructions: scope.instructions,
				maxTurns: scope.phase === "interview" ? 2 : BUILD_STEP_CAP,
			},
			BACKGROUND_CONTEXT,
		);
		const session = pi.session();
		const projection = createBuilderProjection({
			messageId: scope.id,
			initialGenerationId: scope.generationId,
			afterEntryId: afterEntryId as EntryId,
		});
		const watch = await session.watch({ min: 24, max: 80 });
		try {
			if (resuming) {
				let cursor = afterEntryId;
				while (true) {
					const page = await session.entries(
						{ minEntryId: (cursor + 1) as EntryId, order: "ascending" },
						80,
					);
					if (!page.items.length) break;
					projection.seed(page.items);
					cursor = page.items[page.items.length - 1]!.id;
					if (page.items.length < 80) break;
				}
				const initial = projection.update(watch.value);
				scope.emit(initial.visible, initial.committed);
			}
			watch.start(async (call) => {
				if (call.kind === "value" && this.active === scope) {
					const reply = projection.update(call.value);
					const partial = reply.visible.parts[reply.committed.parts.length];
					if (partial)
						scope.metrics.observeChunk(
							partial.type === "text"
								? "text-delta"
								: partial.type === "reasoning"
									? "reasoning-delta"
									: "tool-input-start",
						);
					scope.emit(reply.visible, reply.committed);
				}
			});
			scope.signal.throwIfAborted();
			await pi.submit(input, {
				operationId: scope.id,
				whenBusy: "reject",
				entry: { kind: "builder.request", data: scope.id },
			});
			if (scope.signal.aborted) await pi.abort();
			const result = await pi.wait(scope.id);
			await watch.stop();
			const finalView = await session.watch({ min: 80 });
			const reply = projection.update(finalView.value);
			await finalView.stop();
			const row = this.db
				.exec<{ certified: string | null }>("SELECT certified FROM builder_runtime WHERE id=1")
				.toArray()[0];
			const proof = row?.certified && JSON.parse(row.certified);
			const certified = Boolean(
				proof && proof.id === scope.id && proof.stamp === (await scope.revision()),
			);
			return {
				result,
				reply,
				certified,
				shotId: certified ? proof.shotId : undefined,
				steps: scope.steps,
				toolNames: tools.map((t) => t.name),
			};
		} finally {
			await watch.stop();
		}
	}
}
