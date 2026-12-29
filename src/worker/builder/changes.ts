/** One change: the call, and what it replaced when the call does not say. */
interface Change {
	tool: string;
	/** None of it is known to have gone through. */
	failed?: true;
	input?: unknown;
	replaced?: { at: string; was: unknown }[];
	result?: unknown;
}

const BRIEF = "What you changed for the owner's last messages, oldest first.";
const HOW_TO_USE = `If they want something back as it was, use the exact old values: "was", or oldText. Where that is "not known", say so instead of guessing. "No, not that" starts from the old values and tries something else. Otherwise leave these changes as they are. These are done already: the message above is a new request. When it asks for the same again, such as "a bit smaller", the last change was not enough, so go further from how it is now.`;
const MAX_TURNS = 2;
const MAX_SHOWN_CHARS = 30_000;
const MAX_KEPT_CHARS = 50_000;
const MAX_ROWS = 300;
/** These leave the pages as they were. */
const CHANGES_NO_PAGE = new Set(["refresh_types", "restart_dev_server", "upload_media"]);

/** Whether text lists what was changed before the message it came with. */
export function isChangesBrief(text: string): boolean {
	return text.startsWith(BRIEF);
}

/**
 * What each follow-up message changed and replaced. The model does not see the
 * tool calls of earlier turns, so without this "put it back" would be a guess.
 */
export class ChangeLog {
	private old: { at: string; was: unknown }[] = [];

	constructor(
		private readonly db: SqlStorage,
		private readonly turn: string,
		/** The owner's message. */
		private readonly said: string,
	) {
		db.exec(`CREATE TABLE IF NOT EXISTS builder_change_log (
			seq INTEGER PRIMARY KEY, turn TEXT, said TEXT, change TEXT, finished INTEGER DEFAULT 0
		)`);
	}

	/** A tool is about to change something; what the last one replaced is no longer of use. */
	starting() {
		this.old = [];
	}

	/** Called by a tool as it replaces something. */
	readonly replacing = (at: string, was: unknown) => {
		this.old.push({ at, was });
	};

	/** A tool changed something, or may have before it failed. */
	changed(tool: string, input: unknown, output: unknown) {
		if (CHANGES_NO_PAGE.has(tool)) return;
		// A script fails as a whole when one of its calls does, and logs the ones that worked.
		const {
			success,
			changed,
			log = [],
		} = (output ?? {}) as { success?: boolean; changed?: boolean; log?: { ok: boolean }[] };
		// An update can be saved and still not be live.
		const isSaved = tool === "content_update" && changed;
		const failed = success === false && !isSaved && !log.some(({ ok }) => ok);
		const call: Change = { tool, ...(failed ? { failed } : {}) };
		const isWrite = tool.startsWith("write_");
		const change: Change = {
			...call,
			// The file holds the new text.
			...(isWrite ? {} : { input }),
			...(this.old.length ? { replaced: this.old } : {}),
			...(tool === "exec"
				? { result: "What this changed, if anything, is not known." }
				: success !== false && (isWrite || tool.startsWith("edit_") || tool === "content_update")
					? {}
					: { result: output }),
		};
		const text = JSON.stringify(change);
		this.db.exec(
			"INSERT INTO builder_change_log(turn,said,change) VALUES (?,?,?)",
			this.turn,
			this.said.slice(0, 500),
			text.length > MAX_KEPT_CHARS
				? JSON.stringify({ ...call, result: "Too long to keep." })
				: text,
		);
		this.db.exec(
			"DELETE FROM builder_change_log WHERE seq <= (SELECT MAX(seq) FROM builder_change_log) - ?",
			MAX_ROWS,
		);
	}

	/** The turn came to its end; one that was stopped never does. */
	finished() {
		this.db.exec("UPDATE builder_change_log SET finished=1 WHERE turn=?", this.turn);
	}

	/** The last turns that changed something, or undefined when none did. */
	brief(): string | undefined {
		// Most shell commands only look, so a turn that ran nothing else does not push out a change.
		const turns = this.db
			.exec<{ turn: string; said: string; finished: number }>(
				`SELECT turn,said,MAX(finished) AS finished FROM builder_change_log WHERE turn<>?
				GROUP BY turn HAVING SUM(json_extract(change,'$.tool')<>'exec')>0
				ORDER BY MAX(seq) DESC LIMIT ?`,
				this.turn,
				MAX_TURNS,
			)
			.toArray();
		if (!turns.length) return;
		let room = MAX_SHOWN_CHARS;
		const shown = (change: string) => {
			if (change.length > room) return `${JSON.parse(change).tool} (too long to show)`;
			room -= change.length;
			return change;
		};
		// The latest first, so it is the older ones that run out of room.
		const blocks = turns.map(({ turn, said, finished }) => {
			const changes = this.db
				.exec<{ change: string }>(
					"SELECT change FROM builder_change_log WHERE turn=? ORDER BY seq DESC",
					turn,
				)
				.toArray()
				.map(({ change }) => `You did: ${shown(change)}`);
			return [
				`They said: ${said}`,
				...changes.reverse(),
				...(finished ? [] : ["You were stopped there, so it may be half done."]),
			].join("\n");
		});
		return [BRIEF, HOW_TO_USE, ...blocks.reverse()].join("\n\n");
	}
}
