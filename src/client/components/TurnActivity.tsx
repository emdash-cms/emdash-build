import type { Icon } from "@phosphor-icons/react";
import { ArrowClockwise } from "@phosphor-icons/react/ArrowClockwise";
import { Camera } from "@phosphor-icons/react/Camera";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { Check } from "@phosphor-icons/react/Check";
import { CircleDashed } from "@phosphor-icons/react/CircleDashed";
import { FileText } from "@phosphor-icons/react/FileText";
import { ImageSquare } from "@phosphor-icons/react/ImageSquare";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { Terminal } from "@phosphor-icons/react/Terminal";
import { useId, useState } from "react";
import {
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
	const steps = (message?.parts ?? []).filter(isActivityTool);
	const running = active && steps.some((part) => !isToolDone(part));
	const statusRow = active && status && !running ? status : undefined;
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
			<ShimmerText>Working for</ShimmerText>{" "}
			{elapsed ? <span className="tabular-nums">{elapsed}</span> : null}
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
					className="inline-flex h-7 items-center gap-1 rounded-md text-sm text-text-tertiary hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				>
					{heading}
					<CaretRight
						size={14}
						aria-hidden="true"
						className={`motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out ${open ? "rotate-90" : ""}`}
					/>
				</button>
			) : (
				<div className="inline-flex h-7 items-center gap-1 text-sm text-text-tertiary">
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
										<StepIcon size={16} className="shrink-0" aria-hidden="true" />
										{active && !isToolDone(part) ? (
											<ShimmerText className="min-w-0 truncate">{label}</ShimmerText>
										) : (
											<span className="min-w-0 truncate">{label}</span>
										)}
									</button>
								</li>
							);
						})}
						{statusRow ? (
							<li className={ROW_CLASS}>
								<CircleDashed size={16} className="shrink-0" aria-hidden="true" />
								<ShimmerText className="min-w-0 truncate">{statusRow}</ShimmerText>
							</li>
						) : null}
					</ol>
				</div>
			</div>
			<p role="status" className="sr-only">
				{active ? (status ?? "") : ""}
			</p>
		</div>
	);
}
