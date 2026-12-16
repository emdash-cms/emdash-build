import { describe, expect, it } from "vitest";
import { SiteGate, type SiteReadiness } from "../src/worker/builder/site-gate.js";
import { NOT_RESTORED } from "../src/worker/sandbox-ops.js";

function restore() {
	let finish!: (readiness: SiteReadiness) => void;
	const readiness = new Promise<SiteReadiness>((resolve) => (finish = resolve));
	return { gate: new SiteGate(readiness), finish };
}

describe("site gate", () => {
	it("holds a call until the site is ready, then records that a call reached it", async () => {
		const { gate, finish } = restore();
		let entered = false;
		const entering = gate.enter().then(() => (entered = true));
		await Promise.resolve();
		expect(entered).toBe(false);
		expect(gate.reached).toBe(false);

		finish({ ready: true });
		await entering;
		expect(gate.reached).toBe(true);
		expect(gate.failed).toBe(false);
	});

	it("fails every call with why the site was not restored", async () => {
		const { gate, finish } = restore();
		finish({ ready: false, error: "No saved snapshot is available." });
		const expected = `${NOT_RESTORED} No saved snapshot is available.`;

		await expect(gate.enter()).rejects.toThrow(expected);
		await expect(gate.enter()).rejects.toThrow(expected);
		expect(gate.reached).toBe(false);
		expect(gate.failed).toBe(true);
	});

	it("ends a stopped call's wait and leaves the restore to later calls", async () => {
		const { gate, finish } = restore();
		const stop = new AbortController();
		const waiting = gate.enter(stop.signal);
		stop.abort(new Error("Stopped"));
		await expect(waiting).rejects.toThrow("Stopped");
		await expect(gate.enter(stop.signal)).rejects.toThrow("Stopped");
		expect(gate.reached).toBe(false);

		finish({ ready: true });
		await gate.enter();
		expect(gate.reached).toBe(true);
	});
});
