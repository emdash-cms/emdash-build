import {
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type CSSProperties,
	type ReactNode,
	type RefObject,
} from "react";
import { createIso, depthSort, extent, type Box, type Faces, type Iso } from "../isometric.js";

/**
 * Isometric drawings for the preview panel's waiting and error states. Three
 * scenes share one scale and one set of shading roles:
 *
 * - build: a sandbox bed with a page on it. A part that drops onto the page is
 *   being added; a part hovering high and dashed has not been added yet. While
 *   the first build runs, seated parts are milestones it has reached and the
 *   next one keeps dropping into place.
 * - restore: the same bed with the saved site's archive in front. Parts rise
 *   out of the page as the site comes back; sunk flush means stored.
 * - queue: a rack of build slots, each raised block a site using one. One block
 *   in the lane is one site ahead of yours, and yours is the accented block.
 */
export type PreviewIllustrationState =
	| "preparing"
	| "building"
	| "needsChat"
	| "error"
	| "opening"
	| "reconnecting"
	| "failed"
	| "paused"
	| "queued"
	| "busy";

const MAX_WIDTH = 256;
const PAD = 6;
const TICK_MS = 280;

/* Build and restore: the sandbox bed and the page on it. */
const BED: Box = { x: 0, y: 0, z: 0, w: 150, d: 110, h: 12, r: 6 };
const SHEET: Box = { x: 14, y: 14, z: 12, w: 122, d: 82, h: 3, r: 3 };
const PAGE_Z = SHEET.z + SHEET.h;

type PartId = "header" | "hero" | "image" | "card1" | "card2" | "card3";
interface Part {
	id: PartId;
	box: Box;
}
/** Page parts in reading order, which is also the order they arrive in. */
const PARTS: readonly Part[] = [
	{ id: "header", box: { x: 20, y: 20, z: PAGE_Z, w: 110, d: 10, h: 3 } },
	{ id: "hero", box: { x: 20, y: 36, z: PAGE_Z, w: 66, d: 28, h: 4 } },
	{ id: "image", box: { x: 92, y: 36, z: PAGE_Z, w: 38, d: 28, h: 9 } },
	{ id: "card1", box: { x: 20, y: 70, z: PAGE_Z, w: 32, d: 20, h: 5 } },
	{ id: "card2", box: { x: 59, y: 70, z: PAGE_Z, w: 32, d: 20, h: 5 } },
	{ id: "card3", box: { x: 98, y: 70, z: PAGE_Z, w: 32, d: 20, h: 5 } },
];
const PAINTED_PARTS = depthSort(PARTS, (part) => part.box);
/** How far above its seat a part starts its fall. */
const DROP = 30;
/** How high a part that has not been added hovers. */
const HOVER = 22;

/* Restore: the archive that holds the saved site, joined to the bed by a cable. */
const ARCHIVE = { x: 26, y: 152, z: 0, radius: 16, h: 30 };
const ARCHIVE_BOX: Box = {
	x: ARCHIVE.x - ARCHIVE.radius,
	y: ARCHIVE.y - ARCHIVE.radius,
	z: 0,
	w: 2 * ARCHIVE.radius,
	d: 2 * ARCHIVE.radius,
	h: ARCHIVE.h,
};
/** Runs from under the bed's front face to under the archive, so both cover its ends. */
const CABLE = {
	x: ARCHIVE.x - 2,
	w: 4,
	from: BED.y + BED.d - 3,
	to: ARCHIVE.y - ARCHIVE.radius + 4,
};

/* Queue: a rack of build slots and the lane in front of it. */
const RACK: Box = { x: 0, y: 0, z: 0, w: 126, d: 46, h: 18, r: 3 };
const SLOTS: readonly Box[] = [0, 1, 2].map((i) => ({
	x: 8 + i * 40,
	y: 8,
	z: RACK.h,
	w: 30,
	d: 30,
	h: 16,
}));
const LANE_SPOTS = 4;
const LANE_PITCH = 36;
const QUEUED: Box = { x: 8, y: RACK.d + 10, z: 0, w: 30, d: 30, h: 16 };
const laneBox = (spot: number): Box => ({ ...QUEUED, y: QUEUED.y + spot * LANE_PITCH });
/** The dashed lane on the ground, 4 units around every spot. */
const LANE: Box = {
	x: QUEUED.x - 4,
	y: QUEUED.y - 4,
	z: 0,
	w: QUEUED.w + 8,
	d: (LANE_SPOTS - 1) * LANE_PITCH + QUEUED.d + 8,
	h: 0,
};

