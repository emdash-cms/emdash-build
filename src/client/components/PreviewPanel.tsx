import { ArrowsIn } from "@phosphor-icons/react/ArrowsIn";
import { ArrowsOut } from "@phosphor-icons/react/ArrowsOut";
import { Check } from "@phosphor-icons/react/Check";
import { Globe } from "@phosphor-icons/react/Globe";
import { Plus } from "@phosphor-icons/react/Plus";
import { Sparkle } from "@phosphor-icons/react/Sparkle";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { TerminalWindow } from "@phosphor-icons/react/TerminalWindow";
import { X } from "@phosphor-icons/react/X";
import { Menu } from "@base-ui/react/menu";
import {
	useCallback,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
	type ReactNode,
} from "react";
import type { PageSelection } from "../page-picks/use-page-picks.js";
import { ConsolePanel, isProblemLine } from "./ConsolePanel.js";
import {
	ADMIN_HOME_PATH,
	adminLoginHref,
	isQuickTunnel,
	PreviewBrowser,
} from "./PreviewBrowser.js";

export type PreviewTabId = "site" | "admin" | "logs" | "build";

export function usePreviewTabs(): {
	active: PreviewTabId;
	logsOpen: boolean;
	select(tab: PreviewTabId): void;
	close(tab: "logs" | "build"): void;
} {
	const [state, setState] = useState<{
		active: PreviewTabId;
		logsOpen: boolean;
		lastBrowser: "site" | "admin";
	}>({ active: "site", logsOpen: true, lastBrowser: "site" });
	const select = useCallback((tab: PreviewTabId) => {
		setState((current) => ({
			active: tab,
			logsOpen: tab === "logs" || current.logsOpen,
			lastBrowser: tab === "site" || tab === "admin" ? tab : current.lastBrowser,
		}));
	}, []);
	const close = useCallback((tab: "logs" | "build") => {
		setState((current) => ({
			active: current.active === tab ? current.lastBrowser : current.active,
			logsOpen: tab === "logs" ? false : current.logsOpen,
			lastBrowser: current.lastBrowser,
		}));
	}, []);
	return useMemo(
		() => ({ active: state.active, logsOpen: state.logsOpen, select, close }),
		[state.active, state.logsOpen, select, close],
	);
}

const NO_LINES: string[] = [];
const MENU_ITEM =
	"flex h-9 cursor-default items-center gap-2 rounded-xl pr-3 pl-2 text-sm outline-none select-none data-highlighted:bg-surface-sunken data-disabled:opacity-50";

