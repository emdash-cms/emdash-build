export interface BuildObservation {
	revision: number;
}

interface RevisionEvent {
	revision: number;
	order: number;
}

export interface UnresolvedBuildFailure {
	key: string;
	toolName: string;
	error: string;
}

function canonicalJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalJson);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => [key, canonicalJson(child)]),
	);
}

/**
 * Forced repair steps per unresolved failure. A retry that changes the
 * failure's identity (a new title or filename) never resolves the original
 * key, and forcing it on every step would run the turn to its step cap.
 */
const MAX_FORCED_RECOVERY_STEPS = 3;
/** Tools whose one call retries all of their failures at once, such as an image batch. */
const BATCH_REPAIR_TOOLS = new Set(["upload_media"]);

function reportsFailure(result: unknown): boolean {
	return (
		result !== null &&
		typeof result === "object" &&
		(result as { success?: unknown }).success === false
	);
}

/**
 * A write that stopped before it reached the site or the CMS. Thrown only
 * before a tool's single mutation starts, or by the CMS client for a call it
 * never dispatched, so it cannot have changed anything. That holds only while
 * each tool enqueues one mutation before writing and every CMS write goes
 * through `CmsClient.call`, which reports sends to `SiteActions`.
 */
export class UnsentWriteError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "UnsentWriteError";
	}
}

export function mutationKey(toolName: string, input: unknown): string {
	return `${toolName}\0${JSON.stringify(canonicalJson(input))}`;
}

/** The mutation surface a tool needs; a script run hands its tools a scoped one. */
export type MutationScope = Pick<
	BuildConvergence,
	| "runMutation"
	| "runConditionalMutation"
	| "reusedMutationResultQueued"
	| "recordUnresolvedFailure"
	| "resolveUnresolvedFailure"
>;

export interface SavedBuildProgress {
	revision: number;
	unresolved: UnresolvedBuildFailure[];
	bypassed: UnresolvedBuildFailure[];
	attempts: [string, number][];
	forced?: { key: string; toolName: string };
	recorded: string[];
}

export interface ScriptScope extends MutationScope {
	/** Whether an inner mutation has started. */
	readonly mutated: boolean;
}

/**
 * Turn-local evidence for the site revision currently being built.
 *
 * Mutations advance the revision before touching the site. Validation and
 * preview observations are accepted only when no mutation overlaps them, so
 * parallel tool calls cannot certify partially changed output.
 */
export class BuildConvergence {
	private revision = 0;
	private mutationsInFlight = 0;
	private eventOrder = 0;
	private validationResult?: { revision: number; output: unknown };
	private validation?: RevisionEvent & { output: unknown };
	private previewCaptureRevision?: number;
	private previewDelivery?: RevisionEvent;
	private mutationResults = new Map<string, unknown>();
	private mutationTail: Promise<void> = Promise.resolve();
	private unresolvedFailures = new Map<string, UnresolvedBuildFailure>();
	private forcedRecoveries = new Map<string, number>();
	private readonly bypassedFailures = new Map<string, UnresolvedBuildFailure>();
	/** The failure the current step was forced to repair, and failures it recorded again. */
	private forcedStep?: { key: string; toolName: string };
	private rerecordedFailures = new Set<string>();

	constructor(private readonly abortSignal?: AbortSignal) {}

	snapshot(): SavedBuildProgress {
		return {
			revision: this.revision,
			unresolved: [...this.unresolvedFailures.values()],
			bypassed: this.bypassedRepairs(),
			attempts: [...this.forcedRecoveries],
			forced: this.forcedStep,
			recorded: [...this.rerecordedFailures],
		};
	}

	/** On a new instance validation and preview evidence must be earned again. */
	restore(progress: SavedBuildProgress) {
		this.revision = progress.revision;
		for (const failure of progress.unresolved) this.unresolvedFailures.set(failure.key, failure);
		for (const failure of progress.bypassed) this.bypassedFailures.set(failure.key, failure);
		this.forcedRecoveries = new Map(progress.attempts);
		this.forcedStep = progress.forced;
		this.rerecordedFailures = new Set(progress.recorded);
	}

	currentRevision(): number {
		return this.revision;
	}

	waitForIdle(): Promise<void> {
		return this.mutationTail;
	}

	cachedMutationResult<T>(key: string): { hit: true; value: T } | { hit: false } {
		if (!this.mutationResults.has(key)) return { hit: false };
		return { hit: true, value: this.mutationResults.get(key) as T };
	}

