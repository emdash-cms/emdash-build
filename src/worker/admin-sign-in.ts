import { ADMIN_PROBLEMS, adminProblemMessage, type AdminProblem } from "../shared/admin-sign-in.js";

/** Where the preview exchanges a ticket for the site's session. */
export const ADMIN_TICKET_PATH = "/_emdash-build/admin";
/** EmDash's own sign-in. The preview router refuses it, so only a ticket leads to it. */
export const EMDASH_SIGN_IN_PATH = "/_emdash/api/auth/dev-bypass";
/** A ticket is followed at once, by the redirect that carries it. */
const TICKET_TTL_MS = 60_000;

export type AdminTicket = { ok: true; ticket: string } | { ok: false; problem: AdminProblem };

interface Admission {
	cookies: string[];
	path: string;
	expiresAt: number;
}

/**
 * Sessions waiting for the owner's browser to collect them, each once. They are
 * kept in memory only: a lost one costs the owner another press of Try again.
 */
export class AdminTickets {
	private readonly waiting = new Map<string, Admission>();

	issue(cookies: string[], path: string): string {
		for (const [ticket, { expiresAt }] of this.waiting) {
			if (expiresAt <= Date.now()) this.waiting.delete(ticket);
		}
		const ticket = crypto.randomUUID();
		this.waiting.set(ticket, { cookies, path, expiresAt: Date.now() + TICKET_TTL_MS });
		return ticket;
	}

	/** The preview's answer to a ticket: the session, and the page it was asked for. */
	redeem(request: Request): Response {
		const url = new URL(request.url);
		const ticket = url.searchParams.get("ticket") ?? "";
		const admission = this.waiting.get(ticket);
		this.waiting.delete(ticket);
		const headers = new Headers({ "Cache-Control": "no-store" });
		if (!admission || admission.expiresAt <= Date.now()) {
			return new Response("This sign-in link has expired.", { status: 404, headers });
		}
		// The full address: a path such as `//elsewhere.test` must stay on the preview.
		headers.set("Location", `${url.origin}${admission.path}`);
		for (const cookie of admission.cookies) headers.append("Set-Cookie", cookie);
		return new Response(null, { status: 302, headers });
	}
}

/**
 * The page shown instead of Admin. In the Admin tab the app covers it with its own
 * screen, which it chooses by the message; opened by itself, it says the same.
 */
export function adminProblemPage(problem: AdminProblem, projectId: string): Response {
	const { title, text } = ADMIN_PROBLEMS[problem];
	const message = JSON.stringify(adminProblemMessage(problem));
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
body { display: grid; place-content: center; min-height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; text-align: center; }
h1 { margin: 0 0 4px; font-size: 1.125rem; }
p { max-width: 24rem; margin: 0 0 16px; }
</style>
</head>
<body>
<h1>${title}</h1>
<p>${text}</p>
<a href="/s/${projectId}">Back to the builder</a>
<script>if (parent !== window) parent.postMessage(${message}, location.origin);</script>
</body>
</html>`,
		{
			status: problem === "not-owner" ? 403 : 503,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy": "frame-ancestors 'self'",
				"Cache-Control": "no-store",
			},
		},
	);
}
