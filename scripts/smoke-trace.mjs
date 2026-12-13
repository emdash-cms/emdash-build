import { ASK_QUESTIONS_TOOL_NAME, parseClarifyingQuestions } from "../src/shared/questionnaire.ts";

const GENERATION_STATUSES = new Set([
	"preparing",
	"awaiting_answers",
	"building",
	"checking",
	"stopping",
	"ready",
	"stopped",
	"failed",
]);
const TURN_KINDS = new Set(["interview", "holding", "initial-build", "follow-up"]);
const TURN_OUTCOMES = new Set(["finished", "stopped", "error"]);
const STREAM_OUTCOMES = new Set(["completed", "aborted", "skipped", "recovering", "error"]);

function id(value) {
	return typeof value === "string" && /^[\w-]{1,128}$/.test(value) ? value : null;
}

function earlier(first, next) {
	return first === null ? next : Math.min(first, next);
}

export class SmokeTrace {
	#startedAt;
	#inputs = [];
	#generation = null;
	#attempts = [];
	#seenMetrics = new Set();
	#setupAttempts = [];
	#remoteSaves = [];
	#followUp = null;
	#questionCall;

	constructor(now = () => performance.now()) {
		this.now = now;
	}

	#elapsed() {
		return Math.round(this.now() - this.#startedAt);
	}

