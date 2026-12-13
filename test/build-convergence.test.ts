import { describe, expect, it, vi } from "vitest";
import {
	BuildConvergence,
	formatDeferredRepairs,
	formatForcedRepair,
	mutationKey,
	type MutationScope,
} from "../src/worker/build-convergence.js";

function recordCompleteEvidence(convergence: BuildConvergence) {
	const observation = convergence.beginObservation();
	expect(observation).toBeDefined();
	convergence.recordPreviewCapture(observation!);
	convergence.recordValidation(observation!, { success: true });
	convergence.recordPreviewDelivery(observation!.revision);
}

describe("build convergence evidence", () => {
	it("uses stable keys to reuse an exact successful mutation", () => {
		const firstKey = mutationKey("settings_update", { theme: "dark", nested: { b: 2, a: 1 } });
		const secondKey = mutationKey("settings_update", { nested: { a: 1, b: 2 }, theme: "dark" });
		const convergence = new BuildConvergence();

		expect(firstKey).toBe(secondKey);
		convergence.recordMutationResult(firstKey, { success: true });
		expect(convergence.cachedMutationResult(secondKey)).toEqual({
			hit: true,
			value: { success: true },
		});

		const finishOtherMutation = convergence.beginMutation();
		finishOtherMutation();
		expect(convergence.cachedMutationResult(firstKey)).toEqual({ hit: false });
	});

	it("does not cache a result from an older parallel mutation revision", () => {
		const convergence = new BuildConvergence();
		const darkKey = mutationKey("settings_update", { theme: "dark" });
		const lightKey = mutationKey("settings_update", { theme: "light" });
		const finishDark = convergence.beginMutation();
		const darkRevision = convergence.currentRevision();
		const finishLight = convergence.beginMutation();
		const lightRevision = convergence.currentRevision();

		expect(convergence.recordMutationResult(darkKey, { success: true }, darkRevision)).toBe(false);
		finishDark();
		expect(convergence.recordMutationResult(lightKey, { success: true }, lightRevision)).toBe(true);
		finishLight();

		expect(convergence.cachedMutationResult(darkKey)).toEqual({ hit: false });
		expect(convergence.cachedMutationResult(lightKey)).toEqual({
			hit: true,
			value: { success: true },
		});
	});

	it("single-flights identical concurrent mutations", async () => {
		const convergence = new BuildConvergence();
		const key = mutationKey("settings_update", { theme: "dark" });
		let calls = 0;
		let release!: () => void;
		const operation = async () => {
			calls += 1;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { success: true, theme: "dark" };
		};

		const first = convergence.runMutation(operation, { key });
		const second = convergence.runMutation(operation, { key });
		await new Promise<void>((resolve) => queueMicrotask(resolve));
		expect(calls).toBe(1);
		release();

		await expect(Promise.all([first, second])).resolves.toEqual([
			{ success: true, theme: "dark" },
			{ success: true, theme: "dark", cached: true, changed: false },
		]);
		expect(calls).toBe(1);
		expect(convergence.currentRevision()).toBe(1);
	});

	it("does not cache partial batch success", async () => {
		const convergence = new BuildConvergence();
		const key = mutationKey("upload_media", { images: ["one", "two"] });
		let calls = 0;
		const operation = async () => {
			calls += 1;
			return { success: true, uploaded: 1, count: 2 };
		};

		await convergence.runMutation(operation, {
			key,
			cacheResult: (result) => result.uploaded === result.count,
		});
		await convergence.runMutation(operation, {
			key,
			cacheResult: (result) => result.uploaded === result.count,
		});

		expect(calls).toBe(2);
	});

	it("orders a fast cache probe after earlier queued mutations", async () => {
		const convergence = new BuildConvergence();
		const batchKey = mutationKey("create_entries_batch", { entries: ["one"] });
		convergence.recordMutationResult(batchKey, { success: true });
		let release!: () => void;
		const earlierMutation = convergence.runMutation(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { success: true };
		});
		const probe = convergence.reusedMutationResultQueued(batchKey);
		await new Promise<void>((resolve) => queueMicrotask(resolve));
		release();
		await earlierMutation;

		await expect(probe).resolves.toEqual({ hit: false });
	});

	it("accepts validation followed by a delivered preview for one stable revision", () => {
		const convergence = new BuildConvergence();

		recordCompleteEvidence(convergence);

		expect(convergence.hasCurrentValidation()).toBe(true);
		expect(convergence.hasCurrentPreviewDelivery()).toBe(true);
		expect(convergence.hasCompleteEvidence()).toBe(true);
	});

	it("does not accept preview delivery before validation without a later acknowledgement", () => {
		const convergence = new BuildConvergence();
		const observation = convergence.beginObservation()!;
		convergence.recordPreviewCapture(observation);
		convergence.recordPreviewDelivery(observation.revision);
		convergence.recordValidation(observation, { success: true });

		expect(convergence.hasCompleteEvidence()).toBe(false);

		convergence.recordPreviewDelivery(observation.revision);
		expect(convergence.hasCompleteEvidence()).toBe(true);
	});

	it("invalidates cached evidence as soon as a mutation begins", () => {
		const convergence = new BuildConvergence();
		recordCompleteEvidence(convergence);

		const finishMutation = convergence.beginMutation();

		expect(convergence.currentValidation()).toBeUndefined();
		expect(convergence.hasCurrentPreviewCapture()).toBe(false);
		expect(convergence.hasCompleteEvidence()).toBe(false);

		finishMutation();
		expect(convergence.beginObservation()).toEqual({ revision: 1 });
		expect(convergence.hasCompleteEvidence()).toBe(false);
	});

	it("runs a repeated change again and wants new evidence once the site is replaced", async () => {
		const convergence = new BuildConvergence();
		const key = mutationKey("write_file", { path: "src/pages/index.astro", content: "x" });
		const write = vi.fn(async () => ({ success: true, changed: true }));
		await convergence.runMutation(write, { key });
		recordCompleteEvidence(convergence);

		// A restore put the site back to its last checkpoint, without that write.
		convergence.noteSiteReplaced();

		// The validation was of the site before the restore.
		expect(convergence.hasCurrentValidation()).toBe(false);
		expect(convergence.hasCompleteEvidence()).toBe(false);
		await expect(convergence.runMutation(write, { key })).resolves.toEqual({
			success: true,
			changed: true,
		});
		expect(write).toHaveBeenCalledTimes(2);
	});

	it("rejects a check that started before an overlapping mutation", () => {
		const convergence = new BuildConvergence();
		const observation = convergence.beginObservation()!;

		const finishMutation = convergence.beginMutation();
		expect(convergence.recordValidation(observation, { success: true })).toBe(false);
		finishMutation();
		expect(convergence.hasCurrentValidation()).toBe(false);
	});

	it("does not start a check while a mutation is already in flight", () => {
		const convergence = new BuildConvergence();
		const finishMutation = convergence.beginMutation();

		expect(convergence.beginObservation()).toBeUndefined();

		finishMutation();
		expect(convergence.beginObservation()).toEqual({ revision: 1 });
	});

	it("makes mutation completion idempotent", () => {
		const convergence = new BuildConvergence();
		const finishMutation = convergence.beginMutation();

		finishMutation();
		finishMutation();

		expect(convergence.beginObservation()).toEqual({ revision: 1 });
	});
});

