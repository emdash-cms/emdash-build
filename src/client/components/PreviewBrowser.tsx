import { ArrowClockwise } from "@phosphor-icons/react/ArrowClockwise";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretLeft } from "@phosphor-icons/react/CaretLeft";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { Check } from "@phosphor-icons/react/Check";
import { Cursor } from "@phosphor-icons/react/Cursor";
import { Desktop } from "@phosphor-icons/react/Desktop";
import { DeviceMobile } from "@phosphor-icons/react/DeviceMobile";
import { DeviceTablet } from "@phosphor-icons/react/DeviceTablet";
import { DotsThree } from "@phosphor-icons/react/DotsThree";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { Menu } from "@base-ui/react/menu";
import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import {
	ADMIN_PROBLEMS,
	adminSignInPath,
	readAdminProblem,
	type AdminProblem,
} from "../../shared/admin-sign-in.js";
import {
	picksCommand,
	readPicksEvent,
	type PagePick,
	type PageThing,
	type PicksEvent,
	type PicksView,
} from "../../shared/page-picks.js";
import {
	isAdminPreviewPath,
	mergePreviewRoutes,
	normalizePreviewPath,
	parsePreviewBridgeMessage,
	PREVIEW_EDITOR_RETURN_PARAM,
	previewCommand,
	displayPreviewPath,
	previewDocumentPath,
	sortPreviewRoutes,
	type PreviewLink,
	type PreviewSnapshot,
} from "../../shared/preview-navigation.js";
import {
	canGoBack,
	canGoForward,
	createPreviewHistory,
	currentPreviewEntry,
	pushPreviewEntry,
	recordPreviewReport,
	stepPreviewHistory,
	type PreviewHistory,
} from "../preview-history.js";
import { CommentBox } from "../page-picks/CommentBox.js";
import type { PageSelection } from "../page-picks/use-page-picks.js";
import { PreviewAddressBar } from "./PreviewAddressBar.js";
import { PreviewIllustration, type PreviewIllustrationState } from "./PreviewIllustration.js";

type Viewport = "desktop" | "tablet" | "mobile";

const VIEWPORTS = [
	{ id: "desktop", label: "Desktop", Icon: Desktop, frame: "w-full" },
	{
		id: "tablet",
		label: "Tablet",
		Icon: DeviceTablet,
		frame: "w-[768px] max-w-full rounded-2xl border border-border shadow-sm",
	},
	{
		id: "mobile",
		label: "Mobile",
		Icon: DeviceMobile,
		frame: "w-[390px] max-w-full rounded-2xl border border-border shadow-sm",
	},
] as const;

/** Wait this long for a manual Reload's server-side re-render before reloading anyway. */
const MANUAL_REFRESH_WAIT_MS = 8000;
const LOADING_TIMEOUT_MS = 20000;
/** Admin waits for the builder to sign the owner in, which it gives up on by itself, and then loads. */
const ADMIN_LOADING_TIMEOUT_MS = 45_000;
const BRIDGE_GRACE_MS = 600;
/**
 * A STALE snapshot means a fresh render was still running when the page was
 * served. Each retry reload joins that render server-side for up to 5s, so a
 * few spaced retries pick up the edit without a manual reload.
 */
const STALE_RETRY_DELAY_MS = 2500;
const STALE_RETRY_LIMIT = 6;
/** After the retries, poll snapshot freshness (no render, no reload) with backoff. */
const STALE_POLL_MIN_MS = 3000;
const STALE_POLL_MAX_MS = 15000;

export const ADMIN_HOME_PATH = "/_emdash/admin";
const ADMIN_LOGIN_PATH = "/_emdash/admin/login";
/**
 * Admin signs in again by itself at most once in this long after landing on
 * EmDash's login page. Landing there again sooner means signing in is not
 * working, and another attempt would only loop.
 */
const ADMIN_SIGN_IN_INTERVAL_MS = 15_000;

/** The builder signed the owner in, yet EmDash still asked for a login. */
const SIGN_IN_NOT_KEPT = {
	title: "Couldn't sign in to Admin",
	text: "Your browser didn't keep the sign-in. If it blocks cookies, allow them for this page, then try again.",
};

const MENU_POPUP =
	"preview-popover min-w-40 rounded-2xl border border-border bg-surface-raised p-1 text-text-primary shadow-lg outline-none";
const MENU_ITEM =
	"flex h-9 cursor-default items-center gap-2 rounded-xl pr-3 pl-2 text-sm text-text-primary no-underline outline-none select-none data-highlighted:bg-surface-sunken data-disabled:opacity-50";

function originOf(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		return new URL(url).origin;
	} catch {
		return undefined;
	}
}

/** A quick-tunnel preview can be opened as a top-level page; the preview proxy refuses that elsewhere. */
export function isQuickTunnel(url: string | undefined): boolean {
	if (!url) return false;
	try {
		return new URL(url).hostname.endsWith(".trycloudflare.com");
	} catch {
		return false;
	}
}

/**
 * Sending a frame that shows `from` to `to` only scrolls it: `to` has a fragment and is otherwise
 * the same URL. The document stays, even the same URL with the same fragment.
 */
function onlyScrolls(from: string, to: string): boolean {
	const before = new URL(from);
	const after = new URL(to);
	if (!after.hash) return false;
	before.hash = "";
	after.hash = "";
	return before.href === after.href;
}

/**
 * Signs the owner in to the editor, then lands on `path`. The builder does it, since it knows
 * whose site this is. A quick tunnel has no proxy to hand the session over, so there EmDash does.
 */
export function adminLoginHref(url: string, path: string): string {
	if (isQuickTunnel(url)) {
		return `${url}_emdash/api/auth/dev-bypass?redirect=${encodeURIComponent(path).replaceAll("%2F", "/")}`;
	}
	// Named by the preview: while the app switches projects, the address bar is ahead of it.
	const projectId = /^\d+-([0-9a-f-]{36})-/.exec(new URL(url).hostname)?.[1] ?? "";
	return new URL(adminSignInPath(projectId, path), window.location.origin).href;
}

/**
 * Where the frame loads `path`. Admin signs in on every load: its session can
 * lapse (a restored editor, a sign-out), and EmDash then sends the frame to a
 * login page the builder has no use for.
 */