	reusedMutationResult<T>(key: string): { hit: true; value: T } | { hit: false } {
		const cached = this.cachedMutationResult<T>(key);
		return cached.hit ? { hit: true, value: this.cachedNoChange(cached.value) } : cached;
	}

	reusedMutationResultQueued<T>(key: string): Promise<{ hit: true; value: T } | { hit: false }> {
		return this.enqueueMutation(async () => this.reusedMutationResult<T>(key));
	}

	recordMutationResult<T>(key: string, value: T, revision = this.revision): boolean {
		if (revision !== this.revision || this.mutationsInFlight > 1) return false;
		this.mutationResults.clear();
		this.mutationResults.set(key, value);
		return true;
	}

	runMutation<T>(
		operation: () => Promise<T>,
		options: {
			key?: string;
			cacheResult?: (result: T) => boolean;
		} = {},
	): Promise<T> {
		return this.enqueueMutation(async () => {
			if (options.key) {
				const cached = this.reusedMutationResult<T>(options.key);
				if (cached.hit) return cached.value;
			}
			return this.executeMutation(operation, options);
		});
	}

	runConditionalMutation<T>(
		prepare: () => Promise<
			{ changed: false; result: T } | { changed: true; operation: () => Promise<T> }
		>,
		options: {
			key?: string;
			cacheResult?: (result: T) => boolean;
		} = {},
	): Promise<T> {
		return this.enqueueMutation(async () => {
			if (options.key) {
				const cached = this.reusedMutationResult<T>(options.key);
				if (cached.hit) return cached.value;
			}
			const prepared = await prepare();
			this.abortSignal?.throwIfAborted();
			if (!prepared.changed) return prepared.result;
			return this.executeMutation(prepared.operation, options);
		});
	}

	/**
	 * One mutation window for a whole program of tool calls. It holds the
	 * mutation lane, advances the revision once when the first inner mutation
	 * starts, and keeps observations out until `operation` (including any sync
	 * it performs) settles. Inner calls use `scope`, which never re-enters the
	 * lane, so they cannot deadlock behind the program itself; they still run
	 * one at a time, as direct calls do.
	 */
	runScript<T>(
		operation: (scope: ScriptScope) => Promise<T>,
		options: { key?: string; cacheResult?: (result: T) => boolean } = {},
	): Promise<T> {
		return this.enqueueMutation(async () => {
			if (options.key) {
				const cached = this.reusedMutationResult<T>(options.key);
				if (cached.hit) return cached.value;
			}
			let finish: (() => void) | undefined;
			let revision = this.revision;
			const begin = () => {
				this.abortSignal?.throwIfAborted();
				if (finish) return;
				finish = this.beginMutation();
				revision = this.revision;
			};
			let innerTail: Promise<unknown> = Promise.resolve();
			const serial = <R>(run: () => Promise<R>): Promise<R> => {
				const scheduled = innerTail.then(run, run);
				innerTail = scheduled.catch(() => undefined);
				return scheduled;
			};
			const scope: ScriptScope = {
				get mutated() {
					return finish !== undefined;
				},
				runMutation: <R>(mutation: () => Promise<R>) =>
					serial(async () => {
						begin();
						return mutation();
					}),
				runConditionalMutation: <R>(
					prepare: () => Promise<
						{ changed: false; result: R } | { changed: true; operation: () => Promise<R> }
					>,
				) =>
					serial(async () => {
						const prepared = await prepare();
						if (!prepared.changed) return prepared.result;
						begin();
						return prepared.operation();
					}),
				reusedMutationResultQueued: async () => ({ hit: false as const }),
				recordUnresolvedFailure: (failure) => this.recordUnresolvedFailure(failure),
				resolveUnresolvedFailure: (key) => this.resolveUnresolvedFailure(key),
			};
			try {
				const result = await operation(scope);
				if (
					finish &&
					options.key &&
					!reportsFailure(result) &&
					(options.cacheResult?.(result) ?? true)
				) {
					this.recordMutationResult(options.key, result, revision);
				}
				return result;
			} finally {
				finish?.();
			}
		});
	}

	private executeMutation<T>(
		operation: () => Promise<T>,
		options: { key?: string; cacheResult?: (result: T) => boolean },
	): Promise<T> {
		const finish = this.beginMutation();
		const revision = this.currentRevision();
		return operation()
			.then((result) => {
				if (options.key && !reportsFailure(result) && (options.cacheResult?.(result) ?? true)) {
					this.recordMutationResult(options.key, result, revision);
				}
				return result;
			})
			.finally(finish);
	}

