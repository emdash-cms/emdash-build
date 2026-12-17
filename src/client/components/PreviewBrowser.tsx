import { ArrowClockwise } from "@phosphor-icons/react/ArrowClockwise";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretLeft } from "@phosphor-icons/react/CaretLeft";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { Check } from "@phosphor-icons/react/Check";
import { Desktop } from "@phosphor-icons/react/Desktop";
import { DeviceMobile } from "@phosphor-icons/react/DeviceMobile";
import { DeviceTablet } from "@phosphor-icons/react/DeviceTablet";
import { DotsThree } from "@phosphor-icons/react/DotsThree";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { Menu } from "@base-ui/react/menu";
import type { UIMessage } from "ai";
import {
	useState,
	useRef,
	useCallback,
	useEffect,
	useMemo,
	useSyncExternalStore,
	type CSSProperties,
} from "react";
import type { InitialGenerationStatus } from "../../shared/initial-generation.js";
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
import { deriveBuildProgress, isScaffoldPage } from "../build-progress.js";
import { LiveBuild, type FrameBox } from "./LiveBuild.js";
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

/** The live frame's corner radius in the build view, matched by `.live-build-frame`. */
const LIVE_FRAME_RADIUS = 14;
/** The reveal's longest transition (`.live-frame-holder[data-revealing]`), plus a margin. */
const REVEAL_MS = 900;

/** The first build, for the live build view that stands in for the site while it is made. */
export interface PreviewBuild {
	status: InitialGenerationStatus;
	/** The first build's chat parts, interview and build turns together. */
	parts: readonly UIMessage["parts"][number][];
	statusLine?: string;
	startedAt?: number;
	brief?: string;
}

const NO_BUILD_STATUSES: ReadonlySet<InitialGenerationStatus> = new Set(["ready"]);
const WORKING_STATUSES: ReadonlySet<InitialGenerationStatus> = new Set([
	"preparing",
	"building",
	"checking",
	"stopping",
]);

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(onChange: () => void) {
	const media = window.matchMedia?.(reducedMotionQuery);
	media?.addEventListener("change", onChange);
	return () => media?.removeEventListener("change", onChange);
}
function prefersReducedMotion() {
	return window.matchMedia?.(reducedMotionQuery).matches ?? false;
}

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

/** Same document, new fragment: the browser scrolls without a load event. */
function isFragmentChange(from: string | undefined, to: string): boolean {
	if (!from || from === to) return false;
	const before = new URL(from);
	const after = new URL(to);
	if (!after.hash) return false;
	before.hash = "";
	after.hash = "";
	return before.href === after.href;
}