function frameHref(kind: "site" | "admin", frameBase: string, path: string): string {
	return kind === "admin" ? adminLoginHref(frameBase, path) : new URL(path, frameBase).href;
}

/**
 * The Admin page to return to when the frame reports EmDash's login page, or
 * undefined for any other page. Only an Admin page other than the login itself
 * is followed from its `redirect`; anything else returns to the Admin home.
 */
function adminSignInTarget(path: string): string | undefined {
	const base = "http://preview.invalid";
	const pathname = (href: string) => new URL(href, base).pathname.replace(/\/+$/, "");
	let url: URL;
	try {
		url = new URL(path, base);
	} catch {
		return undefined;
	}
	if (url.origin !== base || pathname(url.href) !== ADMIN_LOGIN_PATH) return undefined;
	const redirect = normalizePreviewPath(url.searchParams.get("redirect") ?? "");
	if (!redirect) return ADMIN_HOME_PATH;
	const target = pathname(redirect);
	const inAdmin = target === ADMIN_HOME_PATH || target.startsWith(`${ADMIN_HOME_PATH}/`);
	return inAdmin && target !== ADMIN_LOGIN_PATH ? redirect : ADMIN_HOME_PATH;
}

function pathStorageKey(url: string): string {
	return `emdash-build:preview-path:${originOf(url) ?? url}`;
}

function readStoredPath(url: string): string {
	try {
		const stored = normalizePreviewPath(sessionStorage.getItem(pathStorageKey(url)));
		return stored && !isAdminPreviewPath(stored) ? stored : "/";
	} catch {
		return "/";
	}
}

function initialPath(kind: "site" | "admin", url: string | undefined): string {
	if (kind === "admin") return ADMIN_HOME_PATH;
	return url ? readStoredPath(url) : "/";
}