const lifted = (box: Box, dz: number): Box => ({ ...box, z: box.z + dz });

/** Every box at every place it can reach, per scene, for framing. */
const REACH = {
	build: [BED, ...PARTS.map((part) => lifted(part.box, DROP))],
	restore: [BED, ARCHIVE_BOX, ...PARTS.map((part) => part.box)],
	queue: [RACK, ...SLOTS, ...Array.from({ length: LANE_SPOTS }, (_, spot) => laneBox(spot)), LANE],
} satisfies Record<string, Box[]>;
type SceneId = keyof typeof REACH;

const EXTENTS = Object.fromEntries(
	Object.entries(REACH).map(([id, boxes]) => [id, extent(boxes)]),
) as Record<SceneId, ReturnType<typeof extent>>;
/** One scale for every scene, so the page is the same size in each. */
const SCALE = Math.min(
	...Object.values(EXTENTS).map(({ xs }) => (MAX_WIDTH - 2 * PAD) / (xs[1] - xs[0])),
);
const FRAMES = Object.fromEntries(
	Object.entries(EXTENTS).map(([id, { xs, ys }]) => [
		id,
		{
			iso: createIso({ scale: SCALE, origin: [PAD - xs[0] * SCALE, PAD - ys[0] * SCALE] }),
			width: Math.ceil((xs[1] - xs[0]) * SCALE + 2 * PAD),
			height: Math.ceil((ys[1] - ys[0]) * SCALE + 2 * PAD),
		},
	]),
) as Record<SceneId, { iso: Iso; width: number; height: number }>;
/** Every scene sits in a box this tall, so the text under it never moves between scenes. */
const PREVIEW_ILLUSTRATION_HEIGHT = Math.max(...Object.values(FRAMES).map((frame) => frame.height));

const SCENE_OF: Record<PreviewIllustrationState, SceneId> = {
	preparing: "build",
	building: "build",
	needsChat: "build",
	error: "build",
	opening: "restore",
	reconnecting: "restore",
	failed: "restore",
	paused: "restore",
	queued: "queue",
	busy: "queue",
};

/** Parts on the page, which is also the most milestones `built` can count. */
export const BUILD_PARTS = PARTS.length;

export function PreviewIllustration({
	state,
	ahead,
	built = 0,
	fill = false,
}: {
	state: PreviewIllustrationState;
	/** Sites ahead of this one in the build-slot queue, when known. */
	ahead?: number;
	/** For "building": milestones reached, each a part seated on the page. */
	built?: number;
	/** Fill the parent's height instead of the waiting screens' fixed box. */
	fill?: boolean;
}) {
	const scene = SCENE_OF[state];
	const box = useRef<HTMLDivElement>(null);
	// A panel kept mounted behind another tab, or collapsed, stops its loop.
	const live = useOnScreen(box);
	return (
		<div
			ref={box}
			className={cx("flex w-full shrink-0 items-center justify-center", fill && "h-full")}
			// Shrinks in a short frame (the scroll area is a size container), so
			// the heading and its button stay in view.
			style={fill ? undefined : { height: `min(${PREVIEW_ILLUSTRATION_HEIGHT}px, 40cqh)` }}
			data-illustration={state}
			data-built={state === "building" ? built : undefined}
			aria-hidden="true"
		>
			{scene === "build" ? (
				<BuildScene state={state} live={live} built={built} />
			) : scene === "restore" ? (
				<RestoreScene state={state} live={live} />
			) : (
				<QueueScene busy={state === "busy"} ahead={ahead} />
			)}
		</div>
	);
}

