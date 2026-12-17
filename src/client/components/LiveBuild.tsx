import {
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	type ReactNode,
	type RefObject,
} from "react";
import type { InitialGenerationStatus } from "../../shared/initial-generation.js";
import {
	humanize,
	type BuildCollection,
	type BuildProgress,
	type BuildSectionId,
} from "../build-progress.js";
import { BUILD_PARTS, PreviewIllustration, useOnScreen } from "./PreviewIllustration.js";
import { ShimmerText } from "./ShimmerText.js";

/** Where the live frame sits in the build view, and how far the site is scaled into it. */
export interface FrameBox {
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
	/** How much of the site's full height, unscaled, falls below the frame and is cut off. */
	crop: number;
}

const MAX_FIELDS = 5;
const MAX_COMPONENTS = 8;
const MAX_PHOTOS = 8;
const MAX_PAGES = 10;
/** Room the recent steps need under the frame before they show. */
const MIN_STEPS_ROOM = 96;
const STEPS_GAP = 20;
/** After the person scrolls the sections, they stay where they put them this long. */
const FOLLOW_PAUSE_MS = 8000;

type SectionState = "active" | "filled" | "empty";

const WORKING: ReadonlySet<InitialGenerationStatus> = new Set([
	"preparing",
	"building",
	"checking",
	"stopping",
]);

/**
 * The first build, drawn while it happens: the agent's plan, the content model,
 * the look, the content and the pages fill in as the chat parts arrive, beside
 * a frame that shows the site itself once its homepage is real. The frame is
 * an empty box here; the preview's own iframe is scaled into it, so the reveal
 * can grow that same iframe to fill the panel.
 */