	private enqueueMutation<T>(run: () => Promise<T>): Promise<T> {
		const guardedRun = () => {
			if (this.abortSignal?.aborted) throw new UnsentWriteError(this.abortSignal.reason);
			return run();
		};
		const scheduled = this.mutationTail.then(guardedRun, guardedRun);
		this.mutationTail = scheduled.then(
			() => undefined,
			() => undefined,
		);
		return scheduled;
	}

	private cachedNoChange<T>(value: T): T {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
		return { ...value, cached: true, changed: false } as T;
	}

	beginMutation(): () => void {
		// Exact-result reuse applies only to consecutive repeats. A different
		// mutation may make the same later input meaningful again (publish,
		// unpublish, then publish), so starting real work clears prior entries.
		this.mutationResults.clear();
		this.revision += 1;
		this.mutationsInFlight += 1;
		let finished = false;
		return () => {
			if (finished) return;
			finished = true;
			this.mutationsInFlight = Math.max(0, this.mutationsInFlight - 1);
		};
	}

	/**
	 * A restore put the site back to its last checkpoint: no earlier result or
	 * check describes it any more, so a repeated change runs again and the site
	 * needs validating again.
	 */
	noteSiteReplaced(): void {
		this.mutationResults.clear();
		this.revision += 1;
	}

	beginObservation(): BuildObservation | undefined {
		if (this.mutationsInFlight > 0) return undefined;
		return { revision: this.revision };
	}

	isObservationCurrent(observation: BuildObservation): boolean {
		return observation.revision === this.revision && this.mutationsInFlight === 0;
	}

	recordValidation<T>(observation: BuildObservation, output: T): boolean {
		return this.recordValidationResult(observation, output, true);
	}

	recordValidationResult<T>(observation: BuildObservation, output: T, success: boolean): boolean {
		if (!this.isObservationCurrent(observation)) return false;
		this.validationResult = { revision: observation.revision, output };
		if (success) {
			this.validation = {
				revision: observation.revision,
				order: ++this.eventOrder,
				output,
			};
		} else {
			this.validation = undefined;
		}
		return true;
	}

	currentValidationResult<T>(): T | undefined {
		if (
			!this.validationResult ||
			this.validationResult.revision !== this.revision ||
			this.mutationsInFlight > 0
		) {
			return undefined;
		}
		return this.validationResult.output as T;
	}

	currentValidation<T>(): T | undefined {
		if (
			!this.validation ||
			this.validation.revision !== this.revision ||
			this.mutationsInFlight > 0
		) {
			return undefined;
		}
		return this.validation.output as T;
	}

	hasCurrentValidation(): boolean {
		return this.currentValidation() !== undefined;
	}

	recordPreviewCapture(observation: BuildObservation): boolean {
		if (!this.isObservationCurrent(observation)) return false;
		this.previewCaptureRevision = observation.revision;
		return true;
	}

	hasCurrentPreviewCapture(): boolean {
		return this.previewCaptureRevision === this.revision && this.mutationsInFlight === 0;
	}

	clearPreviewCapture(): void {
		this.previewCaptureRevision = undefined;
		this.previewDelivery = undefined;
	}

	recordPreviewDelivery(revision: number): boolean {
		if (
			revision !== this.revision ||
			this.previewCaptureRevision !== revision ||
			this.mutationsInFlight > 0
		) {
			return false;
		}
		this.previewDelivery = {
			revision,
			order: ++this.eventOrder,
		};
		return true;
	}

	hasCurrentPreviewDelivery(): boolean {
		return this.previewDelivery?.revision === this.revision && this.mutationsInFlight === 0;
	}

	hasCompleteEvidence(): boolean {
		return Boolean(
			this.validation &&
			this.previewDelivery &&
			this.validation.revision === this.revision &&
			this.previewDelivery.revision === this.revision &&
			this.previewDelivery.order > this.validation.order &&
			this.mutationsInFlight === 0,
		);
	}

	recordUnresolvedFailure(failure: UnresolvedBuildFailure): void {
		this.rerecordedFailures.add(failure.key);
		this.unresolvedFailures.set(failure.key, failure);
		this.bypassedFailures.delete(failure.key);
	}

	resolveUnresolvedFailure(key: string): void {
		this.unresolvedFailures.delete(key);
		this.forcedRecoveries.delete(key);
		this.bypassedFailures.delete(key);
	}

