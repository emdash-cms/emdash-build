import { NOT_RESTORED } from "../sandbox-ops.js";

/** Whether a turn's site is restored and its CMS connected. */
export type SiteReadiness = { ready: true } | { ready: false; error: string };

/** `promise`, or the abort reason as soon as `signal` aborts; the work itself goes on. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		if (signal.aborted) return onAbort();
		signal.addEventListener("abort", onAbort, { once: true });
		void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * A follow-up turn's model starts while its site restores. Every tool call
 * enters here first, so no site or CMS call runs before the workspace is
 * restored and MCP has reconnected.
 */
export class SiteGate {
	private entered = false;
	private refusal?: string;
	private settled?: SiteReadiness;

	/** `readiness` never rejects: a failure is `{ ready: false }`. */
	constructor(private readonly readiness: Promise<SiteReadiness>) {
		void readiness.then((settled) => (this.settled = settled));
	}

	/** A tool call of this turn has reached the site, so the site may hold its changes. */
	get reached(): boolean {
		return this.entered;
	}

	/** The site was not restored: what is on disk is not the session's site. */
	get failed(): boolean {
		return this.settled?.ready === false;
	}

	/** Why a tool call of this turn was refused, once one was. */
	get refused(): string | undefined {
		return this.refusal;
	}

	async enter(signal?: AbortSignal): Promise<void> {
		const readiness = await abortable(this.readiness, signal);
		if (!readiness.ready) {
			this.refusal = readiness.error;
			throw new Error(`${NOT_RESTORED} ${readiness.error}`);
		}
		this.entered = true;
	}
}