describe("build failure repair", () => {
	it("stops requiring a repair after three failed forced attempts", () => {
		const convergence = new BuildConvergence();
		const failure = {
			key: "content\0posts\0rye",
			toolName: "content_create",
			error: "[VALIDATION_ERROR] body: required",
		};
		convergence.recordUnresolvedFailure(failure);

		for (let attempt = 0; attempt < 3; attempt++) {
			expect(convergence.nextUnresolvedFailure()).toEqual(failure);
			convergence.noteForcedRecovery(failure.key);
			convergence.recordUnresolvedFailure(failure);
			convergence.finishStep({
				toolResults: [{ toolName: failure.toolName, output: { success: false } }],
			});
		}

		expect(convergence.hasUnresolvedFailures()).toBe(false);
		expect(convergence.abandonedFailures()).toEqual([failure]);
		expect(formatDeferredRepairs(convergence)).toContain("body: required");
		expect(formatDeferredRepairs(convergence)).toContain("final summary");
	});

	it("spends one forced-repair budget per batch, even when several items remain unresolved", () => {
		const convergence = new BuildConvergence();
		const failures = ["hero.jpg", "gallery.jpg", "cover.jpg"].map((name) => ({
			key: `media\0${name}`,
			toolName: "upload_media",
			error: "HTTP 503",
		}));
		for (const failure of failures) convergence.recordUnresolvedFailure(failure);

		for (let attempt = 0; attempt < 3; attempt++) {
			const failure = convergence.nextUnresolvedFailure();
			expect(failure).toEqual(failures[0]);
			convergence.noteForcedRecovery(failure!.key);
			for (const failed of failures) convergence.recordUnresolvedFailure(failed);
			convergence.finishStep({
				toolResults: [{ toolName: "upload_media", output: { success: false } }],
			});
		}

		expect(convergence.hasUnresolvedFailures()).toBe(false);
		expect(convergence.abandonedFailures()).toEqual(failures);
	});

	it("keeps a bypassed repair visible without forcing a possible duplicate", () => {
		const convergence = new BuildConvergence();
		const failure = {
			key: "content\0posts\0rye",
			toolName: "content_create",
			error: "[VALIDATION_ERROR] title",
		};
		convergence.recordUnresolvedFailure(failure);
		convergence.noteForcedRecovery(failure.key);
		// The call creates a different entry, leaving rye unresolved.
		convergence.finishStep({
			toolResults: [{ toolName: failure.toolName, output: { success: true } }],
		});

		expect(convergence.hasUnresolvedFailures()).toBe(false);
		expect(convergence.abandonedFailures()).toEqual([]);
		expect(convergence.bypassedRepairs()).toEqual([failure]);
		expect(formatDeferredRepairs(convergence)).toContain("title");
		expect(formatDeferredRepairs(convergence)).toContain("before creating");

		convergence.resolveUnresolvedFailure(failure.key);
		expect(formatDeferredRepairs(convergence)).toBeUndefined();
	});

	it("keeps counting forced attempts when a bypassed repair fails again", () => {
		const convergence = new BuildConvergence();
		const failure = {
			key: "content\0posts\0rye",
			toolName: "content_create",
			error: "[VALIDATION_ERROR] title",
		};
		convergence.recordUnresolvedFailure(failure);
		for (let attempt = 0; attempt < 3; attempt++) {
			expect(convergence.nextUnresolvedFailure()).toEqual(failure);
			convergence.noteForcedRecovery(failure.key);
			convergence.finishStep({
				toolResults: [{ toolName: failure.toolName, output: { success: true } }],
			});
			convergence.recordUnresolvedFailure(failure);
		}

		expect(convergence.hasUnresolvedFailures()).toBe(false);
		expect(convergence.abandonedFailures()).toEqual([failure]);
	});

	it("budgets one-entry repairs separately", () => {
		const convergence = new BuildConvergence();
		const failures = ["rye", "sourdough", "focaccia", "brioche"].map((name) => ({
			key: `content\0posts\0${name}`,
			toolName: "content_create",
			error: "[VALIDATION_ERROR] body: required",
		}));
		for (const failure of failures) convergence.recordUnresolvedFailure(failure);

		for (const failure of failures) {
			expect(convergence.nextUnresolvedFailure()).toEqual(failure);
			convergence.noteForcedRecovery(failure.key);
			convergence.resolveUnresolvedFailure(failure.key);
			convergence.finishStep({
				toolResults: [{ toolName: failure.toolName, output: { success: true } }],
			});
		}

		expect(convergence.hasUnresolvedFailures()).toBe(false);
		expect(convergence.abandonedFailures()).toEqual([]);
	});

	it("identifies the entry even when another repair has the same error", () => {
		const convergence = new BuildConvergence();
		for (const name of ["rye", "sourdough"]) {
			convergence.recordUnresolvedFailure({
				key: `content\0posts\0\0${name}`,
				toolName: "content_create",
				error: "[VALIDATION_ERROR] body: required",
			});
		}

		expect(formatForcedRepair(convergence.nextUnresolvedFailure()!)).toBe(
			"Repair this failure now with content_create, for posts / rye: [VALIDATION_ERROR] body: required",
		);
	});

	it("keeps a failure re-reported by a partly successful batch", () => {
		const convergence = new BuildConvergence();
		const failure = { key: "media\0hero.jpg", toolName: "upload_media", error: "HTTP 404" };
		convergence.recordUnresolvedFailure(failure);
		convergence.noteForcedRecovery(failure.key);
		convergence.recordUnresolvedFailure(failure);
		convergence.finishStep({
			toolResults: [{ toolName: failure.toolName, output: { success: true, uploaded: 2 } }],
		});

		expect(convergence.nextUnresolvedFailure()).toEqual(failure);
		expect(convergence.bypassedRepairs()).toEqual([]);
	});

	it("starts a new repair budget once the earlier failure is resolved", () => {
		const convergence = new BuildConvergence();
		const failure = { key: "media\0hero.jpg", toolName: "upload_media", error: "HTTP 404" };
		convergence.recordUnresolvedFailure(failure);
		convergence.noteForcedRecovery(failure.key);
		convergence.resolveUnresolvedFailure(failure.key);
		convergence.recordUnresolvedFailure(failure);

		for (let attempt = 0; attempt < 3; attempt++) {
			expect(convergence.nextUnresolvedFailure()).toEqual(failure);
			convergence.noteForcedRecovery(failure.key);
			convergence.finishStep({
				toolResults: [{ toolName: failure.toolName, output: { success: false } }],
			});
		}
		expect(convergence.hasUnresolvedFailures()).toBe(false);
	});
});