export function LiveBuild({
	status,
	progress,
	statusLine,
	startedAt,
	brief,
	siteVisible,
	revealing = false,
	onFrameBox,
	onShowSite,
}: {
	status: InitialGenerationStatus;
	progress: BuildProgress;
	/** The agent's current progress line, such as "Products (2/3): field 4 of 7…". */
	statusLine?: string;
	/** When the build turn started, for the elapsed time. */
	startedAt?: number;
	/** The opening brief, shown until the agent's plan arrives. */
	brief?: string;
	/** The frame shows the real site, not the drawing. */
	siteVisible: boolean;
	revealing?: boolean;
	onFrameBox?: (box: FrameBox | undefined) => void;
	/** A stopped or failed build can still show the site as it is. */
	onShowSite?: () => void;
}) {
	const titleId = useId();
	const rootRef = useRef<HTMLElement>(null);
	const stageRef = useRef<HTMLDivElement>(null);
	const sectionsRef = useRef<HTMLDivElement>(null);
	const { box, stageBottom } = useFrameBox(rootRef, stageRef, onFrameBox);
	const working = WORKING.has(status);
	const checking = status === "checking" || (working && progress.checks === "running");
	const name = progress.siteTitle ?? "your site";

	const title =
		status === "ready"
			? "Your site is ready"
			: status === "stopped"
				? "Build stopped"
				: status === "failed"
					? "The build didn't finish"
					: status === "stopping"
						? "Stopping the build"
						: status === "awaiting_answers"
							? "Waiting for your answers"
							: status === "preparing"
								? "Getting ready to build"
								: checking
									? `Checking ${name}`
									: `Building ${name}`;
	const activity =
		status === "stopped" || status === "failed"
			? "Send a message in chat to pick up where it left off."
			: status === "awaiting_answers"
				? "Answer the questions in chat, or skip them, to start building."
				: status === "ready"
					? "Opening the preview"
					: statusLine ||
						// Interview text is not the build's work, so setup speaks for itself.
						(status === "preparing" ? undefined : progress.activity?.label) ||
						(status === "preparing"
							? "Setting up the editor"
							: checking
								? "Checking pages and taking a screenshot"
								: "Working out the next step");

	// The section the agent is working in now, while it works.
	const current =
		working && status !== "preparing"
			? (progress.activity?.section ?? progress.section)
			: undefined;
	useFollowSection(sectionsRef, current, progress);
	const stateOf = (id: BuildSectionId, filled: boolean): SectionState =>
		current === id ? "active" : filled ? "filled" : "empty";
	// Once the build is past a section, an empty one has nothing more coming.
	const settled = checking || status === "ready" || status === "stopped" || status === "failed";

	const drawing =
		status === "failed"
			? "error"
			: status === "stopped" || status === "awaiting_answers"
				? "needsChat"
				: "building";
	const built = checking || status === "ready" ? BUILD_PARTS : progress.milestones;

	return (
		<section
			ref={rootRef}
			className="live-build"
			aria-labelledby={titleId}
			data-status={status}
			data-revealing={revealing || undefined}
		>
			<div className="live-build-grid">
				<header className="live-build-head">
					<div className="min-w-0">
						<h2 id={titleId} className="live-build-title">
							{title}
						</h2>
						<p className="live-build-activity" data-live={working || undefined}>
							{working ? (
								<span key={activity} className="live-build-activity-text">
									<ShimmerText>{activity}</ShimmerText>
								</span>
							) : (
								<span className="live-build-activity-text">{activity}</span>
							)}
						</p>
					</div>
					{working && status !== "preparing" && startedAt !== undefined ? (
						<ElapsedTime startedAt={startedAt} />
					) : null}
					{onShowSite && (status === "stopped" || status === "failed") ? (
						<button
							type="button"
							onClick={onShowSite}
							className="secondary-button ml-auto min-h-8 shrink-0 px-3 text-sm"
						>
							Show the site
						</button>
					) : null}
				</header>

				<div ref={stageRef} className="live-build-stage" aria-hidden="true" />

				<div ref={sectionsRef} className="live-build-sections">
					<PlanSection
						progress={progress}
						brief={brief}
						state={stateOf("plan", progress.plan.length > 0 || Boolean(brief))}
						settled={settled}
					/>
					<ModelSection
						progress={progress}
						state={stateOf("model", progress.collections.length + progress.blockTypes.length > 0)}
						settled={settled}
					/>
					<DesignSection
						progress={progress}
						state={stateOf(
							"design",
							progress.palette.length + progress.fonts.length + progress.components.length > 0,
						)}
						settled={settled}
					/>
					<ContentSection
						progress={progress}
						state={stateOf(
							"content",
							progress.entryCount +
								progress.entries.length +
								progress.photos.length +
								progress.otherPhotos >
								0,
						)}
						settled={settled}
					/>
					<PagesSection
						progress={progress}
						state={stateOf("pages", progress.pages.length > 0)}
						settled={settled}
					/>
				</div>
			</div>

			{box ? (
				<div
					className="live-build-frame"
					data-site={siteVisible || undefined}
					style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
					aria-hidden="true"
				>
					<div className="live-build-drawing">
						<PreviewIllustration state={drawing} built={built} fill />
					</div>
				</div>
			) : null}
			{box && stageBottom - (box.y + box.height) >= MIN_STEPS_ROOM && progress.steps.length > 0 ? (
				<div
					className="live-build-steps"
					style={{
						left: box.x,
						top: box.y + box.height + STEPS_GAP,
						width: box.width,
						height: stageBottom - (box.y + box.height) - STEPS_GAP,
					}}
				>
					<h3 className="live-build-section-title">Done so far</h3>
					<ol className="live-build-step-list">
						{[...progress.steps].reverse().map((step) => (
							<li key={step.id} className="live-build-step step-reveal">
								<span className="live-build-step-mark" aria-hidden="true" />
								{step.label}
							</li>
						))}
					</ol>
				</div>
			) : null}
		</section>
	);
}

/* ------------------------------------------------------------------------ */
/* Sections                                                                 */

