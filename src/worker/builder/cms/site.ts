import type { BuildConvergence } from "../../build-convergence.js";
import type { SiteSync } from "../../cms-script.js";
import type { SandboxOps } from "../../sandbox-ops.js";
import type { CmsClient } from "./client.js";

export type TypegenSandbox = Pick<SandboxOps, "fetchPort" | "exec" | "writeFile">;

export type RunSandboxRead = <T>(
	operation: (sandbox: TypegenSandbox) => Promise<T>,
	signal?: AbortSignal,
) => Promise<T>;

export interface CmsToolContext {
	cms: CmsClient;
	convergence: BuildConvergence;
	sync: SiteSync;
	statusLine(): { set(status: string): void; clear(): void };
	log(text: string): void;
}
