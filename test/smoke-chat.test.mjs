import { afterEach, expect, it, vi } from "vitest";
import { run } from "../scripts/smoke-chat.mjs";

const { server } = vi.hoisted(() => ({ server: {} }));

vi.mock("ws", () => ({
	default: class extends EventTarget {
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(raw) {
			const { id, type, init } = JSON.parse(raw);
			if (type !== "cf_agent_use_chat_request") throw new Error(`Unexpected request ${type}`);
			queueMicrotask(() => server.chat(this, id, JSON.parse(init.body).messages));
		}

		frame(data) {
			this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
		}

		terminate() {}
	},
}));

afterEach(() => vi.unstubAllGlobals());

function projectSession() {
	return Response.json(
		{ projectId: "local-project" },
		{
			headers: { "Set-Cookie": "guest=fixture-credential" },
		},
	);
}

it("adds a trace to a smoke run that answers an interview and verifies a follow-up", async () => {
	let state = { previewUrl: "http://localhost:5173" };
	let history = [];
	const submitted = [];
	const audits = [];
	vi.stubGlobal("fetch", async (url) => {
		if (url.pathname === "/api/project-session") return projectSession();
		if (url.pathname.endsWith("/get-messages")) return Response.json(history);
		if (url.pathname !== "/") throw new Error(`Unexpected preview route ${url.pathname}`);
		const round = url.searchParams.get("smoke-audit");
		audits.push(round);
		const text = round === "2" ? "Fixture price is 5.20" : "Fixture price is 4.80";
		return new Response(`<html><body><main><h1>${text}</h1></main></body></html>`, {
			headers: { "Content-Type": "text/html" },
		});
	});

	server.chat = (socket, id, messages) => {
		const publish = (update) => {
			state = { ...state, ...update };
			socket.frame({ type: "cf_agent_state", state });
		};
		const user = messages.at(-1);
		submitted.push({ id, messageId: user.id });
		const generationId = messages[0].id;
		const number = submitted.length;
		const kind = ["interview", "initial-build", "follow-up"][number - 1];
		const initialGeneration = (status) => ({ id: generationId, status });
		const response = (chunk) =>
			socket.frame({
				type: "cf_agent_use_chat_response",
				id,
				body: JSON.stringify(chunk),
				done: false,
			});
		if (number === 1) publish({ initialGeneration: initialGeneration("preparing") });
		if (number === 2)
			publish({
				initialGeneration: initialGeneration("building"),
				milestones: { buildStarting: 1 },
			});
		const assistant = {
			id: `assistant-${number}`,
			role: "assistant",
			...(number < 3 ? { metadata: { initialGenerationId: generationId } } : {}),
			parts:
				number === 1
					? [
							{
								type: "tool-ask_questions",
								toolCallId: "ask-1",
								state: "output-available",
								input: { questions: [{ question: "Fixture private question?" }] },
							},
						]
					: [{ type: "text", text: "Fixture private reply" }],
		};
		response({ type: "start", messageId: assistant.id, messageMetadata: assistant.metadata });
		if (number !== 1)
			response({ type: "text-delta", id: "text-1", delta: "Fixture private reply" });
		history = [...messages, assistant];
		if (number === 2) {
			publish({ personalized: true });
			publish({ initialGeneration: initialGeneration("ready"), complete: true });
			publish({ initialBuildBenchmark: { qualityValid: true } });
			publish({ status: "Saving session..." });
			socket.frame({ type: "console", text: "Session saved." });
			publish({ status: "" });
		}
		publish({
			lastTurnMetrics: {
				turnId: id,
				kind,
				startedAt: number,
				wallMs: 3,
				outcome: "finished",
				steps: 1,
				finalSaveMs: number === 1 ? null : 1,
				tools: number === 1 ? { ask_questions: { calls: 1, ms: 1, failures: 0 } } : {},
			},
		});
		setImmediate(() =>
			socket.frame({
				type: "cf_agent_use_chat_response",
				id,
				body: "",
				done: true,
				messageIds: [user.id],
			}),
		);
	};

	const result = await run({
		EMDASH_SMOKE_PROMPT: "Fixture private prompt",
		EMDASH_SMOKE_ANSWER: "Fixture private answer",
		EMDASH_SMOKE_FOLLOW_UP: "Fixture private edit",
		EMDASH_SMOKE_FOLLOW_UP_EXPECT: "5.20",
		EMDASH_SMOKE_REQUIRE_QUESTIONNAIRE: "1",
		EMDASH_SMOKE_TIMEOUT_MS: "3000",
	});

	expect(result).toMatchObject({
		ok: true,
		questionnaireObserved: true,
		totals: { turns: 3 },
		followUp: { landed: true },
	});
	expect(audits).toEqual(["1", "2"]);
	const { trace } = result;
	expect(trace.inputs).toEqual(
		submitted.map(({ id, messageId }, index) => ({
			kind: ["opening", "answer", "follow-up"][index],
			requestId: id,
			messageId,
			submittedMs: expect.any(Number),
			acceptedMs: expect.any(Number),
		})),
	);
	expect(trace.generation).toMatchObject({
		id: submitted[0].messageId,
		firstVisibleTextMs: expect.any(Number),
		questionnaireMs: expect.any(Number),
		personalizedMs: expect.any(Number),
		validatedReadyMs: expect.any(Number),
	});
	expect(trace.generation.firstVisibleResponseMs).toBe(trace.generation.questionnaireMs);
	expect(trace.attempts).toMatchObject([
		{ turnId: submitted[0].id, kind: "interview", turnOutcome: "finished" },
		{
			turnId: submitted[1].id,
			kind: "initial-build",
			turnOutcome: "finished",
			streamOutcome: "completed",
			finalSave: { status: "completed", durationMs: 1 },
		},
		{
			turnId: submitted[2].id,
			kind: "follow-up",
			turnOutcome: "finished",
			streamOutcome: "completed",
			finalSave: { status: "completed", durationMs: 1 },
		},
	]);
	expect(trace.remoteSaves).toEqual([{ status: "saved", atMs: expect.any(Number) }]);
	expect(trace.followUp).toMatchObject({
		requestId: submitted[2].id,
		audit: { publicAuditPassed: true, landed: true },
	});
	expect(JSON.stringify(trace)).not.toMatch(/Fixture private|fixture-credential/);
});