/* ------------------------------------------------------------------------ */

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(onChange: () => void) {
	const media = window.matchMedia?.(reducedMotionQuery);
	media?.addEventListener("change", onChange);
	return () => media?.removeEventListener("change", onChange);
}
function useReducedMotion() {
	return useSyncExternalStore(
		subscribeReducedMotion,
		() => window.matchMedia?.(reducedMotionQuery).matches ?? false,
		() => false,
	);
}

/**
 * Whether an element is on screen. A display:none ancestor, such as a hidden
 * tab, reports false. Without IntersectionObserver it stays true.
 */
export function useOnScreen(ref: RefObject<Element | null>) {
	const [onScreen, setOnScreen] = useState(true);
	useEffect(() => {
		const element = ref.current;
		if (!element || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) => {
			const latest = entries[entries.length - 1];
			if (latest) setOnScreen(latest.isIntersecting);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [ref]);
	return onScreen;
}

/**
 * A step counter for a looping sequence. Step 0 resets the parts. With reduced
 * motion, or for a state that doesn't loop, it rests on the last step. A loop
 * that is off screen waits on step 0, so it never shows the finished drawing
 * when it comes back, and it starts again from there before the browser paints.
 */
function useLoop(steps: number, running: boolean, visible: boolean) {
	const reduced = useReducedMotion();
	const looping = running && !reduced;
	const active = looping && visible;
	const [tick, setTick] = useState<number | null>(null);
	useLayoutEffect(() => {
		if (!active) return;
		setTick(0);
		const timer = setInterval(() => setTick((current) => ((current ?? 0) + 1) % steps), TICK_MS);
		return () => {
			clearInterval(timer);
			setTick(null);
		};
	}, [active, steps]);
	if (active && tick !== null) return tick;
	return looping ? 0 : steps - 1;
}

function cx(...names: (string | false | undefined)[]) {
	return names.filter(Boolean).join(" ");
}

function translate({ x, y }: { x: number; y: number }) {
	return `translate(${x}px, ${y}px)`;
}

function Solid({ faces, detail }: { faces: Faces; detail?: string }) {
	return (
		<>
			<path className="iso-left" d={faces.left} />
			<path className="iso-right" d={faces.right} />
			<path className="iso-edges" d={faces.edges} />
			<path className="iso-top" d={faces.top} />
			{detail ? <path className="iso-etch" d={detail} /> : null}
		</>
	);
}

function Svg({ scene, reset, children }: { scene: SceneId; reset?: boolean; children: ReactNode }) {
	const { width, height } = FRAMES[scene];
	return (
		<svg
			className="iso h-full w-auto max-w-full"
			width={width}
			height={height}
			viewBox={`0 0 ${width} ${height}`}
			data-scene={scene}
			data-reset={reset || undefined}
		>
			{children}
		</svg>
	);
}

/** A small square on a side face: "y" for a left face, "x" for a right one. */
function sideSquare(k: Iso, plane: "x" | "y", at: number, along: number, z: number, size: number) {
	return plane === "y"
		? k.face([
				[along, at, z],
				[along + size, at, z],
				[along + size, at, z + size],
				[along, at, z + size],
			])
		: k.face([
				[at, along, z],
				[at, along + size, z],
				[at, along + size, z + size],
				[at, along, z + size],
			]);
}

/** Short upright lines on a right face, for vents. */
function vents(k: Iso, x: number, from: number, to: number, z: number, h: number) {
	let path = "";
	for (let y = from; y <= to; y += 4) path += k.seg(k.iso(x, y, z), k.iso(x, y, z + h));
	return path;
}

/** The etched detail on top of a page part, so each reads as what it is. */
function partDetail(k: Iso, { id, box: b }: Part) {
	const z = b.z + b.h;
	const line = (x1: number, x2: number, y: number) => k.seg(k.iso(x1, y, z), k.iso(x2, y, z));
	const right = b.x + b.w;
	switch (id) {
		case "header":
			return (
				k.quad(b.x + 4, b.y + 3, 4, 4, z) +
				line(right - 32, right - 25, b.y + 5) +
				line(right - 21, right - 14, b.y + 5) +
				line(right - 10, right - 4, b.y + 5)
			);
		case "hero":
			return (
				line(b.x + 6, b.x + 46, b.y + 6) +
				line(b.x + 6, b.x + 34, b.y + 11) +
				line(b.x + 6, b.x + 26, b.y + 16) +
				k.quad(b.x + 6, b.y + 20, 13, 4, z)
			);
		case "image":
			return (
				k.face([
					[b.x + 4, b.y + 24, z],
					[b.x + 14, b.y + 12, z],
					[b.x + 20, b.y + 18, z],
					[b.x + 26, b.y + 9, z],
					[right - 4, b.y + 24, z],
				]) + k.ring("z", [right - 9, b.y + 7, z], 2.5, 20)
			);
		default:
			return (
				k.quad(b.x + 3, b.y + 3, b.w - 6, 8, z) +
				line(b.x + 3, b.x + 22, b.y + 14) +
				line(b.x + 3, b.x + 15, b.y + 17)
			);
	}
}

type Light = "off" | "on" | "blink" | "danger";

/** The bed's paths in one frame: the slab, its vents, light and port, and the page on it. */
function bedPaths(k: Iso) {
	const front = BED.y + BED.d;
	return {
		bed: k.slab(BED),
		vents: vents(k, BED.x + BED.w, 26, 58, 4, 4),
		light: sideSquare(k, "y", front, BED.x + BED.w - 22, 4, 4),
		port: sideSquare(k, "y", front, BED.x + BED.w - 32, 4, 4),
		sheet: k.slab(SHEET),
	};
}

function Bed({ paths, light }: { paths: ReturnType<typeof bedPaths>; light: Light }) {
	return (
		<>
			<Solid faces={paths.bed} />
			<path className="iso-etch" d={paths.vents} />
			<path
				className={cx(
					"iso-light",
					light === "on" && "is-on",
					light === "blink" && "is-on iso-blink",
					light === "danger" && "is-danger",
				)}
				d={paths.light}
			/>
			<path className="iso-etch" d={paths.port} />
			<Solid faces={paths.sheet} />
		</>
	);
}

/* ------------------------------------------------------------------------ */

const BUILD = (() => {
	const k = FRAMES.build.iso;
	return {
		bed: bedPaths(k),
		parts: PAINTED_PARTS.map((part) => ({
			part,
			index: PARTS.indexOf(part),
			faces: k.slab(part.box),
			detail: partDetail(k, part),
			outline: k.quad(part.box.x, part.box.y, part.box.w, part.box.d, PAGE_Z),
		})),
		up: translate(k.shift(0, 0, DROP)),
		hover: translate(k.shift(0, 0, HOVER)),
		bob: `${k.shift(0, 0, 2).y}px`,
	};
})();
const BUILD_STEPS = PARTS.length + 12;
/** The next part drops on step 1 and rests until the loop starts again. */
const NEXT_PART_STEPS = 10;

type DropAt = "up" | "seat" | "hover" | "gone";

function BuildScene({
	state,
	live,
	built,
}: {
	state: PreviewIllustrationState;
	live: boolean;
	built: number;
}) {
	const building = state === "building";
	const reached = Math.max(0, Math.min(PARTS.length, Math.floor(built)));
	const waiting = building && reached < PARTS.length;
	const reduced = useReducedMotion();
	const tick = useLoop(BUILD_STEPS, state === "preparing", live);
	const nextTick = useLoop(NEXT_PART_STEPS, waiting, live);
	// Unfinished: the first parts are in, the next one waits above its place,
	// and the rest are outlines on the page.
	const atOf = (index: number): DropAt =>
		state === "error"
			? "gone"
			: state === "needsChat"
				? index < 2
					? "seat"
					: index === 2
						? "hover"
						: "gone"
				: building
					? index < reached
						? "seat"
						: index > reached
							? "gone"
							: // Without motion the next part waits above its place.
								reduced
								? "hover"
								: nextTick > 0
									? "seat"
									: "up"
					: tick > index
						? "seat"
						: "up";
	return (
		<Svg
			scene="build"
			reset={(state === "preparing" && tick === 0) || (waiting && !reduced && nextTick === 0)}
		>
			<Bed
				paths={BUILD.bed}
				light={
					state === "error"
						? "danger"
						: state === "preparing" || waiting
							? "blink"
							: building
								? "on"
								: "off"
				}
			/>
			{BUILD.parts.map(({ part, index, outline }) =>
				atOf(index) === "gone" ? <path key={part.id} className="iso-dash" d={outline} /> : null,
			)}
			{BUILD.parts.map(({ part, index, faces, detail }) => {
				const at = atOf(index);
				return (
					<g
						key={part.id}
						className={cx("iso-move", at === "up" && "is-accent", at === "hover" && "is-ghost")}
						data-at={at}
						style={{
							transform:
								at === "up" ? BUILD.up : at === "hover" ? BUILD.hover : "translate(0px, 0px)",
							opacity: at === "up" || at === "gone" ? 0 : 1,
						}}
					>
						<g
							className={at === "hover" ? "iso-bob" : undefined}
							style={{ "--iso-bob": BUILD.bob } as CSSProperties}
						>
							<Solid faces={faces} detail={detail} />
						</g>
					</g>
				);
			})}
		</Svg>
	);
}

/* ------------------------------------------------------------------------ */

/** The half of a flat circle that faces the viewer, as an open path. */
function frontArc(k: Iso, x: number, y: number, z: number, r: number) {
	const points = Array.from({ length: 17 }, (_, i) => {
		const angle = ((-45 + (180 * i) / 16) * Math.PI) / 180;
		return k.iso(x + r * Math.cos(angle), y + r * Math.sin(angle), z);
	});
	return k.pathOf(points, false);
}

const RESTORE = (() => {
	const k = FRAMES.restore.iso;
	const strip = (from: number, to: number) =>
		k.face([
			[CABLE.x, from, 0],
			[CABLE.x + CABLE.w, from, 0],
			[CABLE.x + CABLE.w, to, 0],
			[CABLE.x, to, 0],
		]);
	const gap = (CABLE.from + CABLE.to) / 2;
	const { x, y, radius, h } = ARCHIVE;
	return {
		bed: bedPaths(k),
		parts: PAINTED_PARTS.map((part) => ({
			part,
			index: PARTS.indexOf(part),
			shape: k.rising(part.box),
			detail: partDetail(k, part),
		})),
		cable: strip(CABLE.from, CABLE.to),
		brokenCable: strip(CABLE.from, gap - 3) + strip(gap + 3, CABLE.to),
		pulse: k.quad(CABLE.x, CABLE.to - 4, CABLE.w, 4, 0),
		travel: translate(k.shift(0, CABLE.from - CABLE.to + 4, 0)),
		archive: k.cylinder(ARCHIVE),
		archiveDetail:
			frontArc(k, x, y, 10, radius) +
			frontArc(k, x, y, 20, radius) +
			k.ring("z", [x, y, h], radius - 5, 28),
	};
})();
const RESTORE_STEPS = PARTS.length + 12;

function RestoreScene({ state, live }: { state: PreviewIllustrationState; live: boolean }) {
	const clip = useId().replace(/[^a-zA-Z0-9_-]/g, "");
	const tick = useLoop(RESTORE_STEPS, state === "opening", live);
	// Sunk flush is stored, half risen is still coming back, risen is restored.
	const rise = (index: number) =>
		state === "opening" ? (tick > index ? 1 : 0) : state === "reconnecting" ? 0.5 : 0;
	return (
		<Svg scene="restore" reset={state === "opening" && tick === 0}>
			{/* The cable paints first, so the bed and the archive cover its ends. */}
			<path
				className={cx("iso-line", state === "reconnecting" && "is-dashed")}
				d={state === "failed" ? RESTORE.brokenCable : RESTORE.cable}
			/>
			{state === "opening"
				? [0, 1, 2].map((index) => (
						<path
							key={index}
							className="iso-pulse"
							d={RESTORE.pulse}
							style={
								{
									"--iso-travel": RESTORE.travel,
									animationDelay: `${index * 0.5}s`,
								} as CSSProperties
							}
						/>
					))
				: null}
			<Bed
				paths={RESTORE.bed}
				light={
					state === "failed"
						? "danger"
						: state === "opening" || state === "reconnecting"
							? "blink"
							: "off"
				}
			/>
			{RESTORE.parts.map(({ part, index, shape, detail }) => {
				const progress = rise(index);
				const id = `${clip}-${part.id}`;
				// A part lights up a step before it rises and settles to neutral once up.
				const moving = state === "opening" && (tick === index || tick === index + 1);
				return (
					<g key={part.id} className={cx(state === "failed" && "is-ghost")}>
						<clipPath id={id}>
							<path d={shape.silhouette} />
						</clipPath>
						<path className="iso-edges" d={shape.base} />
						<g clipPath={`url(#${id})`}>
							<g
								className={cx("iso-move", moving && "is-accent")}
								data-at={progress === 1 ? "seat" : "up"}
								style={{ transform: translate({ x: 0, y: shape.drop * (1 - progress) }) }}
							>
								<Solid faces={shape} detail={state === "failed" ? undefined : detail} />
							</g>
						</g>
					</g>
				);
			})}
			<Solid faces={RESTORE.archive} detail={RESTORE.archiveDetail} />
		</Svg>
	);
}

/* ------------------------------------------------------------------------ */

const QUEUE = (() => {
	const k = FRAMES.queue.iso;
	const block = laneBox(0);
	return {
		rack: k.slab(RACK),
		vents: vents(k, RACK.x + RACK.w, 10, 34, 5, 4),
		slots: SLOTS.map((slot) => ({
			faces: k.slab(slot),
			detail: k.quad(slot.x + 5, slot.y + 5, slot.w - 10, 5, slot.z + slot.h),
			light: k.quad(slot.x + slot.w / 2 - 2, slot.y + slot.d + 2.5, 4, 3, RACK.h),
		})),
		lane: k.quad(LANE.x, LANE.y, LANE.w, LANE.d, 0),
		block: k.slab(block),
		blockDetail: k.quad(block.x + 5, block.y + 5, 20, 5, block.z + block.h),
		spots: Array.from({ length: LANE_SPOTS }, (_, spot) =>
			translate(k.shift(0, spot * LANE_PITCH, 0)),
		),
	};
})();

function QueueScene({ busy, ahead }: { busy: boolean; ahead?: number }) {
	const known = ahead !== undefined;
	// Spots run from the rack outward; the block nearest the rack goes next.
	const waiting = busy ? 0 : known ? Math.min(ahead, LANE_SPOTS - 1) : 2;
	const yours = busy ? 1 : waiting;
	return (
		<Svg scene="queue">
			<Solid faces={QUEUE.rack} />
			<path className="iso-etch" d={QUEUE.vents} />
			{QUEUE.slots.map((slot, index) => (
				<path
					key={index}
					className={cx("iso-light is-busy", !busy && "iso-blink")}
					style={{ animationDelay: `${index * 0.35}s` }}
					d={slot.light}
				/>
			))}
			{QUEUE.slots.map((slot, index) => (
				<Solid key={index} faces={slot.faces} detail={slot.detail} />
			))}
			<path className="iso-dash" d={QUEUE.lane} />
			{Array.from({ length: waiting }, (_, spot) => (
				// Keyed by distance from yours, so a block keeps its element as the line moves up.
				<g
					key={`ahead-${waiting - spot}`}
					className={cx("iso-move", !known && "is-ghost")}
					style={{ transform: QUEUE.spots[spot] }}
				>
					<Solid faces={QUEUE.block} detail={QUEUE.blockDetail} />
				</g>
			))}
			<g
				className={cx("iso-move", busy ? "is-ghost" : "is-accent")}
				style={{ transform: QUEUE.spots[yours] }}
			>
				<Solid faces={QUEUE.block} detail={QUEUE.blockDetail} />
			</g>
		</Svg>
	);
}