describe("stopped build mutations", () => {
	it("does not start a queued mutation after the turn is cancelled", async () => {
		const controller = new AbortController();
		const convergence = new BuildConvergence(controller.signal);
		let startFirst!: () => void;
		let finishFirst!: () => void;
		const started = new Promise<void>((resolve) => (startFirst = resolve));
		const finishing = new Promise<void>((resolve) => (finishFirst = resolve));
		const first = convergence.runMutation(async () => {
			startFirst();
			await finishing;
			return "first finished";
		});
		await started;
		const secondAction = vi.fn(async () => "second finished");
		const second = convergence.runMutation(secondAction);
		controller.abort();
		finishFirst();
		await expect(first).resolves.toBe("first finished");
		await expect(second).rejects.toThrow();
		expect(secondAction).not.toHaveBeenCalled();
	});
});

describe("script mutation windows", () => {
	it("leaves a read-only program's revision and evidence alone", async () => {
		const convergence = new BuildConvergence();
		recordCompleteEvidence(convergence);

		const result = await convergence.runScript(async () => ({ success: true, read: 3 }));

		expect(result).toEqual({ success: true, read: 3 });
		expect(convergence.currentRevision()).toBe(0);
		expect(convergence.hasCompleteEvidence()).toBe(true);
	});

	it("advances the revision once for a program's mutations and blocks observations until it ends", async () => {
		const convergence = new BuildConvergence();
		let observedDuring: unknown = "unset";

		await convergence.runScript(async (scope) => {
			await scope.runMutation(async () => ({ success: true }));
			await scope.runConditionalMutation(async () => ({
				changed: true as const,
				operation: async () => ({ success: true }),
			}));
			await scope.runMutation(async () => ({ success: true }));
			observedDuring = convergence.beginObservation();
			return { success: true };
		});

		expect(convergence.currentRevision()).toBe(1);
		expect(observedDuring).toBeUndefined();
		expect(convergence.beginObservation()).toEqual({ revision: 1 });
	});

	it("queues a direct mutation behind a running program without deadlocking inner calls", async () => {
		const convergence = new BuildConvergence();
		const order: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const script = convergence.runScript(async (scope) => {
			await scope.runMutation(async () => order.push("inner-1"));
			await gate;
			await scope.runMutation(async () => order.push("inner-2"));
			expect(await scope.reusedMutationResultQueued("any")).toEqual({ hit: false });
			return { success: true };
		});
		const direct = convergence.runMutation(async () => {
			order.push("direct");
			return { success: true };
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		release();
		await Promise.all([script, direct]);

		expect(order).toEqual(["inner-1", "inner-2", "direct"]);
		expect(convergence.currentRevision()).toBe(2);
	});

	it("runs a program's parallel mutations one at a time, as direct calls run", async () => {
		const convergence = new BuildConvergence();
		const order: string[] = [];
		const mutation = (name: string) => async () => {
			order.push(`${name}:start`);
			await new Promise((resolve) => setTimeout(resolve, 5));
			order.push(`${name}:end`);
			return { success: true };
		};

		await convergence.runScript(async (scope) => {
			await Promise.all([
				scope.runMutation(mutation("a")),
				scope.runConditionalMutation(async () => ({
					changed: true as const,
					operation: mutation("b"),
				})),
				scope.runMutation(mutation("c")),
			]);
			return { success: true };
		});

		expect(order).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
		expect(convergence.currentRevision()).toBe(1);
	});

	it("keeps running a program's queued mutations after one rejects", async () => {
		const convergence = new BuildConvergence();

		const outcomes = await convergence.runScript(async (scope) =>
			Promise.allSettled([
				scope.runMutation(async () => {
					throw new Error("CMS unavailable");
				}),
				scope.runMutation(async () => "second"),
			]),
		);

		expect(outcomes).toEqual([
			{ status: "rejected", reason: new Error("CMS unavailable") },
			{ status: "fulfilled", value: "second" },
		]);
	});

	it("reuses an identical successful program and never a failed one", async () => {
		const convergence = new BuildConvergence();
		const runs: string[] = [];
		const program = (outcome: boolean) => async (scope: MutationScope) => {
			await scope.runMutation(async () => runs.push("ran"));
			return { success: outcome };
		};

		await convergence.runScript(program(true), { key: "script-a" });
		await expect(convergence.runScript(program(true), { key: "script-a" })).resolves.toMatchObject({
			cached: true,
			changed: false,
		});
		await convergence.runScript(program(false), { key: "script-b" });
		await convergence.runScript(program(false), { key: "script-b" });

		expect(runs).toHaveLength(3);
	});

	it("refuses to start a program after Stop", async () => {
		const controller = new AbortController();
		const convergence = new BuildConvergence(controller.signal);
		controller.abort();

		await expect(
			convergence.runScript(async (scope) => scope.runMutation(async () => "ran")),
		).rejects.toThrow();
		expect(convergence.currentRevision()).toBe(0);
	});
});