export function PreviewPanel({
	tabs,
	logLines,
	details,
	onOpenActivity,
	url,
	liveUrl,
	reloadKey,
	cmsReady = false,
	buildComplete = false,
	previewRestarting = false,
	reopenState,
	onRetryRecovery,
	expanded = false,
	compact = false,
	onToggleExpanded,
	onCollapse,
	onPreviewPathChange,
	onRefreshRoute,
	onCheckRouteSnapshot,
	slotWait,
	paused = false,
	selection,
}: {
	tabs: ReturnType<typeof usePreviewTabs>;
	logLines?: string[];
	/** The Activity tab exists while details are open; `onClose` closes them. */
	details?: { content: ReactNode; onClose: () => void };
	/** Opens Activity for the latest response when no details are open. */
	onOpenActivity?: () => void;
	url?: string;
	liveUrl?: string;
	reloadKey?: number;
	cmsReady?: boolean;
	buildComplete?: boolean;
	previewRestarting?: boolean;
	reopenState?: "waking" | "ready" | "failed" | "unknown" | "needsChat";
	onRetryRecovery?: () => void;
	expanded?: boolean;
	compact?: boolean;
	onToggleExpanded?: () => void;
	onCollapse?: () => void;
	/** The draft route shown in the frame changed (path + query, no fragment). */
	onPreviewPathChange?: (path: string) => void;
	/** Re-render a draft route on the server before a manual reload. */
	onRefreshRoute?: (path: string) => Promise<{ refreshed: boolean }>;
	/** Whether a draft route's server snapshot is current, stale, or absent. */
	onCheckRouteSnapshot?: (path: string) => Promise<"current" | "stale" | "missing">;
	/** Set while every build slot is taken: the sites ahead of this one, or that it gave up waiting. */
	slotWait?: { ahead?: number; gaveUp?: boolean };
	/** The idle editor was stopped; `onRetryRecovery` resumes it. */
	paused?: boolean;
	/** Picking things on the page for the next message. */
	selection?: PageSelection;
}) {
	const id = useId();
	const lines = logLines ?? NO_LINES;
	const adminAvailable =
		cmsReady &&
		!previewRestarting &&
		reopenState !== "waking" &&
		reopenState !== "unknown" &&
		reopenState !== "failed" &&
		reopenState !== "needsChat";
	const shown: PreviewTabId =
		(tabs.active === "build" && !details) ||
		(tabs.active === "logs" && !tabs.logsOpen) ||
		(tabs.active === "admin" && !cmsReady)
			? "site"
			: tabs.active;
	const [adminMounted, setAdminMounted] = useState(false);
	if (shown === "admin" && !adminMounted) setAdminMounted(true);
	const [adminRequest, setAdminRequest] = useState<{ path: string }>();
	const openAdmin = (path: string) => {
		if (!adminAvailable || shown !== "site") return;
		setAdminRequest({ path });
		tabs.select("admin");
		// The site's frame is about to be hidden and would keep the keyboard.
		document.getElementById(tabId("admin"))?.focus();
	};

	// A running count of problem lines since Logs was last shown; each new line is parsed once.
	const [unseen, setUnseen] = useState({ upTo: lines.length, problems: 0 });
	if (unseen.upTo !== lines.length) {
		// Live output arrives a line at a time; many lines at once is the saved backlog.
		const restart =
			shown === "logs" || lines.length < unseen.upTo || (unseen.upTo === 0 && lines.length > 1);
		setUnseen({
			upTo: lines.length,
			problems: restart
				? 0
				: unseen.problems + lines.slice(unseen.upTo).filter(isProblemLine).length,
		});
	} else if (shown === "logs" && unseen.problems > 0) {
		setUnseen({ upTo: lines.length, problems: 0 });
	}
	const logsBadge = shown !== "logs" ? unseen.problems : 0;

	const externalAdminHref =
		url && isQuickTunnel(url) ? adminLoginHref(url, ADMIN_HOME_PATH) : undefined;

	const selectTab = (tab: PreviewTabId) => {
		if (tab === "admin") {
			if (!adminAvailable) return;
			if (externalAdminHref) {
				window.open(externalAdminHref, "_blank", "noopener,noreferrer");
				return;
			}
		}
		tabs.select(tab);
	};

	// Closing the focused Logs tab unmounts it; keep focus on the tab row.
	const tablistRef = useRef<HTMLDivElement>(null);
	const refocusTab = useRef(false);
	const closeLogs = () => {
		refocusTab.current = true;
		tabs.close("logs");
	};
	useLayoutEffect(() => {
		if (!refocusTab.current) return;
		refocusTab.current = false;
		const active = document.activeElement;
		if (active && active !== document.body && !tablistRef.current?.contains(active)) return;
		tablistRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
	});

	const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, close?: () => void) => {
		if (close && (event.key === "Delete" || event.key === "Backspace")) {
			event.preventDefault();
			close();
			return;
		}
		const list = event.currentTarget.closest('[role="tablist"]');
		const all = Array.from(list?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
		const index = all.indexOf(event.currentTarget);
		const next =
			event.key === "ArrowRight"
				? all[(index + 1) % all.length]
				: event.key === "ArrowLeft"
					? all[(index - 1 + all.length) % all.length]
					: event.key === "Home"
						? all[0]
						: event.key === "End"
							? all.at(-1)
							: undefined;
		if (!next) return;
		event.preventDefault();
		next.focus();
	};

	const tabId = (tab: PreviewTabId) => `${id}-tab-${tab}`;
	const panelId = (tab: PreviewTabId) => `${id}-panel-${tab}`;
	const tabButton = (
		tab: PreviewTabId,
		label: string,
		icon: ReactNode,
		extra?: {
			close?: () => void;
			badge?: number;
			disabled?: boolean;
			title?: string;
			controls?: boolean;
		},
	) => (
		<div key={tab} className="preview-tab" data-selected={shown === tab || undefined}>
			<button
				type="button"
				role="tab"
				id={tabId(tab)}
				aria-selected={shown === tab}
				aria-controls={extra?.controls === false ? undefined : panelId(tab)}
				aria-disabled={extra?.disabled || undefined}
				tabIndex={shown === tab ? 0 : -1}
				aria-keyshortcuts={extra?.close ? "Delete" : undefined}
				title={extra?.title ?? label}
				onClick={() => selectTab(tab)}
				onKeyDown={(event) => onTabKeyDown(event, extra?.close)}
				className="preview-tab-button"
			>
				{icon}
				<span className="preview-tab-label min-w-0 truncate">{label}</span>
				{extra?.badge ? (
					<>
						{" "}
						<span className="preview-tab-badge">
							<span aria-hidden="true">{extra.badge > 9 ? "9+" : extra.badge}</span>
							<span className="sr-only">
								{extra.badge} new {extra.badge === 1 ? "problem" : "problems"}
							</span>
						</span>
					</>
				) : null}
			</button>
			{extra?.close ? (
				// Keyboard and screen reader users close the tab with Delete; a tablist owns only tabs.
				<button
					type="button"
					tabIndex={-1}
					aria-hidden="true"
					onClick={extra.close}
					className="preview-tab-close"
					title={`Close ${label}`}
				>
					<X size={11} weight="bold" aria-hidden="true" />
				</button>
			) : null}
		</div>
	);

	const toggleView = compact ? onCollapse : onToggleExpanded;
	const toggleViewLabel = compact ? "Close preview" : expanded ? "Restore chat" : "Expand preview";
	const browserProps = {
		url,
		cmsReady,
		buildComplete,
		previewRestarting,
		reopenState,
		onRetryRecovery,
		slotWait,
		paused,
	};

	return (
		<div className="preview-reveal flex min-h-0 flex-1 flex-col">
			<div className="preview-tab-row flex min-h-11 shrink-0 items-center gap-1 border-b border-border px-2">
				<div
					ref={tablistRef}
					role="tablist"
					aria-label="Preview views"
					className="preview-tablist -mx-0.5 -my-1 flex min-w-0 items-center gap-1 overflow-hidden px-0.5 py-1"
				>
					{tabButton("site", "Site", <Globe size={15} aria-hidden="true" />)}
					{tabButton("admin", "Admin", <SquaresFour size={15} aria-hidden="true" />, {
						disabled: !adminAvailable,
						controls: adminMounted,
						title: adminAvailable
							? externalAdminHref
								? "Open the EmDash admin in a new tab"
								: "Open the EmDash admin"
							: previewRestarting
								? "Admin is available when the editor is ready"
								: "Admin is available when CMS setup finishes",
					})}
					{tabs.logsOpen
						? tabButton("logs", "Logs", <TerminalWindow size={15} aria-hidden="true" />, {
								close: closeLogs,
								badge: logsBadge,
								controls: shown === "logs",
							})
						: null}
					{details
						? tabButton("build", "Activity", <Sparkle size={15} aria-hidden="true" />, {
								close: details.onClose,
							})
						: null}
				</div>
				<Menu.Root>
					<Menu.Trigger className="preview-tab-add" title="Open a tab" aria-label="Open a tab">
						<Plus size={15} />
					</Menu.Trigger>
					<Menu.Portal>
						<Menu.Positioner align="start" sideOffset={6} className="z-50">
							<Menu.Popup className="preview-popover min-w-44 rounded-2xl border border-border bg-surface-raised p-1 text-text-primary shadow-lg outline-none">
								<Menu.Item className={MENU_ITEM} onClick={() => tabs.select("logs")}>
									<TerminalWindow size={16} className="shrink-0 text-text-secondary" />
									<span className="flex-1">
										Logs{tabs.logsOpen ? <span className="sr-only">, open</span> : null}
									</span>
									{tabs.logsOpen ? <Check size={14} weight="bold" aria-hidden="true" /> : null}
								</Menu.Item>
								<Menu.Item
									className={MENU_ITEM}
									disabled={!details && !onOpenActivity}
									onClick={() => (details ? tabs.select("build") : onOpenActivity?.())}
								>
									<Sparkle size={16} className="shrink-0 text-text-secondary" />
									<span className="flex-1">
										Activity{details ? <span className="sr-only">, open</span> : null}
									</span>
									{details ? <Check size={14} weight="bold" aria-hidden="true" /> : null}
								</Menu.Item>
							</Menu.Popup>
						</Menu.Positioner>
					</Menu.Portal>
				</Menu.Root>
				<div className="flex-1" />
				{toggleView ? (
					<button
						type="button"
						onClick={toggleView}
						className="icon-button"
						title={toggleViewLabel}
						aria-label={toggleViewLabel}
						aria-pressed={compact ? undefined : expanded}
					>
						{compact ? (
							<X size={17} />
						) : expanded ? (
							<ArrowsIn size={16} />
						) : (
							<ArrowsOut size={16} />
						)}
					</button>
				) : null}
			</div>

			<div
				role="tabpanel"
				id={panelId("site")}
				aria-labelledby={tabId("site")}
				hidden={shown !== "site"}
				className="flex min-h-0 flex-1 flex-col"
			>
				<PreviewBrowser
					kind="site"
					{...browserProps}
					liveUrl={liveUrl}
					reloadKey={reloadKey}
					onPreviewPathChange={onPreviewPathChange}
					onRefreshRoute={onRefreshRoute}
					onCheckRouteSnapshot={onCheckRouteSnapshot}
					onOpenAdmin={openAdmin}
					// Without the chat beside it there is no message box to pick for.
					selection={compact || expanded || shown !== "site" ? undefined : selection}
				/>
			</div>
			{adminMounted ? (
				<div
					role="tabpanel"
					id={panelId("admin")}
					aria-labelledby={tabId("admin")}
					hidden={shown !== "admin"}
					className="flex min-h-0 flex-1 flex-col"
				>
					<PreviewBrowser kind="admin" {...browserProps} adminRequest={adminRequest} />
				</div>
			) : null}
			{shown === "logs" ? (
				<div
					role="tabpanel"
					id={panelId("logs")}
					aria-labelledby={tabId("logs")}
					className="flex min-h-0 flex-1 flex-col"
				>
					<ConsolePanel lines={lines} />
				</div>
			) : null}
			{details ? (
				<div
					role="tabpanel"
					id={panelId("build")}
					aria-labelledby={tabId("build")}
					hidden={shown !== "build"}
					className="flex min-h-0 flex-1 flex-col"
				>
					{details.content}
				</div>
			) : null}
		</div>
	);
}
