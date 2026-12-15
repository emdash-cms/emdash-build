import type { Icon } from "@phosphor-icons/react";
import { ArrowClockwise } from "@phosphor-icons/react/ArrowClockwise";
import { Camera } from "@phosphor-icons/react/Camera";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { Check } from "@phosphor-icons/react/Check";
import { FileText } from "@phosphor-icons/react/FileText";
import { ImageSquare } from "@phosphor-icons/react/ImageSquare";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { Terminal } from "@phosphor-icons/react/Terminal";
import { useEffect, useId, useState } from "react";
import {
	finalTextIndex,
	formatBuildDuration,
	isActivityTool,
	isToolDone,
	useElapsedTime,
	type ChatMessage,
} from "./BuildDetails.js";
import { ShimmerText } from "./ShimmerText.js";
import { toolStep, type StepKind } from "./ToolCard.js";

const STEP_ICONS: Record<StepKind, Icon> = {
	search: MagnifyingGlass,
	read: FileText,
	edit: PencilSimple,
	run: Terminal,
	check: Check,
	screenshot: Camera,
	media: ImageSquare,
	refresh: ArrowClockwise,
};

/** How long the old status line takes to leave: `--think-swap` plus `--think-gap`. */
const THINK_SWAP_MS = 200;
/** A pause shorter than this between steps is not called thinking, so the line does not flicker. */
const THINKING_AFTER_MS = 500;

const ROW_CLASS =
	"flex h-7 w-full min-w-0 items-center gap-2 rounded-md text-left text-sm text-text-tertiary";

export function TurnActivity({
	message,
	active,
	status,
	startedAt,
	onOpenDetails,
}: {
	message?: ChatMessage;
	active: boolean;
	status?: string;
	startedAt?: number;
	onOpenDetails?: () => void;
}) {
	// Undefined until the reader toggles: open while working, folded once done.
	const [toggled, setToggled] = useState<boolean>();
	const listId = useId();
	const elapsed = useElapsedTime(active, startedAt);
	const parts = message?.parts ?? [];
	const steps = parts.filter(isActivityTool);
	const quiet =
		active && !status && !steps.some((part) => !isToolDone(part)) && finalTextIndex(parts) < 0;
	const thinking = useSettled(quiet, THINKING_AFTER_MS);
	// A step can be waiting on the site's restore, so the agent's status stays beside the timer.
	const phase =
		active && status ? status.replace(/\.{3}$/, "…") : thinking ? "Thinking…" : undefined;
	const statusLines = useStatusLines(phase);
	const durationMs = (message?.metadata as { durationMs?: unknown } | undefined)?.durationMs;
	const worked =
		typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
			? `Worked for ${formatBuildDuration(durationMs)}`
			: "Worked";

	if (!active && steps.length === 0) return null;

	const toggleable = steps.length > 0;
	const open = toggleable ? (toggled ?? active) : true;
	const heading = active ? (
		<>
			{phase ? <span>Working for</span> : <ShimmerText>Working for</ShimmerText>}{" "}
			{elapsed ? <span className="tabular-nums">{elapsed}</span> : null}
			<ThinkingState {...statusLines} />
		</>
	) : (
		<span>{worked}</span>
	);

	return (
		<div className="mb-3">
			{toggleable ? (
				<button
					type="button"
					aria-expanded={open}
					aria-controls={listId}
					onClick={() => setToggled(!open)}
					className="inline-flex h-7 max-w-full items-center gap-1 rounded-md text-sm text-text-tertiary hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				>
					{heading}
					<CaretRight
						size={14}
						aria-hidden="true"
						className={`motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out ${open ? "rotate-90" : ""}`}
					/>
				</button>
			) : (
				<div className="inline-flex h-7 max-w-full items-center gap-1 text-sm text-text-tertiary">
					{heading}
				</div>
			)}
			<div
				className={`grid motion-safe:transition-[grid-template-rows] motion-safe:duration-200 motion-safe:ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
			>
				<div className="min-h-0 overflow-hidden" inert={!open}>
					<ol id={listId} aria-label="Steps">
						{steps.map((part, index) => {
							const { kind, label } = toolStep(part);
							const StepIcon = STEP_ICONS[kind];
							const key = (part as { toolCallId?: unknown }).toolCallId;
							return (
								<li key={typeof key === "string" ? key : index}>
									<button
										type="button"
										onClick={onOpenDetails}
										className={`${ROW_CLASS} hover:text-text-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent`}
									>
										<StepIcon
											size={16}
											className={`shrink-0 ${active ? "step-reveal" : ""}`}
											aria-hidden="true"
										/>
										<span
											className={`flex min-w-0 ${active ? "step-reveal step-reveal-delayed" : ""}`}
										>
											{active && !isToolDone(part) ? (
												<ShimmerText className="min-w-0 truncate">{label}</ShimmerText>
											) : (
												<span className="min-w-0 truncate">{label}</span>
											)}
										</span>
									</button>
								</li>
							);
						})}
					</ol>
				</div>
			</div>
			<p role="status" className="sr-only">
				{active ? (status ?? "") : ""}
			</p>
		</div>
	);
}

/** True once `value` has held for `delayMs`; true at once if it already held when mounted. */
function useSettled(value: boolean, delayMs: number) {
	const [settled, setSettled] = useState(value);
	useEffect(() => {
		if (!value) {
			setSettled(false);
			return;
		}
		const timer = window.setTimeout(() => setSettled(true), delayMs);
		return () => window.clearTimeout(timer);
	}, [value, delayMs]);
	return value && settled;
}

type StatusLine = { text: string; key: number };

/**
 * The status line to draw and any still leaving. It lives with the turn, not the header,
 * so a swap survives the header becoming a button when the first step arrives.
 */
function useStatusLines(text?: string) {
	const [shown, setShown] = useState({ text, key: 0, entering: false });
	const [leaving, setLeaving] = useState<StatusLine[]>([]);
	if (text !== shown.text) {
		if (shown.text) setLeaving([...leaving, { text: shown.text, key: shown.key }]);
		setShown({ text, key: shown.key + 1, entering: Boolean(text) });
	}
	useEffect(() => {
		if (!leaving.length && !shown.entering) return;
		const timer = window.setTimeout(() => {
			setLeaving([]);
			setShown((line) => ({ ...line, entering: false }));
		}, THINK_SWAP_MS);
		return () => window.clearTimeout(timer);
	}, [leaving, shown.entering]);
	return { shown, leaving };
}

/** The status line: it shimmers while it holds, and a new line swaps in as the old one leaves. */
function ThinkingState({ shown, leaving }: ReturnType<typeof useStatusLines>) {
	if (!shown.text && !leaving.length) return null;
	return (
		<span className="thinking-state">
			{leaving.map((line) => (
				<span key={line.key} aria-hidden="true" className="thinking-line thinking-line-exit">
					<ShimmerText className="truncate">{`· ${line.text}`}</ShimmerText>
				</span>
			))}
			{shown.text ? (
				<span
					key={shown.key}
					className={`thinking-line ${shown.entering ? "thinking-line-enter" : ""}`}
				>
					<ShimmerText className="truncate">{`· ${shown.text}`}</ShimmerText>
				</span>
			) : null}
		</span>
	);
}