/** One preview frame and its browser row. Site follows the draft or live site; Admin the editor. */
export function PreviewBrowser({
	kind,
	url,
	liveUrl,
	reloadKey,
	cmsReady = false,
	buildComplete = false,
	previewRestarting = false,
	reopenState,
	onRetryRecovery,
	onPreviewPathChange,
	onRefreshRoute,
	onCheckRouteSnapshot,
	slotWait,
	paused = false,
	selection,
	onOpenAdmin,
	adminRequest,
}: {
	kind: "site" | "admin";
	url?: string;
	liveUrl?: string;
	reloadKey?: number;
	cmsReady?: boolean;
	buildComplete?: boolean;
	previewRestarting?: boolean;
	reopenState?: "waking" | "ready" | "failed" | "unknown" | "needsChat";
	onRetryRecovery?: () => void;
	onPreviewPathChange?: (path: string) => void;
	onRefreshRoute?: (path: string) => Promise<{ refreshed: boolean }>;
	onCheckRouteSnapshot?: (path: string) => Promise<"current" | "stale" | "missing">;
	slotWait?: { ahead?: number; gaveUp?: boolean };
	paused?: boolean;
	/** Left out while nothing on the page can be picked. */
	selection?: PageSelection;
	/** The owner pressed something on the page that opens this Admin page. */
	onOpenAdmin?: (path: string) => void;
	/** The Admin page last asked for from the site; a new object asks again. */
	adminRequest?: { path: string };
}) {
	const [target, setTarget] = useState<"draft" | "live">("draft");
	const [viewport, setViewport] = useState<Viewport>("desktop");
	const [history, setHistoryState] = useState(() => createPreviewHistory(initialPath(kind, url)));
	const historyRef = useRef(history);
	const [pageTitle, setPageTitle] = useState("");
	const [snapshot, setSnapshot] = useState<PreviewSnapshot>("live");
	/** Bumped on every bridge report so a repeated STALE schedules another retry. */
	const [reportCount, setReportCount] = useState(0);
	const onOpenAdminRef = useRef(onOpenAdmin);
	onOpenAdminRef.current = onOpenAdmin;
	const onPicksEvent = useRef<((event: PicksEvent) => void) | undefined>(undefined);
	const staleRetries = useRef({ path: "", count: 0 });
	const [routes, setRoutes] = useState<Map<string, PreviewLink>>(() => new Map());
	const [loading, setLoading] = useState(false);
	/** `signin`: Admin landed on EmDash's login page again, so signing in is not holding. */
	const [frameStatus, setFrameStatus] = useState<"loading" | "ready" | "error" | "signin">(
		"loading",
	);
	/** What the builder said when it could not sign the owner in; unset when EmDash dropped the sign-in. */
	const [signInProblem, setSignInProblem] = useState<AdminProblem>();
	/** A problem named by a page that has not finished loading; its load must not pass for a retry's. */
	const problemBeforeLoad = useRef<AdminProblem | undefined>(undefined);
	const bridgeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	/** A page loaded without reporting through the bridge, and the wait for it is still running. */
	const bridgePending = useRef(false);
	const clearBridgeTimer = useCallback(() => {
		clearTimeout(bridgeTimer.current);
		bridgePending.current = false;
	}, []);
	const [refreshing, setRefreshing] = useState(false);
	/** The deployed site has no bridge, so its in-page navigation cannot be followed. */
	const [livePathUnknown, setLivePathUnknown] = useState(false);
	const iframeRef = useRef<HTMLIFrameElement>(null);
	/** True once the current document's injected bridge has reported in. */
	const bridgeReady = useRef(false);
	const targetRef = useRef(target);
	targetRef.current = target;
	const urlRef = useRef(url);
	urlRef.current = url;
	/** Set when the app itself navigates the frame, so other loads are in-page navigation. */
	const expectingLoad = useRef(false);
	const lastDoc = useRef<string | undefined>(undefined);
	/** The document the app is navigating away from; its late reports are not the new page. */
	const leavingDoc = useRef<string | undefined>(undefined);
	const refreshInFlight = useRef(false);
	const refreshGeneration = useRef(0);

	const setHistory = useCallback(
		(next: PreviewHistory | ((current: PreviewHistory) => PreviewHistory)) => {
			const value = typeof next === "function" ? next(historyRef.current) : next;
			historyRef.current = value;
			setHistoryState(value);
		},
		[],
	);

	const path = currentPreviewEntry(history);
	const siteBase = target === "live" && liveUrl ? liveUrl : url;
	const frameBase = kind === "site" ? siteBase : url;
	const frameOrigin = originOf(frameBase);
	const frameOriginRef = useRef(frameOrigin);
	frameOriginRef.current = frameOrigin;
	const currentHref = frameBase ? new URL(path, frameBase).href : undefined;
	/** What loading the current route requests: for Admin, a sign-in that lands on it. */
	const currentLoadHref = frameBase ? frameHref(kind, frameBase, path) : undefined;
	const currentLoadHrefRef = useRef(currentLoadHref);
	currentLoadHrefRef.current = currentLoadHref;
	/** When Admin last signed in by itself; the user's own reloads and steps clear it. */
	const lastAutoSignIn = useRef(Number.NEGATIVE_INFINITY);
	const livePathHidden = kind === "site" && target === "live" && livePathUnknown;
	const needsEditor = kind === "admin" || target === "draft";
	const editorWaking =
		(previewRestarting || reopenState === "waking" || reopenState === "unknown") &&
		needsEditor &&
		Boolean(url);
	const editorWakingRef = useRef(editorWaking);
	editorWakingRef.current = editorWaking;
	/** The editor is up again, not stopped in a failed restore. */
	const editorBackRef = useRef(false);
	editorBackRef.current = !editorWaking && reopenState !== "failed" && reopenState !== "needsChat";
	/** The current document was requested while the editor was down, so it may be the "starting" answer. */
	const sentWhileDown = useRef(false);
	const currentHrefRef = useRef(currentHref);
	currentHrefRef.current = currentHref;
	// The document the frame shows, when the app knows it: a fragment change from it loads nothing.
	const knownHrefRef = useRef(currentHref);
	knownHrefRef.current = livePathHidden ? undefined : currentHref;
	const editHref = useMemo(() => {
		if (kind !== "site" || !url || !/^\/s\/[0-9a-f-]{36}$/i.test(window.location.pathname)) {
			return undefined;
		}
		const builderReturn = `${window.location.pathname}${window.location.search}`;
		const redirect = new URL(path, url);
		redirect.searchParams.set(PREVIEW_EDITOR_RETURN_PARAM, builderReturn);
		return adminLoginHref(url, `${redirect.pathname}${redirect.search}${redirect.hash}`);
	}, [kind, path, url]);

	/**
	 * Bumping `key` swaps in a new frame that opens `src`. React sets `src` before it inserts the
	 * frame, so the new frame loads no blank page first.
	 */
	const [frameMount, setFrameMount] = useState<{ key: number; src?: string }>({ key: 0 });
	// With no frame shown, the next one starts blank, not on a page a replaced frame opened.
	if (!frameBase && frameMount.src) setFrameMount({ key: frameMount.key });
	/** A new frame replaces this one at the next render; until then, loads go to the new frame. */
	const replacingFrame = useRef(false);
	useLayoutEffect(() => {
		replacingFrame.current = false;
	}, [frameMount.key]);

	/**
	 * Load `href` in the frame. `elsewhere`: the frame shows no page of this site, because it is
	 * new, unloaded for a pause, or showing the other site, so setting its src always loads.
	 */
	const loadFrame = useCallback((href: string, { elsewhere = false } = {}) => {
		const iframe = iframeRef.current;
		if (!iframe) return;
		const shown = elsewhere ? null : knownHrefRef.current;
		// Whether setting `href` would only scroll the page. When the app cannot tell which page
		// of this site the frame shows, any URL with a fragment might.
		const scrolls =
			shown === null
				? false
				: shown === undefined
					? Boolean(new URL(href).hash)
					: onlyScrolls(shown, href);
		if (scrolls && shown && shown !== href && !replacingFrame.current) {
			// A new fragment on a page the app knows: the browser scrolls it, with no load to wait for.
			iframe.src = href;
			return;
		}
		bridgeReady.current = false;
		problemBeforeLoad.current = undefined;
		setSignInProblem(undefined);
		clearBridgeTimer();
		setFrameStatus("loading");
		expectingLoad.current = true;
		setLivePathUnknown(false);
		setLoading(true);
		leavingDoc.current = lastDoc.current;
		sentWhileDown.current = editorWakingRef.current;
		if (scrolls || replacingFrame.current) {
			// The page must load again, a failed one say, but setting its own URL would only
			// scroll it. A new frame always loads, and keeps the fragment.
			replacingFrame.current = true;
			setFrameMount(({ key }) => ({ key: key + 1, src: href }));
			return;
		}
		iframe.src = href;
	}, []);

	const reloadFrame = useCallback(() => {
		const iframe = iframeRef.current;
		const origin = frameOriginRef.current;
		if (!iframe || !origin) return;
		if (kind === "admin") {
			// A reload signs in again, so it also mends a lapsed session.
			lastAutoSignIn.current = Number.NEGATIVE_INFINITY;
			if (!currentLoadHrefRef.current) return;
			// It lands back on this entry, even through a redirect.
			setHistory((current) => pushPreviewEntry(current, currentPreviewEntry(current)));
			loadFrame(currentLoadHrefRef.current);
		} else if (bridgeReady.current && iframe.contentWindow) {
			bridgeReady.current = false;
			clearBridgeTimer();
			setFrameStatus("loading");
			setLoading(true);
			sentWhileDown.current = editorWakingRef.current;
			iframe.contentWindow.postMessage(previewCommand("reload"), origin);
		} else if (currentHrefRef.current) {
			loadFrame(currentHrefRef.current);
		}
	}, [kind, loadFrame, setHistory]);
	const reloadFrameRef = useRef(reloadFrame);
	reloadFrameRef.current = reloadFrame;

	// A new project preview starts from its last viewed route in this tab.
	useEffect(() => {
		if (!url) return;
		setHistory(createPreviewHistory(initialPath(kind, url)));
		setRoutes(new Map());
		setSnapshot("live");
	}, [url, kind, setHistory]);

	// The iframe's src is owned imperatively: in-page navigation must never
	// be overwritten by a React re-render, and reload must keep the route.
	// React only gives a replacement frame its first page.
	// The draft site and Admin both need the editor's container; the live site does not.
	const pausedFrame = paused && (kind === "admin" || target === "draft");
	const pausedFrameRef = useRef(pausedFrame);
	pausedFrameRef.current = pausedFrame;
	const unloadedForPause = useRef(false);
	/** A frame first opened while paused: its first load, which signs in to Admin, waits. */
	const pendingFirstLoad = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!frameBase) return;
		setHistory((current) => pushPreviewEntry(current, currentPreviewEntry(current)));
		const firstLoad = frameHref(kind, frameBase, currentPreviewEntry(historyRef.current));
		lastAutoSignIn.current = Number.NEGATIVE_INFINITY;
		if (pausedFrameRef.current) {
			unloadedForPause.current = true;
			pendingFirstLoad.current = firstLoad;
			return;
		}
		pendingFirstLoad.current = undefined;
		loadFrame(firstLoad, { elsewhere: true });
		// Only a frame base change (draft/live, project) reloads here.
	}, [frameBase]);

	// A paused editor has no dev server: unload its frame so the HMR client stops
	// polling, and load the route again once the editor resumes.
	useEffect(() => {
		const iframe = iframeRef.current;
		if (pausedFrame) {
			if (iframe && !unloadedForPause.current) iframe.src = "about:blank";
			unloadedForPause.current = true;
			return;
		}
		if (!unloadedForPause.current) return;
		unloadedForPause.current = false;
		const href = pendingFirstLoad.current ?? currentLoadHrefRef.current;
		pendingFirstLoad.current = undefined;
		if (href) loadFrame(href, { elsewhere: true });
	}, [pausedFrame, loadFrame]);

	/** Bumped when the editor comes back to a draft page that did not load. */
	const [wakeRetries, setWakeRetries] = useState(0);
	// Agent mutations broadcast a reload; coalesce bursts from consecutive
	// tools. They change the draft only, so Admin and live-site views are left alone.
	// The editor's return broadcasts one too, so a retry after waking joins it.
	useEffect(() => {
		if ((!reloadKey && !wakeRetries) || kind !== "site") return;
		const timer = setTimeout(() => {
			// A frame unloaded for a pause loads its route again when the editor resumes.
			if (targetRef.current !== "draft" || pausedFrameRef.current) return;
			reloadFrameRef.current();
		}, 250);
		return () => clearTimeout(timer);
	}, [reloadKey, wakeRetries, kind]);

	/** Load the route again now the editor is back: Admin signs in again, the draft joins a reload. */
	const retryAfterWake = useCallback(() => {
		if (kind === "admin") {
			reloadFrame();
			return;
		}
		// Its error screen would otherwise land before the retry does.
		clearBridgeTimer();
		setFrameStatus("loading");
		setWakeRetries((count) => count + 1);
	}, [kind, reloadFrame]);
	const retryAfterWakeRef = useRef(retryAfterWake);
	retryAfterWakeRef.current = retryAfterWake;
	/** A page requested while the editor was down failed after it came back: try it once more. */
	const retriedAfterWake = useCallback(() => {
		if (!sentWhileDown.current || !editorBackRef.current || pausedFrameRef.current) return false;
		// The retry is requested with the editor up, so it is the only one.
		retryAfterWakeRef.current();
		return true;
	}, []);
	const showSignInProblem = useCallback(
		(problem: AdminProblem) => {
			bridgeReady.current = true;
			clearBridgeTimer();
			setLoading(false);
			if (problem !== "not-owner" && retriedAfterWake()) return;
			setSignInProblem(problem);
			setFrameStatus("signin");
		},
		[clearBridgeTimer, retriedAfterWake],
	);

	useEffect(() => {
		if (!loading) return;
		const timer = setTimeout(
			() => {
				setLoading(false);
				if (
					!bridgeReady.current &&
					// In Admin, only the app's own load: a download link or a cancelled "Leave site?"
					// prompt starts a navigation that never replaces its page, and the page still works.
					(kind === "admin"
						? expectingLoad.current
						: targetRef.current === "draft" && (buildComplete || reopenState)) &&
					// Only the app's own load gets another try: a page the user's cancelled
					// navigation kept still works, and reloading it would lose what they did.
					!(expectingLoad.current && retriedAfterWake())
				) {
					setFrameStatus("error");
				}
			},
			kind === "admin" ? ADMIN_LOADING_TIMEOUT_MS : LOADING_TIMEOUT_MS,
		);
		return () => clearTimeout(timer);
	}, [loading, kind, buildComplete, reopenState, retriedAfterWake]);
	useEffect(() => () => clearTimeout(bridgeTimer.current), []);

	useEffect(() => {
		const retries = staleRetries.current;
		if (snapshot !== "stale") {
			retries.count = 0;
			return;
		}
		// A reload cannot freshen it while the editor is down (waking, paused, or not restored);
		// it would only flicker, or put a page back into a frame unloaded for a pause.
		const editorDown =
			editorWaking || pausedFrame || reopenState === "failed" || reopenState === "needsChat";
		if (kind !== "site" || target !== "draft" || editorDown) return;
		const documentPath = previewDocumentPath(path);
		if (retries.path !== documentPath) {
			retries.path = documentPath;
			retries.count = 0;
		}
		if (retries.count < STALE_RETRY_LIMIT) {
			const timer = setTimeout(() => {
				retries.count += 1;
				reloadFrameRef.current();
			}, STALE_RETRY_DELAY_MS);
			return () => clearTimeout(timer);
		}
		if (!onCheckRouteSnapshot) return;
		// The render outlasted the retries. Ask cheaply whether it has landed
		// (or the route stopped being cacheable) and reload exactly once then.
		let cancelled = false;
		let delay = STALE_POLL_MIN_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			if (document.visibilityState !== "hidden") {
				const state = await onCheckRouteSnapshot(documentPath).catch(() => "stale" as const);
				if (cancelled) return;
				if (state !== "stale") {
					retries.count = 0;
					reloadFrameRef.current();
					return;
				}
			}
			delay = Math.min(delay * 2, STALE_POLL_MAX_MS);
			timer = setTimeout(poll, delay);
		};
		timer = setTimeout(poll, delay);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [
		snapshot,
		path,
		kind,
		target,
		editorWaking,
		pausedFrame,
		reopenState,
		reportCount,
		onCheckRouteSnapshot,
	]);

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const iframe = iframeRef.current;
			if (!iframe || event.source !== iframe.contentWindow || replacingFrame.current) return;
			// Only the builder's own page, shown instead of Admin, speaks from the builder's address.
			const problem =
				kind === "admin" && event.origin === window.location.origin
					? readAdminProblem(event.data)
					: undefined;
			if (problem) {
				if (expectingLoad.current) problemBeforeLoad.current = problem;
				else showSignInProblem(problem);
				return;
			}
			if (event.origin !== frameOriginRef.current) return;
			const picksEvent = readPicksEvent(event.data);
			if (picksEvent) return onPicksEvent.current?.(picksEvent);
			const message = parsePreviewBridgeMessage(event.data);
			if (!message) return;
			if (message.type === "open-admin") {
				// Pressing something gives the page the keyboard. A page can also take it by itself in
				// some browsers, which gains it no more than a switch to the owner's own Admin.
				if (targetRef.current === "draft" && document.activeElement === iframe) {
					onOpenAdminRef.current?.(message.path);
				}
				return;
			}
			if (message.type === "navigating") {
				bridgeReady.current = false;
				// The page the app is replacing says so late; the app's own load already set this.
				if (!expectingLoad.current) sentWhileDown.current = editorWakingRef.current;
				clearBridgeTimer();
				setFrameStatus("loading");
				setLoading(true);
				return;
			}
			const signInTarget = kind === "admin" ? adminSignInTarget(message.path) : undefined;
			// A login page reporting while the app's own load is under way is the page being left.
			if (signInTarget && expectingLoad.current) {
				if (message.doc) leavingDoc.current = message.doc;
				return;
			}
			if (message.doc) {
				if (
					message.doc === leavingDoc.current &&
					message.path !== currentPreviewEntry(historyRef.current)
				) {
					return;
				}
				leavingDoc.current = undefined;
				lastDoc.current = message.doc;
			}
			const now = performance.now();
			if (
				signInTarget &&
				urlRef.current &&
				now - lastAutoSignIn.current >= ADMIN_SIGN_IN_INTERVAL_MS
			) {
				// The login page is left for good: its later reports are dropped as a leaving page's.
				lastAutoSignIn.current = now;
				loadFrame(adminLoginHref(urlRef.current, signInTarget));
				return;
			}
			bridgeReady.current = true;
			clearBridgeTimer();
			setLoading(false);
			if (signInTarget) {
				// Signing in again did not hold. Say so, rather than show a login the builder
				// cannot use, and keep the entry it was meant to reach for the next attempt.
				setFrameStatus("signin");
				return;
			}
			setFrameStatus("ready");
			setHistory((current) => recordPreviewReport(current, message.path, message.replace));
			if (kind === "admin") return;
			setPageTitle(message.title);
			setSnapshot(message.snapshot);
			setReportCount((count) => count + 1);
			setRoutes((known) => mergePreviewRoutes(known, message, message.links));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [kind, setHistory, loadFrame, showSignInProblem]);

	// Remember the draft route across app reloads and tell the agent which
	// page to keep fresh when it edits the site.
	const lastReportedPath = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (kind !== "site" || !url || target !== "draft") return;
		try {
			if (!isAdminPreviewPath(path)) sessionStorage.setItem(pathStorageKey(url), path);
		} catch {
			// Storage can be unavailable in private modes; navigation still works.
		}
		const documentPath = previewDocumentPath(path);
		if (lastReportedPath.current === documentPath) return;
		lastReportedPath.current = documentPath;
		onPreviewPathChange?.(documentPath);
	}, [kind, path, url, target, onPreviewPathChange]);

	useEffect(() => {
		if (!liveUrl && target === "live") setTarget("draft");
	}, [liveUrl, target]);

	const navigate = useCallback(
		(input: string) => {
			const next = normalizePreviewPath(input, originOf(frameBase));
			if (!next || !frameBase) return;
			setHistory((current) => pushPreviewEntry(current, next));
			lastAutoSignIn.current = Number.NEGATIVE_INFINITY;
			loadFrame(frameHref(kind, frameBase, next));
		},
		[kind, frameBase, setHistory, loadFrame],
	);

	useEffect(() => {
		if (adminRequest) navigate(adminRequest.path);
	}, [adminRequest]);

	const step = useCallback(
		(delta: -1 | 1) => {
			const next = stepPreviewHistory(historyRef.current, delta);
			if (next === historyRef.current || !frameBase) return;
			setHistory(next);
			lastAutoSignIn.current = Number.NEGATIVE_INFINITY;
			loadFrame(frameHref(kind, frameBase, currentPreviewEntry(next)));
		},
		[kind, frameBase, setHistory, loadFrame],
	);

	// One server re-render at a time, released at a fixed deadline. If the
	// render outlasts it, reload with the current cache and reload again when
	// the fresh render lands, but only if the user is still on that route.
	const manualReload = useCallback(async () => {
		if (refreshInFlight.current) return;
		if (kind !== "site" || target !== "draft" || !onRefreshRoute) {
			reloadFrame();
			return;
		}
		const documentPath = previewDocumentPath(currentPreviewEntry(historyRef.current));
		const attempt = ++refreshGeneration.current;
		const project = url;
		const stillHere = () =>
			refreshGeneration.current === attempt &&
			urlRef.current === project &&
			targetRef.current === "draft" &&
			previewDocumentPath(currentPreviewEntry(historyRef.current)) === documentPath;
		refreshInFlight.current = true;
		setRefreshing(true);
		const refresh = onRefreshRoute(documentPath)
			.then((result) => result?.refreshed === true)
			.catch(() => false);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const inTime = await Promise.race([
			refresh.then(() => true),
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), MANUAL_REFRESH_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
		refreshInFlight.current = false;
		setRefreshing(false);
		if (stillHere()) reloadFrameRef.current();
		if (!inTime && (await refresh) && stillHere()) reloadFrameRef.current();
	}, [kind, target, url, onRefreshRoute, reloadFrame]);

	const onFrameLoad = useCallback(() => {
		// The frame being replaced finished something late; the new frame's load is the one awaited.
		if (replacingFrame.current) return;
		const problem = problemBeforeLoad.current;
		if (problem) {
			problemBeforeLoad.current = undefined;
			expectingLoad.current = false;
			showSignInProblem(problem);
			return;
		}
		setLoading(false);
		// Admin and the draft always carry the bridge; a page without it is an error page.
		const watched = () => kind === "admin" || targetRef.current === "draft";
		if (watched() && !bridgeReady.current) {
			clearBridgeTimer();
			bridgePending.current = true;
			bridgeTimer.current = setTimeout(() => {
				bridgePending.current = false;
				if (!bridgeReady.current && watched() && !retriedAfterWake()) setFrameStatus("error");
			}, BRIDGE_GRACE_MS);
		}
		if (!expectingLoad.current && kind === "site" && targetRef.current === "live") {
			setLivePathUnknown(true);
		}
		expectingLoad.current = false;
	}, [kind, retriedAfterWake, showSignInProblem]);

	const routeList = useMemo(() => {
		const all = new Map(routes);
		if (!all.has("/")) all.set("/", { path: "/" });
		const current = previewDocumentPath(path);
		if (!isAdminPreviewPath(current) && !all.has(current)) {
			all.set(current, { path: current, label: pageTitle || undefined });
		}
		return sortPreviewRoutes(all.values());
	}, [routes, path, pageTitle]);

	const activeViewport = VIEWPORTS.find((option) => option.id === viewport) ?? VIEWPORTS[0];
	const ViewportIcon = activeViewport.Icon;
	const draftFallback =
		kind === "site" &&
		target === "draft" &&
		Boolean(frameBase) &&
		(buildComplete || reopenState !== undefined);
	// Admin's own trouble once its editor is up: a page without the bridge, or a sign-in that did not hold.
	const adminFallback =
		kind !== "admin" || !frameBase
			? undefined
			: reopenState === "failed" || reopenState === "unknown" || reopenState === "needsChat"
				? reopenState
				: frameStatus === "ready"
					? undefined
					: editorWaking
						? "waking"
						: frameStatus === "error" || frameStatus === "signin"
							? frameStatus
							: undefined;
	// A page that failed while the editor restarted gets another try once it is back,
	// unless waking failed, or the frame is unloaded for a pause or already loading something else.
	// A draft page still waiting for its bridge then is the editor's "starting" answer too.
	// Before paint, so the failed page's error screen never shows between waking and the retry.
	const wasWaking = useRef(editorWaking);
	useLayoutEffect(() => {
		const woke = wasWaking.current && !editorWaking;
		wasWaking.current = editorWaking;
		if (
			!woke ||
			reopenState === "failed" ||
			reopenState === "needsChat" ||
			pausedFrameRef.current ||
			expectingLoad.current
		) {
			return;
		}
		// Failed, or loaded without the bridge and still in its grace period; not still loading,
		// and not a working page a cancelled navigation left.
		const inGrace = bridgePending.current;
		if (
			(kind === "admin" || targetRef.current === "draft") &&
			(frameStatus === "error" || frameStatus === "signin" || inGrace)
		) {
			retryAfterWake();
		}
	}, [editorWaking, kind, frameStatus, reopenState, retryAfterWake]);
	// A draft page cannot load while the editor wakes or restarts, so that is no error.
	const draftWaking =
		kind === "site" && target === "draft" && editorWaking && frameStatus !== "ready";
	const picking = kind === "site" && target === "draft" ? selection : undefined;
	const screen =
		pausedFrame && frameBase
			? "paused"
			: !draftFallback
				? (adminFallback ?? (draftWaking && frameBase ? "waking" : undefined))
				: reopenState === "failed" || reopenState === "unknown" || reopenState === "needsChat"
					? reopenState
					: frameStatus === "ready"
						? undefined
						: draftWaking
							? "waking"
							: frameStatus === "error"
								? "error"
								: "loading";
	// While picking, a reload changes the page in place instead of covering it.
	const fallback = screen === "loading" && picking?.on && reportCount ? undefined : screen;
	// The page shown while the editor is down is the saved one: its links and forms would fail
	// and be lost, so it holds still until the editor is back. The address bar says why.
	const savedPageOnly = kind === "site" && !fallback && editorWaking && frameStatus === "ready";
	const previewBlocked =
		editorWaking ||
		fallback === "failed" ||
		fallback === "error" ||
		fallback === "signin" ||
		fallback === "needsChat" ||
		fallback === "paused";
	const pagePath = previewDocumentPath(path);
	const comment =
		picking?.on && !fallback && picking.open?.pick.path === pagePath ? picking.open : undefined;
	onPicksEvent.current = (event) => {
		if (event.type === "place") return comment && picking?.place(event.rect);
		// Pressing the page, or a key in it, gives it the keyboard. Without that nobody pressed
		// anything: the site's own code can post here too.
		if (!picking?.on || document.activeElement !== iframeRef.current) return;
		if (event.type === "escape") {
			if (comment) picking.cancel();
			else picking.turnOff();
		} else picking.press(event.thing, event.rect, pagePath, iframeRef.current?.clientWidth ?? 0);
	};
	// What the owner says about a thing is not the page's business.
	const asSeen = ({ path: _path, comment: _comment, ...thing }: PagePick): PageThing => thing;
	const picksView: PicksView = {
		on: Boolean(picking?.on),
		picked: (picking?.picks?.things ?? []).filter((pick) => pick.path === pagePath).map(asSeen),
		...(comment ? { open: asSeen(comment.pick), reveal: comment.asked } : {}),
	};
	// Asked for from the chat, it may be on another page.
	const asked = selection?.open?.asked;
	const answered = useRef(asked);
	useEffect(() => {
		if (!selection?.open || asked === answered.current) return;
		if (target === "live") return setTarget("draft");
		answered.current = asked;
		if (selection.open.pick.path !== pagePath) navigate(selection.open.pick.path);
	}, [asked, target]);
	const picksShown = useRef(false);
	useEffect(() => {
		if (!frameOrigin || (!picksView.on && !picksShown.current)) return;
		picksShown.current = picksView.on;
		iframeRef.current?.contentWindow?.postMessage(picksCommand(picksView), frameOrigin);
	}, [reportCount, frameOrigin, JSON.stringify(picksView)]);

	const addressLabel =
		reopenState === "unknown" && needsEditor
			? "Reconnecting…"
			: editorWaking
				? "Waking editor…"
				: fallback === "needsChat"
					? "Site not ready"
					: fallback === "paused"
						? "Preview paused"
						: fallback === "failed" || fallback === "error" || fallback === "signin"
							? kind === "admin"
								? "Admin unavailable"
								: "Preview unavailable"
							: !frameBase
								? "Preparing preview…"
								: livePathHidden
									? "Live site"
									: displayPreviewPath(path);
	const signInCopy = signInProblem ? ADMIN_PROBLEMS[signInProblem] : SIGN_IN_NOT_KEPT;
	const ahead = slotWait?.ahead;
	const slotsBusy = Boolean(slotWait?.gaveUp);
	const queueText =
		!slotWait || slotsBusy
			? undefined
			: ahead === undefined
				? "Every build slot is in use."
				: ahead === 0
					? "Yours is next."
					: `${ahead} ${ahead === 1 ? "site" : "sites"} ahead of yours.`;
	// Follows the headings below: the overlay's when there is a fallback, else the placeholder's.
	const illustration: PreviewIllustrationState = fallback
		? fallback === "needsChat" || fallback === "paused" || fallback === "error"
			? fallback
			: fallback === "signin"
				? "error"
				: fallback === "failed"
					? slotsBusy
						? "busy"
						: "failed"
					: fallback === "unknown"
						? "reconnecting"
						: queueText
							? "queued"
							: "opening"
		: slotsBusy
			? "busy"
			: queueText
				? "queued"
				: "preparing";
	const navBlocked = !frameBase || previewBlocked;
	const showEdit = kind === "site" && target === "draft" && cmsReady && buildComplete && editHref;
	const editDisabled = loading || previewBlocked || Boolean(fallback) || !bridgeReady.current;
	const openHref =
		kind === "site" && (target === "live" || isQuickTunnel(url)) ? currentHref : undefined;
	const hasActions = Boolean(showEdit || openHref);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{editorWaking && !fallback ? (
				<span role="status" className="sr-only">
					Waking editor
				</span>
			) : null}
			<div className="preview-browser-row flex min-h-11 shrink-0 items-center gap-1 border-b border-border px-2">
				<button
					type="button"
					onClick={() => step(-1)}
					disabled={navBlocked || !canGoBack(history)}
					className="icon-button disabled:pointer-events-none disabled:opacity-35"
					title="Back"
					aria-label="Back"
				>
					<CaretLeft size={16} />
				</button>
				<button
					type="button"
					onClick={() => step(1)}
					disabled={navBlocked || !canGoForward(history)}
					className="icon-button disabled:pointer-events-none disabled:opacity-35"
					title="Forward"
					aria-label="Forward"
				>
					<CaretRight size={16} />
				</button>
				<button
					type="button"
					onClick={() => void manualReload()}
					disabled={navBlocked || livePathHidden}
					className="icon-button disabled:pointer-events-none disabled:opacity-35"
					title={livePathHidden ? "Choose a page to reload the live site" : "Reload preview"}
					aria-label="Reload preview"
				>
					<ArrowClockwise
						size={16}
						className={
							loading || refreshing || editorWaking
								? "animate-spin motion-reduce:animate-none"
								: undefined
						}
					/>
				</button>

				<div className="ml-1 flex min-w-0 flex-1">
					<PreviewAddressBar
						label={addressLabel}
						path={kind === "site" ? path : undefined}
						routes={routeList}
						stale={kind === "site" && snapshot === "stale"}
						disabled={!frameBase || kind === "admin" || previewBlocked}
						leading={
							kind === "site" && liveUrl ? (
								<Menu.Root>
									<Menu.Trigger
										className="preview-chip"
										data-target={target}
										aria-label={`Site version: ${target === "live" ? "Live" : "Draft"}`}
									>
										{target === "live" ? "Live" : "Draft"}
										<CaretDown size={10} weight="bold" aria-hidden="true" />
									</Menu.Trigger>
									<Menu.Portal>
										<Menu.Positioner align="start" sideOffset={6} className="z-50">
											<Menu.Popup className={MENU_POPUP}>
												<Menu.RadioGroup
													value={target}
													onValueChange={(value) => setTarget(value as "draft" | "live")}
												>
													{(["draft", "live"] as const).map((value) => (
														<Menu.RadioItem
															key={value}
															value={value}
															closeOnClick
															className={MENU_ITEM}
														>
															<span className="flex-1">{value === "live" ? "Live" : "Draft"}</span>
															<Menu.RadioItemIndicator className="flex">
																<Check size={14} weight="bold" />
															</Menu.RadioItemIndicator>
														</Menu.RadioItem>
													))}
												</Menu.RadioGroup>
											</Menu.Popup>
										</Menu.Positioner>
									</Menu.Portal>
								</Menu.Root>
							) : undefined
						}
						onNavigate={navigate}
					/>
				</div>

				<Menu.Root>
					<Menu.Trigger
						className="preview-device-menu icon-button data-popup-open:bg-surface-sunken data-popup-open:text-text-primary"
						title={`${activeViewport.label} preview`}
						aria-label={`Preview size: ${activeViewport.label}`}
					>
						<ViewportIcon size={17} />
					</Menu.Trigger>
					<Menu.Portal>
						<Menu.Positioner align="center" sideOffset={6} className="z-50">
							<Menu.Popup className={MENU_POPUP}>
								<Menu.RadioGroup
									value={viewport}
									onValueChange={(value) => setViewport(value as Viewport)}
								>
									{VIEWPORTS.map((option) => (
										<Menu.RadioItem key={option.id} value={option.id} className={MENU_ITEM}>
											<option.Icon size={16} className="shrink-0 text-text-secondary" />
											<span className="flex-1">{option.label}</span>
											<Menu.RadioItemIndicator className="flex">
												<Check size={14} weight="bold" />
											</Menu.RadioItemIndicator>
										</Menu.RadioItem>
									))}
								</Menu.RadioGroup>
							</Menu.Popup>
						</Menu.Positioner>
					</Menu.Portal>
				</Menu.Root>

				{picking ? (
					<button
						type="button"
						aria-pressed={picking.on}
						aria-label="Point and comment"
						title={picking.on ? "Stop commenting" : "Point at anything on the page to change it"}
						disabled={!picking.on && (!buildComplete || !reportCount || previewBlocked)}
						onClick={() => {
							if (picking.on) return picking.turnOff();
							picking.turnOn();
							iframeRef.current?.focus();
						}}
						className="icon-button point-toggle"
					>
						<Cursor size={17} weight={picking.on ? "fill" : "regular"} aria-hidden="true" />
					</button>
				) : null}

				<Menu.Root>
					<Menu.Trigger
						disabled={!hasActions}
						className="icon-button data-popup-open:bg-surface-sunken data-popup-open:text-text-primary disabled:pointer-events-none disabled:opacity-35"
						title="More actions"
						aria-label="More actions"
					>
						<DotsThree size={18} weight="bold" />
					</Menu.Trigger>
					<Menu.Portal>
						<Menu.Positioner align="end" sideOffset={6} className="z-50">
							<Menu.Popup className={`${MENU_POPUP} min-w-48`}>
								{showEdit ? (
									editDisabled ? (
										<Menu.Item disabled className={MENU_ITEM}>
											<PencilSimple size={16} className="shrink-0 text-text-secondary" />
											Edit this page
										</Menu.Item>
									) : (
										<Menu.LinkItem href={editHref} className={MENU_ITEM}>
											<PencilSimple size={16} className="shrink-0 text-text-secondary" />
											Edit this page
										</Menu.LinkItem>
									)
								) : null}
								{openHref ? (
									<Menu.LinkItem
										href={openHref}
										target="_blank"
										rel="noopener noreferrer"
										closeOnClick
										className={MENU_ITEM}
									>
										<ArrowSquareOut size={16} className="shrink-0 text-text-secondary" />
										Open in new tab
									</Menu.LinkItem>
								) : null}
							</Menu.Popup>
						</Menu.Positioner>
					</Menu.Portal>
				</Menu.Root>
			</div>

			<div
				className={`relative flex min-h-0 flex-1 justify-center ${frameBase && activeViewport.id !== "desktop" ? "bg-surface-sunken p-3" : ""}`}
			>
				{frameBase ? (
					<div
						className={`relative h-full overflow-hidden bg-surface-raised transition-[width,border-radius] duration-200 ${activeViewport.frame}`}
					>
						<div className="h-full bg-surface-raised" inert={Boolean(fallback || savedPageOnly)}>
							<iframe
								key={frameMount.key}
								ref={iframeRef}
								src={frameMount.src}
								title={kind === "site" ? "Site preview" : "Admin"}
								onLoad={onFrameLoad}
								className="h-full w-full border-0 bg-surface-raised"
							/>
						</div>
						{comment && picking ? (
							<CommentBox
								comment={comment}
								selection={picking}
								onCancel={() => iframeRef.current?.focus()}
							/>
						) : null}
						{fallback ? (
							<div
								role={
									fallback === "failed" || fallback === "error" || fallback === "signin"
										? "alert"
										: "status"
								}
								className="absolute inset-0 overflow-y-auto bg-surface-raised [container-type:size]"
							>
								<div className="flex min-h-full flex-col items-center justify-center px-5 py-5 text-center">
									<PreviewIllustration state={illustration} ahead={ahead} />
									<h2 className="mt-4 text-base font-semibold text-text-primary">
										{fallback === "needsChat"
											? "Continue in chat"
											: fallback === "paused"
												? "Preview paused"
												: fallback === "failed" && slotsBusy
													? "Every build slot is busy"
													: fallback === "failed"
														? "Couldn't restore this saved site"
														: fallback === "signin"
															? signInCopy.title
															: fallback === "error"
																? kind === "admin"
																	? "Admin couldn't load"
																	: "Preview couldn't load"
																: fallback === "unknown"
																	? "Still reconnecting"
																	: fallback === "waking" &&
																		  !queueText &&
																		  (kind === "admin" || reopenState !== "waking")
																		? "Waking the editor"
																		: queueText
																			? "Waiting for a free build slot"
																			: "Opening your site"}
									</h2>
									<p className="mt-1 max-w-xs text-sm text-text-secondary">
										{fallback === "needsChat"
											? "The site build isn't finished. Answer any questions or resume the build in chat."
											: fallback === "paused"
												? "The editor stopped after a while without activity. Your site is saved."
												: fallback === "failed" && slotsBusy
													? "Your site is safe. Try again in a few minutes."
													: fallback === "failed"
														? "The editor couldn't be restored. Try again or check Logs for details."
														: fallback === "signin"
															? signInCopy.text
															: fallback === "error"
																? kind === "admin"
																	? "Something stopped it from opening. Try again, or check Logs for details."
																	: "The site isn't responding yet. Try reloading this page."
																: fallback === "unknown"
																	? "The connection dropped while your site was waking. It may still be restoring."
																	: fallback === "waking" && !queueText && kind === "admin"
																		? "Admin opens as soon as the editor is ready."
																		: fallback === "waking" &&
																			  !queueText &&
																			  reopenState !== "waking"
																			? "Your site opens as soon as the editor is ready."
																			: queueText
																				? `${queueText} Your saved site opens as soon as a slot is free.`
																				: "Waking the editor and restoring your saved site. This can take a moment."}
									</p>
									{fallback === "needsChat" ? null : fallback === "failed" ||
									  fallback === "unknown" ||
									  fallback === "error" ||
									  fallback === "signin" ||
									  fallback === "paused" ? (
										<button
											type="button"
											onClick={
												fallback === "signin" && signInProblem === "not-owner"
													? () => window.location.reload()
													: fallback === "error" || fallback === "signin"
														? reloadFrame
														: onRetryRecovery
											}
											className="primary-button mt-5 min-h-9 px-4 text-sm"
										>
											{fallback === "signin"
												? signInProblem === "not-owner"
													? "Reload page"
													: "Try again"
												: fallback === "error"
													? kind === "admin"
														? "Try again"
														: "Reload preview"
													: fallback === "paused"
														? "Resume"
														: "Retry"}
										</button>
									) : null}
								</div>
							</div>
						) : null}
					</div>
				) : (
					<div className="min-h-0 flex-1 overflow-y-auto bg-surface-raised [container-type:size]">
						<div className="flex min-h-full flex-col items-center justify-center gap-4 px-5 py-5">
							<PreviewIllustration state={illustration} ahead={ahead} />
							<div className="text-center">
								<p className="text-sm font-medium text-text-secondary">
									{slotsBusy
										? "Every build slot is busy"
										: queueText
											? "Waiting for a free build slot"
											: "Preparing your site"}
								</p>
								<p className="mt-1 text-xs text-text-tertiary">
									{slotsBusy
										? "Send a message to try again in a few minutes."
										: `${queueText ? `${queueText} ` : ""}The preview will appear here automatically.`}
								</p>
							</div>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
