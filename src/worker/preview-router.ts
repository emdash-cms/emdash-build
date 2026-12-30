import { EMDASH_SIGN_IN_PATH } from "./admin-sign-in.js";
import { isSiteDevOnlyRoute, siteRoutePath } from "./site-dev-routes.js";

/**
 * Routes public preview hosts (`<port>-<project uuid>-<token>.<preview hostname>`)
 * to the project's Sandbox Durable Object. It runs first in the Worker, before
 * any other routing, so preview traffic never reaches the app.
 */

/** Headers the router sets for the Sandbox; a client's own copies are always dropped. */
export const PREVIEW_PROXY_HEADER = "x-sandbox-preview-proxy";
export const PREVIEW_PORT_HEADER = "x-sandbox-preview-port";
export const PREVIEW_TOKEN_HEADER = "x-sandbox-preview-token";
export const PREVIEW_SANDBOX_ID_HEADER = "x-sandbox-preview-sandbox-id";
const PREVIEW_HEADERS = [
	PREVIEW_PROXY_HEADER,
	PREVIEW_PORT_HEADER,
	PREVIEW_TOKEN_HEADER,
	PREVIEW_SANDBOX_ID_HEADER,
];

const PREVIEW_LABEL =
	/^([1-9]\d{3,4})-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-([a-z0-9_]{1,16})$/;

export interface PreviewRoute {
	port: number;
	sandboxId: string;
	token: string;
}

/**
 * The preview route a host names, or undefined. Only hosts directly under the
 * preview hostname (or a `localhost` name in local development) can name one,
 * so other traffic on a shared zone never wakes a Sandbox.
 */
export function parsePreviewHost(
	url: URL,
	previewHostname: string | undefined,
): PreviewRoute | undefined {
	// A fully qualified name ends in a dot; the preview is the same host.
	const host = url.hostname.toLowerCase().replace(/\.$/, "");
	const dot = host.indexOf(".");
	if (dot < 0) return undefined;
	const parent = host.slice(dot + 1);
	const local = parent === "localhost" || parent.endsWith(".localhost");
	// Without a preview hostname only local previews route; nothing else may fail on it.
	if (!local && parent !== previewHostname?.toLowerCase()) return undefined;
	const match = PREVIEW_LABEL.exec(host.slice(0, dot));
	if (!match) return undefined;
	const port = Number(match[1]);
	// The Sandbox control plane listens on 3000.
	if (port < 1024 || port > 65535 || port === 3000) return undefined;
	return { port, sandboxId: match[2]!, token: match[3]! };
}

/** Whether a hostname, as `URL` normalises it, is the container's own loopback. */
function isLoopbackHostname(hostname: string): boolean {
	const host = hostname.replace(/\.$/, "");
	if (host === "localhost" || host === "0.0.0.0" || /^127\./.test(host)) return true;
	return host === "[::1]" || host === "[::]" || /^\[::ffff:7f[0-9a-f]{2}:/.test(host);
}

/**
 * The public preview URL for a redirect that points at the dev server's own
 * address, or undefined when the Location needs no change.
 *
 * The preview reaches the dev server at `http://localhost:<port>`, so anything
 * the site builds from its request URL or from EMDASH_SITE_URL (EmDash's sign-in
 * redirect, a trailing-slash redirect) names that address. A browser following
 * it reaches its own machine instead. Only the proxied port maps back: another
 * port is another service, which has no preview URL.
 */
export function publicPreviewLocation(
	location: string,
	port: number,
	publicOrigin: string,
): string | undefined {
	let target: URL;
	try {
		// Resolved as the browser will, against the preview; a relative Location stays there.
		target = new URL(location, publicOrigin);
	} catch {
		return undefined;
	}
	if (target.origin === new URL(publicOrigin).origin) return undefined;
	if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
	if (!isLoopbackHostname(target.hostname)) return undefined;
	const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
	if (targetPort !== port) return undefined;
	// Set, not parsed: a path such as `//elsewhere.test/` must stay a path on the preview.
	const rewritten = new URL(publicOrigin);
	rewritten.pathname = target.pathname;
	rewritten.search = target.search;
	rewritten.hash = target.hash;
	return rewritten.href;
}

export async function routePreviewRequest(
	request: Request,
	env: Pick<Env, "Sandbox" | "PREVIEW_HOSTNAME">,
): Promise<Response | undefined> {
	const url = new URL(request.url);
	const route = parsePreviewHost(url, env.PREVIEW_HOSTNAME);
	if (!route) return undefined;
	// The site's dev-only routes are the container's alone, however the path is spelled.
	const routePath = siteRoutePath(url);
	if (routePath === null) return new Response("Bad request", { status: 400 });
	// So is EmDash's sign-in: here it would make anyone who has the address an admin.
	if (isSiteDevOnlyRoute(routePath) || routePath.toLowerCase().startsWith(EMDASH_SIGN_IN_PATH)) {
		return new Response("Not found", { status: 404 });
	}
	const headers = new Headers(request.headers);
	for (const name of PREVIEW_HEADERS) headers.delete(name);
	headers.set(PREVIEW_PROXY_HEADER, "1");
	headers.set(PREVIEW_PORT_HEADER, String(route.port));
	headers.set(PREVIEW_TOKEN_HEADER, route.token);
	headers.set(PREVIEW_SANDBOX_ID_HEADER, route.sandboxId);
	try {
		// The Sandbox checks the token itself, so a request costs one call.
		return await env.Sandbox.getByName(route.sandboxId).fetch(new Request(request, { headers }));
	} catch (error) {
		console.error("Preview routing failed:", error);
		return new Response("Preview routing failed", { status: 500 });
	}
}