function Section({
	id,
	title,
	state,
	meta,
	settled,
	skeleton,
	children,
}: {
	id: BuildSectionId;
	title: string;
	state: SectionState;
	meta?: ReactNode;
	settled: boolean;
	skeleton: ReactNode;
	children?: ReactNode;
}) {
	return (
		<section className="live-build-section" data-section={id} data-state={state}>
			<div className="live-build-section-head">
				<span className="live-build-dot" aria-hidden="true" />
				<h3 className="live-build-section-title">{title}</h3>
				{meta ? <span className="live-build-meta">{meta}</span> : null}
			</div>
			{state !== "empty" ? (
				<div className="live-build-section-body">{children}</div>
			) : settled ? (
				<p className="live-build-none">Nothing here</p>
			) : (
				<div className="live-build-section-body" aria-hidden="true">
					{skeleton}
				</div>
			)}
		</section>
	);
}

function PlanSection({
	progress,
	brief,
	state,
	settled,
}: {
	progress: BuildProgress;
	brief?: string;
	state: SectionState;
	settled: boolean;
}) {
	const { plan } = progress;
	return (
		<Section
			id="plan"
			title={plan.length > 0 || !brief ? "Plan" : "Brief"}
			state={state}
			settled={settled}
			skeleton={<SkeletonLines widths={[92, 78, 64]} />}
		>
			{plan.length > 0 ? (
				<ol className="live-build-plan">
					{plan.map((line, index) => (
						<li key={index} className="step-reveal" style={{ animationDelay: `${index * 70}ms` }}>
							{line}
						</li>
					))}
				</ol>
			) : brief ? (
				<p className="live-build-brief">{brief}</p>
			) : null}
		</Section>
	);
}

function ModelSection({
	progress,
	state,
	settled,
}: {
	progress: BuildProgress;
	state: SectionState;
	settled: boolean;
}) {
	const { collections, blockTypes } = progress;
	return (
		<Section
			id="model"
			title="Content model"
			state={state}
			settled={settled}
			meta={
				collections.length > 0 ? count(collections.length, "collection", "collections") : undefined
			}
			skeleton={
				<div className="live-build-cards">
					<span className="live-build-skeleton live-build-skeleton-card" />
					<span className="live-build-skeleton live-build-skeleton-card" />
				</div>
			}
		>
			{collections.length > 0 ? (
				<ul className="live-build-cards">
					{collections.map((collection, index) => (
						<CollectionCard key={index} collection={collection} />
					))}
				</ul>
			) : null}
			{blockTypes.length > 0 ? (
				<div className="live-build-row">
					<span className="live-build-row-label">Blocks</span>
					<ul className="live-build-chips">
						{blockTypes.map((block, index) => (
							<li key={index} className="live-build-chip step-reveal" data-state={block.state}>
								{block.label}
							</li>
						))}
					</ul>
				</div>
			) : null}
		</Section>
	);
}

function CollectionCard({ collection }: { collection: BuildCollection }) {
	const shown = collection.fields.slice(0, MAX_FIELDS);
	const more = collection.fields.length - shown.length;
	return (
		<li className="live-build-card step-reveal" data-state={collection.state}>
			<div className="live-build-card-head">
				<span className="live-build-card-title">{collection.label}</span>
				{collection.entries > 0 ? (
					<span key={collection.entries} className="live-build-count">
						{collection.entries}
						<span className="sr-only"> {collection.entries === 1 ? "entry" : "entries"}</span>
					</span>
				) : null}
			</div>
			{shown.length > 0 ? (
				<ul className="live-build-fields">
					{shown.map((field, index) => (
						<li key={index} className="live-build-field">
							<span className="live-build-field-type" aria-hidden="true">
								{fieldGlyph(field.type)}
							</span>
							{field.label}
						</li>
					))}
					{more > 0 ? <li className="live-build-field live-build-more">+{more} more</li> : null}
				</ul>
			) : null}
		</li>
	);
}

