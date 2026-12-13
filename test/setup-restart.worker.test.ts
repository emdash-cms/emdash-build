import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { BuilderAgent } from "../src/worker/agent.js";
const testEnv = env as typeof env & { BuilderAgent: DurableObjectNamespace<BuilderAgent> };
type ProvisionResult = { ready: boolean; stopped?: boolean; error?: string };
describe("setup interrupted by a restart", () => {
	beforeEach(async () => {
		await reset();
	});
	it("stops the dev servers an interrupted setup left before extracting the new site", async () => {
		const agent = testEnv.BuilderAgent.getByName("33333333-3333-4333-8333-000000000005");
		const steps = await runInDurableObject(agent, async (instance) => {
			const steps: { step: string; cwd?: string }[] = [];
			const harness = instance as unknown as {
				waitForSandbox(): Promise<{ ok: boolean }>;
				sandboxOps(): unknown;
				provisionSite(hostname: string): Promise<ProvisionResult>;
			};
			harness.waitForSandbox = async () => ({ ok: true });
			harness.sandboxOps = () => ({
				exec: async (command: string, options?: { cwd?: string }) => {
					steps.push({ step: command, cwd: options?.cwd });
					// The new site's extraction fails, so setup ends there.
					const success = !command.startsWith("rm -rf");
					return { success, exitCode: success ? 0 : 1, stdout: "", stderr: "" };
				},
				stopProcesses: async (prefix: string) => void steps.push({ step: `stop ${prefix}*` }),
			});
			await expect(harness.provisionSite("localhost:5173")).resolves.toMatchObject({
				ready: false,
			});
			return steps;
		});
		// This instance never started a dev server, so it must stop them by their ids' prefix.
		const stop = steps.findIndex(({ step }) => step === "stop dev-*");
		const extract = steps.findIndex(({ step }) => step.startsWith("rm -rf"));
		expect(stop).toBeGreaterThanOrEqual(0);
		expect(stop).toBeLessThan(extract);
		// Before extraction there may be no site directory to run the port check in.
		expect(steps.find(({ step }) => step.includes("/dev/tcp/127.0.0.1/4321"))).toEqual({
			step: expect.any(String),
			cwd: undefined,
		});
	});
});
