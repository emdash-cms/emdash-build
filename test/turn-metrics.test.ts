import { describe, expect, it } from "vitest";
import { TurnMetrics, timeSync, turnMetricsForState } from "../src/worker/turn-metrics.js";

function usage(input: number, cacheRead: number, output: number, reasoning: number) {
	return {
		inputTokens: input,
		inputTokenDetails: {
			noCacheTokens: input - cacheRead,
			cacheReadTokens: cacheRead,
			cacheWriteTokens: 0,
		},
		outputTokens: output,
		outputTokenDetails: { textTokens: output - reasoning, reasoningTokens: reasoning },
		totalTokens: input + output,
	};
}

function clock(start = 1_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

function newMetrics(now: () => number = Date.now) {
	return new TurnMetrics({
		turnId: "turn-1",
		kind: "initial-build",
		resumed: false,
		model: "test-model",
		stepCap: 256,
		now,
	});
}

describe("turn metrics", () => {
	it("adds up tokens and tool outcomes across the turn", () => {
		const metrics = newMetrics();
		metrics.onStep({ usage: usage(1_000, 200, 300, 120) });
		metrics.onToolCallFinish({
			toolCall: { toolCallId: "1", toolName: "write_file" },
			durationMs: 15,
			success: true,
			output: { success: true },
		});
		metrics.onToolCallFinish({
			toolCall: { toolCallId: "2", toolName: "exec" },
			durationMs: 7,
			success: true,
			output: { success: false },
		});
		metrics.onToolCallFinish({
			toolCall: { toolCallId: "3", toolName: "explode" },
			durationMs: 2,
			success: false,
		});
		metrics.onStep({ usage: usage(1_500, 1_000, 50, 10) });
		metrics.modelFinished("stop");

		expect(metrics.finish("finished")).toMatchObject({
			outcome: "finished",
			finishReason: "stop",
			steps: 2,
			tokens: { input: 2_500, cachedInput: 1_200, output: 350, reasoning: 130 },
			peakInputTokens: 1_500,
			stepCapReached: false,
			tools: {
				write_file: { calls: 1, ms: 15, failures: 0 },
				exec: { calls: 1, ms: 7, failures: 1 },
				explode: { calls: 1, ms: 2, failures: 1 },
			},
		});
	});

	it("keeps the reported usage when the model errors after an earlier step", () => {
		const metrics = newMetrics();
		metrics.onStep({ usage: usage(100, 0, 10, 0) });
		metrics.onStep({ usage: usage(40_000, 0, 5, 0) });
		metrics.noteError(new Error("gateway unavailable"));

		expect(metrics.finish("error", { error: new Error("turn ended") })).toMatchObject({
			outcome: "error",
			error: "gateway unavailable",
			steps: 2,
			tokens: { input: 40_100, output: 15 },
		});
	});

	it("records a stopped turn once", () => {
		const metrics = newMetrics();
		metrics.onStep({ usage: usage(100, 0, 10, 0) });

		expect(metrics.finish("stopped")).toMatchObject({ outcome: "stopped", steps: 1 });
		expect(metrics.finish("finished")).toBeNull();
	});

	it("keys tools by name without touching object prototypes", () => {
		const metrics = newMetrics();
		metrics.onToolCallFinish({
			toolCall: { toolCallId: "x", toolName: "__proto__" },
			durationMs: 0,
			success: false,
		});
		const record = metrics.finish("finished");

		expect(Object.hasOwn(record!.tools, "__proto__")).toBe(true);
		expect(JSON.parse(JSON.stringify(record)).tools.__proto__).toEqual({
			calls: 1,
			ms: 0,
			failures: 1,
		});
		expect(({} as { calls?: unknown }).calls).toBeUndefined();
	});

	it("times setup and sync work", async () => {
		const time = clock();
		const metrics = new TurnMetrics({
			turnId: "turn-1",
			kind: "initial-build",
			resumed: false,
			model: "test-model",
			stepCap: 256,
			startedAt: 500,
			now: time.now,
		});
		time.advance(4_000);
		metrics.streamStarted({ promptChars: 17_000, toolCount: 45 });

		await timeSync(metrics, "backup", async () => time.advance(3_000));
		await timeSync(metrics, "previewRefresh", async () => time.advance(500));
		await expect(
			timeSync(metrics, "backup", async () => {
				time.advance(1_000);
				throw new Error("push failed");
			}),
		).rejects.toThrow("push failed");
		// No active turn: the work still runs.
		expect(await timeSync(undefined, "backup", async () => "ran")).toBe("ran");

		expect(metrics.finish("finished", { finishReason: "stop" })).toMatchObject({
			turnId: "turn-1",
			kind: "initial-build",
			model: "test-model",
			promptChars: 17_000,
			toolCount: 45,
			startedAt: 500,
			setupMs: 4_500,
			wallMs: 9_000,
			finalSaveMs: null,
			// The final save runs after the model; sync only covers work inside tools.
			sync: { backup: { count: 2, ms: 4_000 }, previewRefresh: { count: 1, ms: 500 } },
		});
	});

	it("counts entry-text model calls separately from the turn's own steps", () => {
		const metrics = newMetrics();
		const bodyUsage = {
			inputTokens: 300,
			inputTokenDetails: { noCacheTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
			outputTokens: 900,
			outputTokenDetails: { textTokens: 400, reasoningTokens: 500 },
			totalTokens: 1_200,
		};
		metrics.addSubcall(bodyUsage);
		metrics.addSubcall(bodyUsage);

		expect(metrics.finish("finished")).toMatchObject({
			steps: 0,
			tokens: { input: 0, output: 0 },
			subcalls: { calls: 2, tokens: { input: 600, output: 1_800, reasoning: 1_000 } },
		});
	});

	it("flags a turn cut off by the step cap and shortens long errors", () => {
		const stepUsage = {
			inputTokens: 10,
			inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
			outputTokens: 1,
			outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
			totalTokens: 11,
		};
		const twoSteps = () => {
			const metrics = new TurnMetrics({
				turnId: "turn-2",
				kind: "follow-up",
				resumed: true,
				model: "test-model",
				stepCap: 2,
			});
			metrics.onStep({ usage: stepUsage });
			metrics.onStep({ usage: stepUsage });
			return metrics;
		};

		expect(twoSteps().finish("finished", { finishReason: "tool-calls" })).toMatchObject({
			kind: "follow-up",
			resumed: true,
			stepCapReached: true,
		});
		// The last allowed step ended on its own.
		expect(twoSteps().finish("finished", { finishReason: "stop" })?.stepCapReached).toBe(false);
		const failed = twoSteps().finish("error", { error: new Error("x".repeat(1_000)) });
		expect(failed?.error?.length).toBe(300);
	});
});

describe("step timing", () => {
	const stepUsage = (reasoning: number) => ({
		inputTokens: 1_000,
		inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 },
		outputTokens: 300,
		outputTokenDetails: { textTokens: 300 - reasoning, reasoningTokens: reasoning },
		totalTokens: 1_300,
	});

	it("times each step's wait for its first chunk and first output", () => {
		const time = clock();
		const metrics = newMetrics(time.now);
		metrics.stepStarted({ effort: "high" });
		time.advance(300);
		metrics.noteModelResponse(200, { step: true });
		time.advance(1_700);
		metrics.observeChunk("reasoning-delta");
		time.advance(9_000);
		metrics.observeChunk("reasoning-delta");
		metrics.observeChunk("tool-input-start");
		time.advance(1_000);
		metrics.observeChunk("tool-call");
		time.advance(3_000);
		// Tool results stream after the model finished; they are not model output.
		metrics.observeChunk("tool-result");
		metrics.onStep({ usage: stepUsage(250) });

		metrics.stepStarted({ effort: "medium" });
		// A retried attempt: its backoff is part of the wait, and `attempts` says so.
		metrics.noteModelResponse(429, { step: true });
		time.advance(400);
		metrics.noteModelResponse(200, { step: true });
		time.advance(100);
		metrics.observeChunk("text-delta");
		metrics.onStep({ usage: stepUsage(20) });

		const record = metrics.finish("finished");
		expect(record?.stepTimings).toEqual([
			{
				effort: "high",
				attempts: 1,
				firstByteMs: 300,
				firstChunkMs: 2_000,
				firstOutputMs: 11_000,
				ms: 15_000,
				tokens: { input: 1_000, cachedInput: 800, output: 300, reasoning: 250 },
			},
			{
				effort: "medium",
				attempts: 2,
				firstByteMs: 400,
				firstChunkMs: 500,
				firstOutputMs: 500,
				ms: 500,
				tokens: { input: 1_000, cachedInput: 800, output: 300, reasoning: 20 },
			},
		]);
		expect(record?.modelWaitMs).toBe(11_500);
	});

	it("times a step's first chunk from the model's output, not the stream's step markers", () => {
		const time = clock();
		const metrics = newMetrics(time.now);
		metrics.stepStarted({});
		// AI SDK 7 hands every stream part to onChunk, its own markers included.
		metrics.observeChunk("start-step");
		time.advance(800);
		metrics.observeChunk("text-start");
		time.advance(200);
		metrics.observeChunk("text-delta");
		metrics.observeChunk("finish-step");
		metrics.onStep({ usage: stepUsage(0) });

		expect(metrics.finish("finished")?.stepTimings?.[0]).toMatchObject({
			firstChunkMs: 1_000,
			firstOutputMs: 1_000,
		});
	});

	it("records a step that streamed nothing and one whose start was not observed", () => {
		const time = clock();
		const metrics = newMetrics(time.now);
		metrics.stepStarted({});
		time.advance(700);
		metrics.onStep({ usage: stepUsage(0) });
		// Tool results before a step starts belong to no step.
		metrics.observeChunk("text-delta");
		metrics.onStep({ usage: stepUsage(0) });

		expect(metrics.finish("finished")?.stepTimings).toEqual([
			{
				attempts: 0,
				firstByteMs: null,
				firstChunkMs: null,
				firstOutputMs: null,
				ms: 700,
				tokens: { input: 1_000, cachedInput: 800, output: 300, reasoning: 0 },
			},
		]);
	});

	it("records a step that never finished, such as one stopped or out of retries", () => {
		const time = clock();
		const metrics = newMetrics(time.now);
		metrics.stepStarted({ effort: "medium" });
		metrics.noteModelResponse(503, { step: true });
		time.advance(8_000);
		metrics.noteModelResponse(503, { step: true });

		expect(metrics.finish("error")?.stepTimings).toEqual([
			{
				effort: "medium",
				attempts: 2,
				firstByteMs: null,
				firstChunkMs: null,
				firstOutputMs: null,
				ms: 8_000,
				incomplete: true,
				tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0 },
			},
		]);
	});

	it("keeps sub-call responses out of the current step", () => {
		const time = clock();
		const metrics = newMetrics(time.now);
		metrics.stepStarted({});
		time.advance(100);
		metrics.noteModelResponse(200);
		metrics.noteModelResponse(429);
		time.advance(100);
		metrics.onStep({ usage: stepUsage(0) });
		const record = metrics.finish("finished");

		expect(record?.stepTimings[0]).toMatchObject({ attempts: 0, firstByteMs: null });
		expect(record?.modelHttp).toEqual({ requests: 2, failures: { "429": 1 } });
	});

	it("leaves per-step timing out of the copy kept in agent state", () => {
		const metrics = newMetrics();
		metrics.stepStarted({ effort: "high" });
		metrics.onStep({ usage: stepUsage(0) });
		const record = metrics.finish("finished")!;
		const stored = turnMetricsForState(record);

		expect(stored).not.toHaveProperty("stepTimings");
		expect(stored).toMatchObject({ turnId: "turn-1", steps: 1, modelWaitMs: 0 });
		expect(record.stepTimings).toHaveLength(1);
	});

	it("keeps only the first steps of a long turn and counts the rest", () => {
		const metrics = newMetrics();
		for (let step = 0; step < 70; step++) {
			metrics.stepStarted({ effort: "medium" });
			metrics.onStep({ usage: stepUsage(0) });
		}
		const record = metrics.finish("finished");

		expect(record?.steps).toBe(70);
		expect(record?.stepTimings).toHaveLength(64);
		expect(record?.stepTimingsOmitted).toBe(6);
	});

	it("counts model HTTP attempts and failed statuses, including retried ones", () => {
		const metrics = newMetrics();
		metrics.noteModelResponse(429);
		metrics.noteModelResponse(429);
		metrics.noteModelResponse(503);
		metrics.noteModelResponse(0);
		metrics.noteModelResponse(200);

		expect(metrics.finish("finished")?.modelHttp).toEqual({
			requests: 5,
			failures: { "0": 1, "429": 2, "503": 1 },
		});
	});
});
