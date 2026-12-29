import type { BuilderChatRequest, BuilderUserMessage } from "../../shared/builder-chat.js";
import type { TurnMetricsRecord } from "../turn-metrics.js";

export type Phase = "interview" | "initial-build" | "follow-up";

export type Turn = {
	id: string;
	userId: string;
	requestId: string;
	appHost?: string;
	startedAt: number;
	generationId?: string;
	/** The account session that sent it; revoking that session cancels it. */
	sessionHash?: string;
	step:
		| { kind: "queued" }
		| { kind: "setup" }
		| { kind: "running"; phase: Phase; afterEntryId: number }
		| { kind: "saving"; record: TurnMetricsRecord; error?: string };
};

export async function digest(text: string): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class BuilderInbox {
	constructor(private readonly db: SqlStorage) {
		db.exec(`CREATE TABLE IF NOT EXISTS builder_inputs (
			seq INTEGER PRIMARY KEY, id TEXT UNIQUE, request TEXT UNIQUE, message TEXT UNIQUE,
			digest TEXT NOT NULL, payload TEXT, question TEXT UNIQUE, turn TEXT, cancelled INTEGER DEFAULT 0, error TEXT
		)`);
		db.exec(
			"CREATE INDEX IF NOT EXISTS builder_waiting ON builder_inputs(seq) WHERE turn IS NOT NULL",
		);
	}

	accept(
		request: BuilderChatRequest,
		payload: string,
		hash: string,
		question?: string,
		sessionHash?: string,
	): boolean {
		const previous = this.db
			.exec<{ message: string; digest: string }>(
				"SELECT message, digest FROM builder_inputs WHERE request = ? OR message = ?",
				request.id,
				request.message.id,
			)
			.toArray();
		if (previous.length) {
			if (previous.some((row) => row.digest !== hash || row.message !== request.message.id)) {
				throw new Error("That message ID is already in use. Send the change as a new message.");
			}
			return false;
		}
		if (
			this.db
				.exec("SELECT id FROM builder_inputs WHERE turn IS NOT NULL LIMIT 1 OFFSET 15")
				.toArray().length
		) {
			throw new Error(
				"The project queue is full. Wait for a reply before sending another message.",
			);
		}
		if (
			(request.message.metadata as { questionnaire?: unknown } | undefined)?.questionnaire &&
			(!question ||
				this.db.exec("SELECT id FROM builder_inputs WHERE question=?", question).toArray().length)
		) {
			throw new Error("These answers no longer match the current questions.");
		}
		const turn: Turn = {
			id: crypto.randomUUID(),
			userId: request.message.id,
			requestId: request.id,
			appHost: request.appHost,
			startedAt: Date.now(),
			...(sessionHash ? { sessionHash } : {}),
			step: { kind: "queued" },
		};
		this.db.exec(
			"INSERT INTO builder_inputs(id, request, message, digest, payload, question, turn) VALUES (?, ?, ?, ?, ?, ?, ?)",
			turn.id,
			request.id,
			turn.userId,
			hash,
			payload,
			question ?? null,
			JSON.stringify(turn),
		);
		return true;
	}

	next(): Turn | undefined {
		const row = this.db
			.exec<{ turn: string }>(
				"SELECT turn FROM builder_inputs WHERE turn IS NOT NULL ORDER BY seq LIMIT 1",
			)
			.toArray()[0];
		return row && JSON.parse(row.turn);
	}

	input(id: string): BuilderUserMessage | undefined {
		const row = this.db
			.exec<{ payload: string }>(
				"SELECT payload FROM builder_inputs WHERE id=? AND payload IS NOT NULL",
				id,
			)
			.toArray()[0];
		return row && JSON.parse(row.payload);
	}

	pendingIds(): string[] {
		return this.db
			.exec<{ message: string }>(
				"SELECT message FROM builder_inputs WHERE payload IS NOT NULL ORDER BY seq",
			)
			.toArray()
			.map((row) => row.message);
	}

	clearError() {
		this.db.exec(
			"UPDATE builder_inputs SET error=NULL WHERE seq=(SELECT MAX(seq) FROM builder_inputs)",
		);
	}

	update(turn: Turn, step: Turn["step"]) {
		turn.step = step;
		this.db.exec(
			"UPDATE builder_inputs SET turn = ? WHERE id = ? AND turn IS NOT NULL",
			JSON.stringify(turn),
			turn.id,
		);
	}

	stop() {
		this.db.exec("UPDATE builder_inputs SET cancelled = 1 WHERE turn IS NOT NULL");
	}

	/** Cancel every unfinished input the session sent; returns their turn IDs. */
	cancelSession(sessionHash: string): string[] {
		const ids = this.db
			.exec<{ id: string; turn: string }>(
				"SELECT id, turn FROM builder_inputs WHERE turn IS NOT NULL",
			)
			.toArray()
			.filter((row) => (JSON.parse(row.turn) as Turn).sessionHash === sessionHash)
			.map((row) => row.id);
		for (const id of ids) this.db.exec("UPDATE builder_inputs SET cancelled = 1 WHERE id = ?", id);
		return ids;
	}

	cancelled(id: string): boolean {
		return (
			this.db.exec("SELECT id FROM builder_inputs WHERE id = ? AND cancelled = 1", id).toArray()
				.length > 0
		);
	}

	finish(id: string, error?: string, unansweredQuestion?: string) {
		this.db.exec(
			"UPDATE builder_inputs SET turn = NULL, payload = NULL, error = ?, question = CASE WHEN question = ? THEN NULL ELSE question END WHERE id = ?",
			error ?? null,
			unansweredQuestion ?? null,
			id,
		);
	}

	lastError(): string | undefined {
		return (
			this.db
				.exec<{ error: string | null }>(
					"SELECT error FROM builder_inputs ORDER BY seq DESC LIMIT 1",
				)
				.toArray()[0]?.error ?? undefined
		);
	}
}