/** Signs the frame in to the editor, then lands on `path`. */
export function adminLoginHref(url: string, path: string): string {
	return `${url}_emdash/api/auth/dev-bypass?redirect=${encodeURIComponent(path).replaceAll("%2F", "/")}`;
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
	build,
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
	/** While the first build runs, the Site view shows it being made. */
	build?: PreviewBuild;
}) {
	const [target, setTarget] = useState<"draft" | "live">("draft");
	const [viewport, setViewport] = useState<Viewport>("desktop");
	const [history, setHistoryState] = useState(() => createPreviewHistory(initialPath(kind, url)));
	const historyRef = useRef(history);
	const [pageTitle, setPageTitle] = useState("");
	const [snapshot, setSnapshot] = useState<PreviewSnapshot>("live");
	/** Bumped on every bridge report so a repeated STALE schedules another retry. */
	const [reportCount, setReportCount] = useState(0);
	const staleRetries = useRef({ path: "", count: 0 });
	const [routes, setRoutes] = useState<Map<string, PreviewLink>>(() => new Map());
	const [loading, setLoading] = useState(false);
	const [frameStatus, setFrameStatus] = useState<"loading" | "ready" | "error">("loading");
	const bridgeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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
	const livePathHidden = kind === "site" && target === "live" && livePathUnknown;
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
		const login = new URL("/_emdash/api/auth/dev-bypass", url);
		login.searchParams.set(PREVIEW_EDITOR_RETURN_PARAM, builderReturn);
		login.searchParams.set("redirect", `${redirect.pathname}${redirect.search}${redirect.hash}`);
		return login.href;
	}, [kind, path, url]);

	const loadFrame = useCallback((href: string) => {
		const iframe = iframeRef.current;
		if (!iframe) return;
		if (isFragmentChange(knownHrefRef.current, href)) {
			iframe.src = href;
			return;
		}
		bridgeReady.current = false;
		clearTimeout(bridgeTimer.current);
		setFrameStatus("loading");
		expectingLoad.current = true;
		setLivePathUnknown(false);
		setLoading(true);
		leavingDoc.current = lastDoc.current;
		iframe.src = href;
	}, []);

	const reloadFrame = useCallback(() => {
		const iframe = iframeRef.current;
		const origin = frameOriginRef.current;
		if (!iframe || !origin) return;
		if (bridgeReady.current && iframe.contentWindow) {
			bridgeReady.current = false;
			clearTimeout(bridgeTimer.current);
			setFrameStatus("loading");
			setLoading(true);
			iframe.contentWindow.postMessage(previewCommand("reload"), origin);
		} else if (currentHrefRef.current) {
			loadFrame(currentHrefRef.current);
		}
	}, [loadFrame]);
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
		const entry = currentPreviewEntry(historyRef.current);
		const firstLoad =
			kind === "site" ? new URL(entry, frameBase).href : adminLoginHref(frameBase, entry);
		if (pausedFrameRef.current) {
			unloadedForPause.current = true;
			pendingFirstLoad.current = firstLoad;
			return;
		}
		pendingFirstLoad.current = undefined;
		loadFrame(firstLoad);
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
		const href = pendingFirstLoad.current ?? currentHrefRef.current;
		pendingFirstLoad.current = undefined;
		if (href) loadFrame(href);
	}, [pausedFrame, loadFrame]);

	// Agent mutations broadcast a reload; coalesce bursts from consecutive
	// tools. They change the draft only, so Admin and live-site views are left alone.
	useEffect(() => {
		if (!reloadKey || kind !== "site") return;
		const timer = setTimeout(() => {
			if (targetRef.current !== "draft") return;
			reloadFrameRef.current();
		}, 250);
		return () => clearTimeout(timer);
	}, [reloadKey, kind]);

	useEffect(() => {
		if (!loading) return;
		const timer = setTimeout(() => {
			setLoading(false);
			if (
				!bridgeReady.current &&
				kind === "site" &&
				targetRef.current === "draft" &&
				(buildComplete || reopenState)
			) {
				setFrameStatus("error");
			}
		}, LOADING_TIMEOUT_MS);
		return () => clearTimeout(timer);
	}, [loading, kind, buildComplete, reopenState]);
	useEffect(() => () => clearTimeout(bridgeTimer.current), []);

	useEffect(() => {
		const retries = staleRetries.current;
		if (snapshot !== "stale") {
			retries.count = 0;
			return;
		}
		if (kind !== "site" || target !== "draft") return;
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
	}, [snapshot, path, kind, target, reportCount, onCheckRouteSnapshot]);

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const iframe = iframeRef.current;
			if (!iframe || event.source !== iframe.contentWindow) return;
			if (event.origin !== frameOriginRef.current) return;
			const message = parsePreviewBridgeMessage(event.data);
			if (!message) return;
			if (message.type === "navigating") {
				bridgeReady.current = false;
				clearTimeout(bridgeTimer.current);
				setFrameStatus("loading");
				setLoading(true);
				return;
			}
			if (message.path.startsWith("/_emdash/api/auth/dev-bypass")) return;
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
			bridgeReady.current = true;
			clearTimeout(bridgeTimer.current);
			setFrameStatus("ready");
			setLoading(false);
			setHistory((current) => recordPreviewReport(current, message.path, message.replace));
			if (kind === "admin") return;
			setPageTitle(message.title);
			setSnapshot(message.snapshot);
			setReportCount((count) => count + 1);
			setRoutes((known) => mergePreviewRoutes(known, message, message.links));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [kind, setHistory]);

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
			loadFrame(new URL(next, frameBase).href);
		},
		[frameBase, setHistory, loadFrame],
	);

	const step = useCallback(
		(delta: -1 | 1) => {
			const next = stepPreviewHistory(historyRef.current, delta);
			if (next === historyRef.current || !frameBase) return;
			setHistory(next);
			loadFrame(new URL(currentPreviewEntry(next), frameBase).href);
		},
		[frameBase, setHistory, loadFrame],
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
		setLoading(false);
		if (kind === "site" && targetRef.current === "draft" && !bridgeReady.current) {
			clearTimeout(bridgeTimer.current);
			bridgeTimer.current = setTimeout(() => {
				if (!bridgeReady.current && targetRef.current === "draft") {
					setFrameStatus("error");
				}
			}, BRIDGE_GRACE_MS);
		}
		if (!expectingLoad.current && kind === "site" && targetRef.current === "live") {
			setLivePathUnknown(true);
		}
		expectingLoad.current = false;
	}, [kind]);

	const routeList = useMemo(() => {
		const all = new Map(routes);
		if (!all.has("/")) all.set("/", { path: "/" });
		const current = previewDocumentPath(path);
		if (!isAdminPreviewPath(current) && !all.has(current)) {
			all.set(current, { path: current, label: pageTitle || undefined });
		}
		return sortPreviewRoutes(all.values());
	}, [routes, path, pageTitle]);

	// The first build stands in for the Site view until its site is ready, then
	// the frame it shows the site in grows to fill the panel.
	const reducedMotion = useSyncExternalStore(
		subscribeReducedMotion,
		prefersReducedMotion,
		() => false,
	);
	const siteBuild = kind === "site" ? build : undefined;
	const buildStatus = siteBuild?.status;
	const buildWorking = buildStatus !== undefined && WORKING_STATUSES.has(buildStatus);
	const [showSiteAnyway, setShowSiteAnyway] = useState(false);
	useEffect(() => {
		if (buildWorking) setShowSiteAnyway(false);
	}, [buildWorking]);
	const buildWanted =
		siteBuild !== undefined &&
		!NO_BUILD_STATUSES.has(siteBuild.status) &&
		target === "draft" &&
		!slotWait &&
		!showSiteAnyway;
	// Only a build the panel was showing, and that finished, is revealed. The
	// reveal starts in the render where the build ends, so the build view and
	// the frame's transform never drop out for a commit in between.
	const [revealing, setRevealing] = useState(false);
	const [buildShown, setBuildShown] = useState(buildWanted);
	if (buildWanted !== buildShown) {
		setBuildShown(buildWanted);
		setRevealing(!buildWanted && buildStatus === "ready" && !reducedMotion);
	}
	useEffect(() => {
		if (!revealing) return;
		const timer = setTimeout(() => setRevealing(false), REVEAL_MS);
		return () => clearTimeout(timer);
	}, [revealing]);
	const buildMode = buildWanted || revealing;
	const buildParts = siteBuild?.parts;
	const buildProgress = useMemo(
		() =>
			buildMode && buildParts
				? deriveBuildProgress(buildParts, {
						building: buildStatus !== "preparing" && buildStatus !== "awaiting_answers",
					})
				: undefined,
		[buildMode, buildParts, buildStatus],
	);
	const [frameBox, setFrameBox] = useState<FrameBox>();
	// The scaffold's placeholder homepage never shows: the frame waits for the real one.
	const [realPageSeen, setRealPageSeen] = useState(false);
	useEffect(() => setRealPageSeen(false), [url]);
	useEffect(() => {
		if (kind === "site" && frameStatus === "ready" && !isScaffoldPage(pageTitle)) {
			setRealPageSeen(true);
		}
	}, [kind, frameStatus, pageTitle]);
	const siteVisible = realPageSeen && Boolean(frameBase);
	const holderStyle: CSSProperties | undefined = !buildMode
		? undefined
		: revealing
			? {
					transform: "translate(0px, 0px) scale(1)",
					clipPath: "inset(0px 0px 0px 0px round 0px)",
					opacity: 1,
				}
			: frameBox
				? {
						transform: `translate(${frameBox.x}px, ${frameBox.y}px) scale(${frameBox.scale})`,
						// Corners and the cut-off are in the site's own pixels, before scaling.
						clipPath: `inset(0px 0px ${frameBox.crop}px 0px round ${LIVE_FRAME_RADIUS / frameBox.scale}px)`,
						opacity: siteVisible ? 1 : 0,
					}
				: { opacity: 0 };

	const activeViewport = VIEWPORTS.find((option) => option.id === viewport) ?? VIEWPORTS[0];
	const ViewportIcon = activeViewport.Icon;
	const needsEditor = kind === "admin" || target === "draft";
	const draftFallback =
		kind === "site" &&
		target === "draft" &&
		Boolean(frameBase) &&
		(buildComplete || reopenState !== undefined);
	const fallback =
		pausedFrame && frameBase
			? "paused"
			: !draftFallback
				? undefined
				: reopenState === "failed" || reopenState === "unknown" || reopenState === "needsChat"
					? reopenState
					: frameStatus === "ready"
						? undefined
						: reopenState === "waking"
							? "waking"
							: frameStatus === "error"
								? "error"
								: "loading";
	const savedPreview = draftFallback && reopenState === "waking" && frameStatus === "ready";
	const editorWaking =
		(previewRestarting || reopenState === "waking" || reopenState === "unknown") &&
		needsEditor &&
		Boolean(url);
	const previewBlocked =
		editorWaking ||
		fallback === "failed" ||
		fallback === "error" ||
		fallback === "needsChat" ||
		fallback === "paused";
	const addressLabel =
		reopenState === "unknown" && needsEditor
			? "Reconnecting…"
			: editorWaking
				? "Waking editor…"
				: fallback === "needsChat"
					? "Site not ready"
					: fallback === "paused"
						? "Preview paused"
						: fallback === "failed" || fallback === "error"
							? "Preview unavailable"
							: !frameBase
								? "Preparing preview…"
								: livePathHidden
									? "Live site"
									: displayPreviewPath(path);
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
				className={`relative flex min-h-0 flex-1 justify-center ${frameBase && !buildMode && activeViewport.id !== "desktop" ? "bg-surface-sunken p-3" : ""}`}
			>
				{buildMode && siteBuild && buildProgress ? (
					<LiveBuild
						status={siteBuild.status}
						progress={buildProgress}
						statusLine={siteBuild.statusLine}
						startedAt={siteBuild.startedAt}
						brief={siteBuild.brief}
						siteVisible={siteVisible}
						revealing={revealing}
						onFrameBox={setFrameBox}
						onShowSite={frameBase ? () => setShowSiteAnyway(true) : undefined}
					/>
				) : null}
				{frameBase ? (
					<div
						className={
							buildMode
								? "live-frame-layer"
								: `relative h-full overflow-hidden bg-surface-raised transition-[width,border-radius] duration-200 ${activeViewport.frame}`
						}
					>
						<div
							className={buildMode ? "live-frame-holder" : "h-full bg-surface-raised"}
							data-revealing={revealing || undefined}
							data-site={buildMode && siteVisible ? "" : undefined}
							style={holderStyle}
							inert={buildMode || Boolean(fallback || savedPreview)}
						>
							<iframe
								ref={iframeRef}
								title={kind === "site" ? "Site preview" : "Admin"}
								onLoad={onFrameLoad}
								className="h-full w-full border-0 bg-surface-raised"
							/>
						</div>
						{savedPreview && !buildMode ? (
							<span className="pointer-events-none absolute top-5 left-5 rounded-full border border-border bg-surface-raised px-2.5 py-1 text-xs font-medium text-text-secondary shadow-sm">
								Saved preview
							</span>
						) : null}
						{fallback ? (
							<div
								role={fallback === "failed" || fallback === "error" ? "alert" : "status"}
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
														: fallback === "error"
															? "Preview couldn't load"
															: fallback === "unknown"
																? "Still reconnecting"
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
														: fallback === "error"
															? "The site isn't responding yet. Try reloading this page."
															: fallback === "unknown"
																? "The connection dropped while your site was waking. It may still be restoring."
																: queueText
																	? `${queueText} Your saved site opens as soon as a slot is free.`
																	: "Waking the editor and restoring your saved site. This can take a moment."}
									</p>
									{fallback === "needsChat" ? null : fallback === "failed" ||
									  fallback === "unknown" ||
									  fallback === "error" ||
									  fallback === "paused" ? (
										<button
											type="button"
											onClick={fallback === "error" ? reloadFrame : onRetryRecovery}
											className="primary-button mt-5 min-h-9 px-4 text-sm"
										>
											{fallback === "error"
												? "Reload preview"
												: fallback === "paused"
													? "Resume"
													: "Retry"}
										</button>
									) : null}
								</div>
							</div>
						) : null}
					</div>
				) : buildMode ? null : (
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