	/** Failures a successful forced call went around; they are no longer forced. */
	bypassedRepairs(): UnresolvedBuildFailure[] {
		return [...this.bypassedFailures.values()];
	}

	private isAbandoned(failure: UnresolvedBuildFailure): boolean {
		return (this.forcedRecoveries.get(failure.key) ?? 0) >= MAX_FORCED_RECOVERY_STEPS;
	}

	/** Failures still worth forcing a repair for; abandoned ones no longer block completion. */
	hasUnresolvedFailures(): boolean {
		return this.nextUnresolvedFailure() !== undefined;
	}

	nextUnresolvedFailure(): UnresolvedBuildFailure | undefined {
		for (const failure of this.unresolvedFailures.values()) {
			if (!this.isAbandoned(failure)) return failure;
		}
		return undefined;
	}

	/**
	 * A step is about to force a repair of this failure. It counts against that
	 * failure, and against every failure of a batch tool, whose one call
	 * retries them all; one-entry tools repair one failure per call.
	 */
	noteForcedRecovery(key: string): void {
		const forced = this.unresolvedFailures.get(key);
		if (!forced) return;
		const batch = BATCH_REPAIR_TOOLS.has(forced.toolName);
		for (const failure of this.unresolvedFailures.values()) {
			if (failure.key !== key && !(batch && failure.toolName === forced.toolName)) continue;
			this.forcedRecoveries.set(failure.key, (this.forcedRecoveries.get(failure.key) ?? 0) + 1);
		}
		this.forcedStep = { key, toolName: forced.toolName };
		this.rerecordedFailures.clear();
	}

	/** Failures that stayed unresolved through every forced repair step. */
	abandonedFailures(): UnresolvedBuildFailure[] {
		return [...this.unresolvedFailures.values()].filter((failure) => this.isAbandoned(failure));
	}

	/**
	 * A forced call that succeeded without resolving its failure went around
	 * it: a retry under a new identity (a new title, say) or a different item
	 * altogether. Forcing it again could create a duplicate, so it stops
	 * blocking, but it stays in front of the model to check or report.
	 */
	finishStep(step: { toolResults: readonly { toolName: string; output: unknown }[] }): void {
		const forced = this.forcedStep;
		const rerecorded = this.rerecordedFailures;
		this.forcedStep = undefined;
		this.rerecordedFailures = new Set();
		if (!forced || rerecorded.has(forced.key)) return;
		const results = step.toolResults.filter((result) => result.toolName === forced.toolName);
		const failure = this.unresolvedFailures.get(forced.key);
		if (failure && results.length > 0 && !results.some((result) => reportsFailure(result.output))) {
			// Its forced steps still count, should it fail again.
			this.unresolvedFailures.delete(forced.key);
			this.bypassedFailures.set(forced.key, failure);
		}
	}
}

export const PREVIEW_IMAGE_CAPTION =
	"Current preview screenshot. Review layout, spacing, alignment, colour/contrast, whether images loaded, any empty or broken sections, and how well it matches the brief. If anything looks off, fix it and look again.";

const ABANDONED_REPAIR_NOTE =
	"The builder stopped requiring repairs for these failures after three attempts. Fix them if you can; otherwise say in your final summary what is still missing:";
const BYPASSED_REPAIR_NOTE =
	"A later call of the same tool succeeded, but not as these failed calls; one may have been retried under another name or slug. Check each is covered (for example with content_list) before creating it again; otherwise say in your final summary what is still missing:";

export function formatForcedRepair(failure: UnresolvedBuildFailure): string {
	const subject = failure.key.split("\0").slice(1).filter(Boolean).join(" / ");
	return `Repair this failure now with ${failure.toolName}${subject ? `, for ${subject}` : ""}: ${failure.error.slice(0, 200)}`;
}

export function formatDeferredRepairs(convergence: BuildConvergence): string | undefined {
	const section = (note: string, failures: UnresolvedBuildFailure[]) =>
		failures.length === 0
			? []
			: [
					note,
					...failures
						.slice(0, 5)
						.map((failure) => `- ${failure.toolName}: ${failure.error.slice(0, 200)}`),
				];
	const lines = [
		...section(ABANDONED_REPAIR_NOTE, convergence.abandonedFailures()),
		...section(BYPASSED_REPAIR_NOTE, convergence.bypassedRepairs()),
	];
	return lines.length ? lines.join("\n") : undefined;
}