function DesignSection({
	progress,
	state,
	settled,
}: {
	progress: BuildProgress;
	state: SectionState;
	settled: boolean;
}) {
	const { palette, fonts, components } = progress;
	const shown = components.slice(0, MAX_COMPONENTS);
	const more = components.length - shown.length;
	return (
		<Section
			id="design"
			title="Design"
			state={state}
			settled={settled}
			meta={components.length > 0 ? count(components.length, "component", "components") : undefined}
			skeleton={
				<>
					<span className="live-build-skeleton live-build-skeleton-palette" />
					<SkeletonChips count={3} />
				</>
			}
		>
			{palette.length > 0 ? (
				<ul className="live-build-palette" aria-label="Colours">
					{palette.map((swatch, index) => (
						<li
							key={swatch.name}
							className="live-build-swatch step-reveal"
							style={{ background: swatch.value, animationDelay: `${index * 40}ms` }}
							title={`${swatch.name} ${swatch.value}`}
						>
							<span className="sr-only">
								{swatch.name} {swatch.value}
							</span>
						</li>
					))}
				</ul>
			) : null}
			{fonts.length > 0 ? (
				<ul className="live-build-fonts" aria-label="Fonts">
					{fonts.map((font) => (
						<li key={font} className="live-build-font step-reveal">
							<span className="live-build-font-glyph" aria-hidden="true">
								Aa
							</span>
							{font}
						</li>
					))}
				</ul>
			) : null}
			{shown.length > 0 ? (
				<ul className="live-build-chips">
					{shown.map((file) => (
						<li key={file.path} className="live-build-chip step-reveal" data-state={file.state}>
							{file.name}
						</li>
					))}
					{more > 0 ? <li className="live-build-chip live-build-more">+{more} more</li> : null}
				</ul>
			) : null}
		</Section>
	);
}

function ContentSection({
	progress,
	state,
	settled,
}: {
	progress: BuildProgress;
	state: SectionState;
	settled: boolean;
}) {
	const { entries, entryCount, photos, otherPhotos, collections } = progress;
	const visible = photos.filter((photo) => photo.state !== "failed");
	const shown = visible.slice(0, MAX_PHOTOS);
	const morePhotos = visible.length - shown.length + otherPhotos;
	const photoCount = visible.filter((photo) => photo.state === "done").length + otherPhotos;
	const labelOf = (slug: string | undefined) =>
		slug
			? (collections.find((collection) => collection.slug === slug)?.label ?? humanize(slug))
			: undefined;
	const meta = [
		entryCount > 0 ? count(entryCount, "entry", "entries") : undefined,
		photoCount > 0 ? count(photoCount, "photo", "photos") : undefined,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<Section
			id="content"
			title="Content"
			state={state}
			settled={settled}
			meta={meta || undefined}
			skeleton={
				<>
					<div className="live-build-photos">
						{[0, 1, 2, 3].map((index) => (
							<span key={index} className="live-build-skeleton live-build-skeleton-photo" />
						))}
					</div>
					<SkeletonLines widths={[70, 52]} />
				</>
			}
		>
			{shown.length > 0 ? (
				<ul className="live-build-photos" aria-label="Photos">
					{shown.map((photo, index) => (
						<li key={`${photo.url}-${index}`} className="live-build-photo" data-state={photo.state}>
							<img
								src={thumbnail(photo.url)}
								alt={photo.alt}
								loading="lazy"
								decoding="async"
								referrerPolicy="no-referrer"
								ref={markWhenLoaded}
								onLoad={(event) => event.currentTarget.setAttribute("data-loaded", "")}
							/>
						</li>
					))}
					{morePhotos > 0 ? (
						<li className="live-build-photo live-build-photo-more">+{morePhotos}</li>
					) : null}
				</ul>
			) : null}
			{entries.length > 0 ? (
				<ul className="live-build-entries">
					{entries.map((entry) => (
						<li key={entry.id} className="live-build-entry step-reveal" data-state={entry.state}>
							<span className="live-build-entry-title">{entry.title}</span>
							{labelOf(entry.collection) ? (
								<span className="live-build-entry-collection">{labelOf(entry.collection)}</span>
							) : null}
						</li>
					))}
				</ul>
			) : null}
		</Section>
	);
}