it("waits for transcript persistence before accepting a successful turn", async () => {
	vi.stubGlobal("fetch", async (url) => {
		if (url.pathname !== "/api/project-session") throw new Error("Unexpected request");
		return projectSession();
	});
	server.chat = (socket, id, messages) => {
		socket.frame({
			type: "cf_agent_state",
			state: {
				initialGeneration: { id: messages[0].id, status: "ready" },
				complete: true,
				initialBuildBenchmark: { qualityValid: true },
				previewUrl: "http://localhost:5173",
				lastTurnMetrics: { turnId: id, kind: "initial-build", outcome: "finished" },
			},
		});
		setImmediate(() =>
			socket.frame({ type: "cf_agent_use_chat_response", id, done: true, outcome: "error" }),
		);
	};
	const result = await run({ EMDASH_SMOKE_TIMEOUT_MS: "3000" });
	expect(result).toMatchObject({
		ok: false,
		reason: expect.stringContaining("reply ended with error"),
		trace: { attempts: [{ turnOutcome: "finished", streamOutcome: "error" }] },
	});
});

it("returns the observed attempt on a closed socket without claiming it finished", async () => {
	vi.stubGlobal("fetch", async (url) => {
		if (url.pathname !== "/api/project-session") throw new Error("Unexpected request");
		return projectSession();
	});
	server.chat = (socket, id) => {
		socket.frame({
			type: "cf_agent_use_chat_response",
			id,
			body: JSON.stringify({ type: "start", messageId: "interrupted-assistant" }),
			done: false,
		});
		socket.dispatchEvent(new CloseEvent("close", { code: 1012 }));
	};
	const result = await run({ EMDASH_SMOKE_TIMEOUT_MS: "3000" });
	expect(result).toMatchObject({
		ok: false,
		reason: expect.stringContaining("1012"),
		turns: [],
		trace: {
			generation: null,
			attempts: [
				{ assistantMessageId: "interrupted-assistant", streamOutcome: null, turnOutcome: null },
			],
		},
	});
});
