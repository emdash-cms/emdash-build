type Known = Map<unknown, unknown>;

let known: Known | null = null;

/** Runs `work`, during which the page does not change, so nothing needs working out twice. */
export function lookOver<R>(work: () => R): R {
	if (known) return work();
	known = new Map();
	try {
		return work();
	} finally {
		known = null;
	}
}

/** `work`, done once for the same arguments while the page is being looked over. */
export function once<Args extends unknown[], R>(work: (...args: Args) => R): (...args: Args) => R {
	return (...args) => {
		if (!known) return work(...args);
		let at = known;
		for (const step of [work, ...args]) {
			let next = at.get(step) as Known | undefined;
			if (!next) at.set(step, (next = new Map()));
			at = next;
		}
		if (!at.has(once)) at.set(once, work(...args));
		return at.get(once) as R;
	};
}