function PagesSection({
	progress,
	state,
	settled,
}: {
	progress: BuildProgress;
	state: SectionState;
	settled: boolean;
}) {
	const shown = progress.pages.slice(0, MAX_PAGES);
	const more = progress.pages.length - shown.length;
	return (
		<Section
			id="pages"
			title="Pages"
			state={state}
			settled={settled}
			meta={progress.pages.length > 0 ? count(progress.pages.length, "page", "pages") : undefined}
			skeleton={<SkeletonChips count={3} />}
		>
			<ul className="live-build-chips">
				{shown.map((page) => (
					<li
						key={page.path}
						className="live-build-chip live-build-route step-reveal"
						data-state={page.state}
					>
						{page.name === "/" ? "Home" : page.name}
					</li>
				))}
				{more > 0 ? <li className="live-build-chip live-build-more">+{more} more</li> : null}
			</ul>
		</Section>
	);
}

function SkeletonLines({ widths }: { widths: number[] }) {
	return (
		<div className="live-build-skeleton-lines">
			{widths.map((width, index) => (
				<span
					key={index}
					className="live-build-skeleton live-build-skeleton-line"
					style={{ width: `${width}%` }}
				/>
			))}
		</div>
	);
}

function SkeletonChips({ count: chips }: { count: number }) {
	return (
		<div className="live-build-chips">
			{Array.from({ length: chips }, (_, index) => (
				<span
					key={index}
					className="live-build-skeleton live-build-skeleton-chip"
					style={{ width: `${56 + ((index * 23) % 40)}px` }}
				/>
			))}
		</div>
	);
}

/* ------------------------------------------------------------------------ */

function count(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

const FIELD_GLYPHS: Record<string, string> = {
	string: "Aa",
	text: "Aa",
	slug: "/",
	portableText: "¶",
	richText: "¶",
	number: "#",
	integer: "#",
	boolean: "◐",
	datetime: "◷",
	date: "◷",
	image: "▣",
	file: "▤",
	reference: "↗",
	select: "≡",
	multiSelect: "≡",
	json: "{}",
	blocks: "▦",
	url: "↗",
	email: "@",
};

function fieldGlyph(type: string | undefined): string {
	return (type && FIELD_GLYPHS[type]) || "•";
}

/** A small Unsplash or imgix thumbnail; other hosts get the original URL. */
function thumbnail(url: string, size = 160): string {
	try {
		const parsed = new URL(url);
		if (parsed.hostname.endsWith("unsplash.com") || parsed.hostname.includes("imgix")) {
			parsed.searchParams.set("w", String(size));
			parsed.searchParams.set("h", String(size));
			parsed.searchParams.set("fit", "crop");
			parsed.searchParams.set("auto", "format");
			return parsed.href;
		}
	} catch {
		// Keep the original URL.
	}
	return url;
}

/** A photo the browser already has fires no load event after mount, so mark it now. */
function markWhenLoaded(image: HTMLImageElement | null) {
	if (image?.complete && image.naturalWidth > 0) image.setAttribute("data-loaded", "");
}

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Minutes and seconds since `startedAt`. It ticks on its own, and only while on
 * screen, so a hidden panel does no work and the rest of the view never redraws
 * for the clock.
 */
function ElapsedTime({ startedAt }: { startedAt: number }) {
	const ref = useRef<HTMLSpanElement>(null);
	const onScreen = useOnScreen(ref);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!onScreen) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [onScreen]);
	return (
		<span ref={ref} className="live-build-timer">
			<span className="sr-only">Elapsed </span>
			<span>{formatElapsed(now - startedAt)}</span>
		</span>
	);
}

