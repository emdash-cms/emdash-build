import { describe, expect, it } from "vitest";
import { SmokeTrace } from "../scripts/smoke-trace.mjs";

function recording() {
	let ms = 0;
	const trace = new SmokeTrace(() => ms);
	trace.submit("opening", "open-request", "opening-id");
	const observe = (frame) => {
		ms += 10;
		trace.observe(frame);
	};
	return {
		trace,
		state: (state) => observe({ type: "cf_agent_state", state }),
		response: (id, chunk, terminal) =>
			observe({
				type: "cf_agent_use_chat_response",
				id,
				body: JSON.stringify(chunk),
				...terminal,
			}),
		consoleLine: (text) => observe({ type: "console", text }),
	};
}

function generation(status, extra) {
	return { id: "opening-id", status, ...extra };
}

describe("smoke trace", () => {
	it("timestamps the actionable questionnaire before the saved history arrives", () => {
		const { trace, state, response } = recording();
		state({ initialGeneration: generation("preparing") });
		response("open-request", {
			type: "tool-input-available",
			toolName: "ask_questions",
			toolCallId: "q",
			input: { questions: [{ question: "Who reads the site?" }] },
		});
		response("open-request", { type: "tool-output-available", toolCallId: "other" });
		response("open-request", { type: "tool-output-available", toolCallId: "q", preliminary: true });
		expect(trace.report().generation.questionnaireMs).toBeNull();
		response("open-request", { type: "tool-output-available", toolCallId: "q" });
		state({ initialGeneration: generation("awaiting_answers") });
		trace.observeQuestionnaire();
		expect(trace.report().generation.firstVisibleResponseMs).toBe(50);
	});

	it("observes a generation, setup retries and real streamed text without saving content", () => {
		const { trace, state, response, consoleLine } = recording();
		state({
			initialGeneration: { id: "previous", status: "ready" },
			personalized: true,
			complete: true,
		});
		state({ initialGeneration: generation("preparing") });
		consoleLine("Setup attempt 1: rejected raw private detail");
		consoleLine("Setup attempt 1: rejected raw private detail");
		consoleLine("Setup complete (attempt 2).");
		response("open-request", {
			type: "start",
			messageId: "assistant-1",
			messageMetadata: { initialGenerationId: "opening-id" },
		});
		response("open-request", { type: "reasoning-delta", delta: "raw private reasoning" });
		response("open-request", { type: "text-delta", delta: "  " });
		response("open-request", { type: "text-delta", delta: "raw private assistant text" });
		state({ initialGeneration: generation("building"), personalized: true });
		state({ initialGeneration: generation("ready"), personalized: true, complete: true });
		state({
			initialGeneration: generation("ready"),
			personalized: true,
			complete: true,
			initialBuildBenchmark: { qualityValid: true },
		});
		const report = trace.report();
		expect(report.inputs).toEqual([
			{
				kind: "opening",
				requestId: "open-request",
				messageId: "opening-id",
				submittedMs: 0,
				acceptedMs: 20,
			},
		]);
		expect(report.generation).toMatchObject({
			id: "opening-id",
			firstVisibleTextMs: 90,
			personalizedMs: 100,
			validatedReadyMs: 120,
		});
		expect(report.generation.statuses.map(({ status }) => status)).toEqual([
			"preparing",
			"building",
			"ready",
		]);
		expect(report.setupAttempts).toEqual([
			{ attempt: 1, outcome: "error", atMs: 30 },
			{ attempt: 2, outcome: "finished", atMs: 50 },
		]);
		expect(report.attempts).toMatchObject([
			{
				turnId: "open-request",
				assistantMessageId: "assistant-1",
				inputMessageIds: ["opening-id"],
				firstVisibleTextMs: 90,
			},
		]);
		expect(JSON.stringify(report)).not.toContain("raw private");
	});

	it("joins fresh metrics to their request and keeps save evidence independent of readiness", () => {
		const { trace, state, response, consoleLine } = recording();
		const building = { initialGeneration: generation("building") };
		state(building);
		consoleLine("Session saved.");
		const interview = {
			turnId: "open-request",
			kind: "interview",
			outcome: "finished",
			startedAt: 1,
			finalSaveMs: 3,
		};
		state({ ...building, lastTurnMetrics: interview });
		response("auto-build", { type: "start", messageId: "first-build-reply" });
		response("auto-build", { type: "text-delta", delta: "hello" });
		const ready = {
			initialGeneration: generation("ready"),
			complete: true,
			initialBuildBenchmark: { qualityValid: true },
		};
		const build = {
			turnId: "auto-build",
			kind: "initial-build",
			outcome: "error",
			startedAt: 10,
			finalSaveMs: 5,
			error: "Session backup failed: raw private detail",
		};
		consoleLine("Warning: session backup failed: raw private detail");
		state({ ...ready, lastTurnMetrics: build, persistenceError: "raw private save warning" });
		state({ ...ready, lastTurnMetrics: build });
		trace.submit("follow-up", "follow-request", "follow-message");
		response("follow-request", { type: "start", messageId: "follow-reply" });
		consoleLine("Session saved.");
		state({
			...ready,
			lastTurnMetrics: {
				turnId: "follow-request",
				kind: "follow-up",
				outcome: "finished",
				startedAt: 20,
				finalSaveMs: 4,
			},
		});
		response("follow-request", undefined, { done: true, messageIds: ["follow-message"] });
		expect(trace.report()).toMatchObject({
			generation: { firstVisibleTextMs: 50, validatedReadyMs: 70 },
			attempts: [
				{ turnId: "open-request", finalSave: { status: "unknown", durationMs: 3 } },
				{
					turnId: "auto-build",
					generationId: "opening-id",
					inputMessageIds: [],
					turnOutcome: "error",
					finalSave: { status: "failed", durationMs: 5 },
				},
				{
					turnId: "follow-request",
					generationId: null,
					streamOutcome: "completed",
					finalSave: { status: "completed", durationMs: 4 },
				},
			],
			remoteSaves: [{ status: "saved" }, { status: "failed" }, { status: "saved" }],
		});
		expect(JSON.stringify(trace.report())).not.toContain("raw private");
	});

	it("keeps skipped inputs unconfirmed and observes retries under the same request ID", () => {
		const { trace, state, response } = recording();
		state({ initialGeneration: generation("preparing") });
		trace.submit("answer", "skipped-request", "skipped-message");
		response("skipped-request", undefined, {
			done: true,
			outcome: "skipped",
			messageIds: ["skipped-message"],
		});
		response("open-request", { type: "start", messageId: "first-reply" });
		response("open-request", undefined, { done: true, outcome: "recovering" });
		response("open-request", { type: "start", messageId: "second-reply" });
		response("open-request", { type: "start", messageId: "first-reply" });
		response("open-request", undefined, { done: true, error: true, body: "raw private error" });
		expect(trace.report().inputs[1].acceptedMs).toBeNull();
		expect(trace.report().attempts).toMatchObject([
			{ turnId: "skipped-request", inputMessageIds: [], streamOutcome: "skipped" },
			{ turnId: "open-request", assistantMessageId: "first-reply", streamOutcome: "recovering" },
			{ turnId: "open-request", assistantMessageId: "second-reply", streamOutcome: "error" },
		]);
		expect(JSON.stringify(trace.report())).not.toContain("raw private");
	});

	it("treats a failed or absent follow-up audit as inconclusive", () => {
		const { trace } = recording();
		trace.submit("follow-up", "follow-request", "follow-message");
		trace.auditFollowUp("unrelated", { landed: true, publicSiteAudit: { success: true } });
		expect(trace.report().followUp).toEqual({ requestId: "follow-request", audit: null });
		trace.auditFollowUp("follow-request", { landed: true, publicSiteAudit: { success: false } });
		expect(trace.report().followUp.audit).toMatchObject({ landed: null, publicAuditPassed: false });
	});
});
