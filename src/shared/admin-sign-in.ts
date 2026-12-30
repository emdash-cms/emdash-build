import { PREVIEW_COMMAND_SOURCE } from "./preview-navigation.js";

/**
 * How the builder opens a site's Admin. The Admin frame loads the builder's own
 * `/api/projects/<id>/admin`, which checks the owner and redirects to the preview
 * with a ticket. When it cannot, it answers with a page that names the problem to
 * the app around it.
 */

/** Why the builder could not sign the owner in to their site. */
export type AdminProblem = "not-owner" | "starting" | "failed";

/** What a person reads about each problem, in the Admin tab or on a page of its own. */
export const ADMIN_PROBLEMS: Record<AdminProblem, { title: string; text: string }> = {
	"not-owner": {
		title: "This browser can't open Admin",
		text: "Only the person who made this site can open it. If that's you, reload the page or sign in to your account.",
	},
	starting: {
		title: "Admin isn't ready yet",
		text: "The editor is still getting ready. Try again in a moment.",
	},
	failed: {
		title: "We couldn't open Admin",
		text: "Something went wrong while signing you in. Try again, or check Logs for details.",
	},
};

/** The builder URL that signs the owner in to a site and lands on `path`. */
export function adminSignInPath(projectId: string, path: string): string {
	return `/api/projects/${projectId}/admin?path=${encodeURIComponent(path).replaceAll("%2F", "/")}`;
}

export function adminProblemMessage(problem: AdminProblem) {
	return { source: PREVIEW_COMMAND_SOURCE, type: "admin-problem", problem } as const;
}

export function readAdminProblem(data: unknown): AdminProblem | undefined {
	if (!data || typeof data !== "object") return undefined;
	const { source, type, problem } = data as Record<string, unknown>;
	if (source !== PREVIEW_COMMAND_SOURCE || type !== "admin-problem") return undefined;
	return typeof problem === "string" && Object.hasOwn(ADMIN_PROBLEMS, problem)
		? (problem as AdminProblem)
		: undefined;
}