function sameBox(a: FrameBox | undefined, b: FrameBox | undefined): boolean {
	if (!a || !b) return a === b;
	return (
		Math.abs(a.x - b.x) < 0.25 &&
		Math.abs(a.y - b.y) < 0.25 &&
		Math.abs(a.width - b.width) < 0.25 &&
		Math.abs(a.height - b.height) < 0.25 &&
		Math.abs(a.crop - b.crop) < 0.5
	);
}

/**
 * The frame across the top of the stage. The site renders at the view's full
 * size and is scaled into it, so the frame shows a true miniature of what the
 * panel will show, or the top of it where the stage is short.
 */
function useFrameBox(
	rootRef: RefObject<HTMLElement | null>,
	stageRef: RefObject<HTMLElement | null>,
	onChange?: (box: FrameBox | undefined) => void,
): { box: FrameBox | undefined; stageBottom: number } {
	const [box, setBox] = useState<FrameBox>();
	const [stageBottom, setStageBottom] = useState(0);
	const boxRef = useRef<FrameBox | undefined>(undefined);
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	useLayoutEffect(() => {
		const root = rootRef.current;
		const stage = stageRef.current;
		if (!root || !stage) return;
		const measure = () => {
			const outer = root.getBoundingClientRect();
			const inner = stage.getBoundingClientRect();
			setStageBottom(inner.top - outer.top + inner.height);
			let next: FrameBox | undefined;
			if (outer.width > 0 && outer.height > 0 && inner.width > 0 && inner.height > 0) {
				// The site at the view's full width, scaled to the stage's width. A
				// stage too short for all of it shows its top, as a window would.
				const scale = inner.width / outer.width;
				const height = Math.min(outer.height * scale, inner.height);
				next = {
					x: inner.left - outer.left,
					y: inner.top - outer.top,
					width: inner.width,
					height,
					scale,
					crop: Math.max(0, outer.height - height / scale),
				};
			}
			if (sameBox(boxRef.current, next)) return;
			boxRef.current = next;
			setBox(next);
			onChangeRef.current?.(next);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(root);
		observer.observe(stage);
		return () => observer.disconnect();
	}, [rootRef, stageRef]);
	useEffect(() => () => onChangeRef.current?.(undefined), []);
	return { box, stageBottom };
}

/**
 * Keeps the section the agent is working in scrolled into view, unless the
 * person has scrolled the sections themselves in the last few seconds.
 */
function useFollowSection(
	containerRef: RefObject<HTMLElement | null>,
	current: string | undefined,
	revision: unknown,
) {
	const touchedAt = useRef(0);
	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		const touch = () => {
			touchedAt.current = Date.now();
		};
		const events = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
		for (const name of events) container.addEventListener(name, touch, { passive: true });
		return () => {
			for (const name of events) container.removeEventListener(name, touch);
		};
	}, [containerRef]);
	useEffect(() => {
		const container = containerRef.current;
		if (!container || !current || typeof container.scrollTo !== "function") return;
		if (Date.now() - touchedAt.current < FOLLOW_PAUSE_MS) return;
		const section = container.querySelector<HTMLElement>(`[data-section="${current}"]`);
		if (!section) return;
		const view = container.clientHeight;
		const top = section.offsetTop - container.offsetTop;
		const bottom = top + section.offsetHeight;
		const scrolled = container.scrollTop;
		// The whole section when it fits, else its top.
		const next =
			top < scrolled
				? top
				: bottom > scrolled + view - 16
					? Math.min(top, bottom - view + 16)
					: undefined;
		if (next === undefined || Math.abs(next - scrolled) < 4) return;
		const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
		container.scrollTo({ top: Math.max(0, next), behavior: reduced ? "auto" : "smooth" });
	}, [containerRef, current, revision]);
}