	submit(kind, requestId, messageId) {
		const now = this.now();
		this.#startedAt ??= now;
		this.#inputs.push({
			kind,
			requestId,
			messageId,
			submittedMs: Math.round(now - this.#startedAt),
			acceptedMs: null,
		});
		if (kind === "follow-up") this.#followUp = { requestId, audit: null };
	}

	#accept(input, atMs) {
		if (input) input.acceptedMs ??= atMs;
	}

	#beginAttempt(turnId, atMs) {
		const attempt = {
			turnId,
			observedMs: atMs,
			kind: null,
			generationId: null,
			inputMessageIds: [],
			assistantMessageId: null,
			firstVisibleTextMs: null,
			streamOutcome: null,
			turnOutcome: null,
			finalSave: { status: "unknown", durationMs: null },
		};
		this.#attempts.push(attempt);
		return attempt;
	}

	#linkInput(attempt, input, atMs) {
		if (!input) return;
		if (!attempt.inputMessageIds.includes(input.messageId)) {
			attempt.inputMessageIds.push(input.messageId);
		}
		this.#accept(input, atMs);
	}

	#linkGeneration(attempt) {
		attempt.generationId = this.#generation.id;
		if (attempt.firstVisibleTextMs !== null) {
			this.#generation.firstVisibleTextMs = earlier(
				this.#generation.firstVisibleTextMs,
				attempt.firstVisibleTextMs,
			);
		}
	}

	#observeText(attempt, atMs) {
		attempt.firstVisibleTextMs ??= atMs;
		if (attempt.generationId === this.#generation?.id) this.#linkGeneration(attempt);
	}

	observeMessages(messages) {
		if (this.#startedAt === undefined || !Array.isArray(messages)) return;
		const atMs = this.#elapsed();
		for (const message of messages) {
			if (message?.role === "user") {
				this.#accept(
					this.#inputs.find((input) => input.messageId === message.id),
					atMs,
				);
			}
			if (
				message?.role !== "assistant" ||
				!Array.isArray(message.parts) ||
				!message.parts.some(
					(part) => part?.type === "text" && typeof part.text === "string" && part.text.trim(),
				)
			)
				continue;
			const matches = this.#attempts.filter((entry) => entry.assistantMessageId === message.id);
			if (matches.length === 1) this.#observeText(matches[0], atMs);
			if (this.#generation && message.metadata?.initialGenerationId === this.#generation.id) {
				this.#generation.firstVisibleTextMs ??= atMs;
			}
		}
	}

	observeQuestionnaire() {
		if (this.#generation) this.#generation.questionnaireMs ??= this.#elapsed();
	}

	streamOutcome(turnId) {
		return this.#attempts.findLast((attempt) => attempt.turnId === turnId)?.streamOutcome;
	}

	#observeState(state, atMs) {
		const generation = state?.initialGeneration;
		const opening = this.#inputs.find(
			(input) => input.kind === "opening" && input.messageId === generation?.id,
		);
		if (opening) {
			this.#accept(opening, atMs);
			this.#generation ??= {
				id: generation.id,
				statuses: [],
				firstVisibleTextMs: null,
				questionnaireMs: null,
				personalizedMs: null,
				validatedReadyMs: null,
			};
			const last = this.#generation.statuses.at(-1);
			const status = generation.status;
			const terminalMessageId = id(generation.terminalMessageId);
			if (
				GENERATION_STATUSES.has(status) &&
				(last?.status !== status || last.terminalMessageId !== terminalMessageId)
			) {
				this.#generation.statuses.push({ status, terminalMessageId, atMs });
			}
			this.#accept(
				this.#inputs.find((input) => input.messageId === terminalMessageId),
				atMs,
			);
			if (state.personalized === true) this.#generation.personalizedMs ??= atMs;
			if (
				status === "ready" &&
				state.complete === true &&
				state.initialBuildBenchmark?.qualityValid === true
			) {
				this.#generation.validatedReadyMs ??= atMs;
			}
		}

		const turn = state?.lastTurnMetrics;
		const turnId = id(turn?.turnId);
		if (!turnId || !TURN_KINDS.has(turn.kind) || !TURN_OUTCOMES.has(turn.outcome)) return;
		const input = this.#inputs.find((entry) => entry.requestId === turnId);
		const latest = this.#attempts.findLast((entry) => entry.turnId === turnId);
		if (!latest && !input && !(opening && turn.kind === "initial-build")) return;
		const metricsKey = `${turnId}:${Number.isFinite(turn.startedAt) ? turn.startedAt : "unknown"}`;
		if (this.#seenMetrics.has(metricsKey)) return;
		this.#seenMetrics.add(metricsKey);

		const attempt = latest && !latest.turnOutcome ? latest : this.#beginAttempt(turnId, atMs);
		attempt.kind = turn.kind;
		attempt.turnOutcome = turn.outcome;
		attempt.metricsObservedMs = atMs;
		attempt.resumed = turn.resumed === true;
		this.#linkInput(attempt, input, atMs);
		if (opening && turn.kind !== "follow-up") this.#linkGeneration(attempt);
		const durationMs =
			Number.isFinite(turn.finalSaveMs) && turn.finalSaveMs >= 0 ? turn.finalSaveMs : null;
		const failed =
			durationMs !== null &&
			typeof turn.error === "string" &&
			turn.error.startsWith("Session backup failed: ");
		const completed =
			durationMs !== null &&
			turn.outcome === "finished" &&
			(turn.kind === "initial-build" || turn.kind === "follow-up") &&
			!state.persistenceError;
		attempt.finalSave = {
			status: failed ? "failed" : completed ? "completed" : "unknown",
			durationMs,
		};
	}

	#observeResponse(frame, atMs) {
		const turnId = id(frame.id);
		if (!turnId) return;
		let chunk;
		if (!frame.done && !frame.error && typeof frame.body === "string") {
			try {
				chunk = JSON.parse(frame.body);
			} catch {
				return;
			}
		}
		if (!frame.done && !frame.error && typeof chunk?.type !== "string") return;
		let attempt = this.#attempts.findLast((entry) => entry.turnId === turnId);
		const assistantMessageId = chunk?.type === "start" ? id(chunk.messageId) : null;
		const newMessage =
			assistantMessageId &&
			attempt?.assistantMessageId &&
			assistantMessageId !== attempt.assistantMessageId;
		if (
			newMessage &&
			this.#attempts.some(
				(entry) => entry.turnId === turnId && entry.assistantMessageId === assistantMessageId,
			)
		)
			return;
		if (
			!attempt ||
			newMessage ||
			(chunk?.type === "start" && attempt.streamOutcome === "recovering")
		) {
			attempt = this.#beginAttempt(turnId, atMs);
		}
		if (chunk?.type === "start") {
			attempt.assistantMessageId ??= assistantMessageId;
			this.#linkInput(
				attempt,
				this.#inputs.find((input) => input.requestId === turnId),
				atMs,
			);
		}
		if (this.#generation && chunk?.messageMetadata?.initialGenerationId === this.#generation.id) {
			this.#linkGeneration(attempt);
		}
		if (
			chunk?.type === "tool-input-available" &&
			chunk.toolName === ASK_QUESTIONS_TOOL_NAME &&
			typeof chunk.toolCallId === "string" &&
			parseClarifyingQuestions(chunk.input).length > 0
		) {
			this.#questionCall = { attempt, id: chunk.toolCallId };
		}
		if (
			chunk?.type === "tool-output-available" &&
			!chunk.preliminary &&
			this.#questionCall?.attempt === attempt &&
			this.#questionCall.id === chunk.toolCallId
		) {
			this.observeQuestionnaire();
		}
		if (chunk?.type === "text-delta" && typeof chunk.delta === "string" && chunk.delta.trim()) {
			this.#observeText(attempt, atMs);
		}
		if (frame.error || frame.done) {
			const outcome = frame.error === true ? "error" : (frame.outcome ?? "completed");
			if (STREAM_OUTCOMES.has(outcome)) {
				attempt.streamOutcome ??= outcome;
				attempt.streamEndedMs ??= atMs;
			}
			for (const messageId of Array.isArray(frame.messageIds) ? frame.messageIds : []) {
				const input = this.#inputs.find((entry) => entry.messageId === messageId);
				if (input?.acceptedMs != null) this.#linkInput(attempt, input, atMs);
			}
		}
	}

	observe(frame) {
		if (this.#startedAt === undefined) return;
		const atMs = this.#elapsed();
		if (frame.type === "cf_agent_state") this.#observeState(frame.state, atMs);
		if (frame.type === "cf_agent_use_chat_response") this.#observeResponse(frame, atMs);
		if (frame.type === "cf_agent_chat_messages") this.observeMessages(frame.messages);
		if (frame.type !== "console" || typeof frame.text !== "string") return;
		if (frame.text === "Session saved.") this.#remoteSaves.push({ status: "saved", atMs });
		if (frame.text.startsWith("Warning: session backup failed: ")) {
			this.#remoteSaves.push({ status: "failed", atMs });
		}
		const complete = /^Setup complete \(attempt (\d+)\)\.$/.exec(frame.text);
		const failure = /^Setup attempt (\d+):/.exec(frame.text);
		const match = complete ?? failure;
		if (match && this.#generation) {
			const attempt = Number(match[1]);
			const outcome = complete ? "finished" : "error";
			const last = this.#setupAttempts.at(-1);
			if (
				Number.isSafeInteger(attempt) &&
				(last?.attempt !== attempt || last.outcome !== outcome)
			) {
				this.#setupAttempts.push({ attempt, outcome, atMs });
			}
		}
	}

	auditFollowUp(requestId, { landed, publicSiteAudit, browserAudit }) {
		if (this.#followUp?.requestId !== requestId) return;
		const publicAuditPassed = publicSiteAudit.success === true;
		const browserAuditPassed = browserAudit ? browserAudit.success === true : null;
		const auditPassed = publicAuditPassed && browserAuditPassed !== false;
		this.#followUp.audit = {
			atMs: this.#elapsed(),
			publicAuditPassed,
			browserAuditPassed,
			landed: auditPassed ? (landed ?? null) : null,
			storyMoved: auditPassed ? (publicSiteAudit.storyMoved ?? null) : null,
		};
	}

	report() {
		const generation = this.#generation;
		const firstVisibleResponseMs =
			generation?.questionnaireMs == null
				? generation?.firstVisibleTextMs
				: earlier(generation.firstVisibleTextMs, generation.questionnaireMs);
		return structuredClone({
			version: 1,
			inputs: this.#inputs,
			generation: generation && { ...generation, firstVisibleResponseMs },
			attempts: this.#attempts,
			setupAttempts: this.#setupAttempts,
			remoteSaves: this.#remoteSaves,
			followUp: this.#followUp,
		});
	}
}
