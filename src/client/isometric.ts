/**
 * Geometry for isometric line drawings, as SVG path data. Ported from the
 * isometric-technical-drawing skill's kernel; the function names match it.
 *
 * World axes: x runs to the lower right on screen, y to the lower left, z
 * straight up. The viewer looks down from the corner with the largest x and y,
 * so a box shows its top, its "left" face (at its largest y, facing +y) and its
 * "right" face (at its largest x, facing +x).
 */

const COS30 = Math.cos(Math.PI / 6);

/** A point on screen, in viewBox units. */
export type Point = readonly [x: number, y: number];
/** A point on the ground plane, before projection. */
export type Ground = readonly [x: number, y: number];
/** A point in world units. */
export type World = readonly [x: number, y: number, z: number];
/** A box standing at height z: w along x, d along y, h tall, corners rounded by r. */
export interface Box {
	x: number;
	y: number;
	z: number;
	w: number;
	d: number;
	h: number;
	r?: number;
}
/** The faces a viewer sees, in paint order. `edges` is stroke only. */
export interface Faces {
	left: string;
	right: string;
	edges: string;
	top: string;
}

const cornersOf = ({ x, y, z, w, d, h }: Box): World[] =>
	[0, w].flatMap((dx) =>
		[0, d].flatMap((dy) => [0, h].map((dz): World => [x + dx, y + dy, z + dz])),
	);

/**
 * The outline of a rounded rectangle on the ground plane. It starts at the
 * point furthest left on screen and runs through the front corner, so
 * `points[0..split]` faces the viewer and `points[mid]` is the front corner.
 */
export function rrect(x: number, y: number, w: number, d: number, r = 0, n = 6) {
	const arcs = [
		[x + r, y + d - r, 135, 90],
		[x + w - r, y + d - r, 90, 0],
		[x + w - r, y + r, 0, -45],
		[x + w - r, y + r, -45, -90],
		[x + r, y + r, -90, -180],
		[x + r, y + d - r, -180, -225],
	] as const;
	const points: Ground[] = [];
	let mid = 0;
	let split = 0;
	arcs.forEach(([cx, cy, from, to], arc) => {
		let steps = r ? Math.max(2, Math.round((n * Math.abs(to - from)) / 90)) : 1;
		// The front corner needs a point of its own, where the two faces meet.
		if (arc === 1 && steps % 2) steps += 1;
		// The third and fourth arcs share a centre, so the fourth skips that point.
		for (let step = arc === 3 ? 1 : 0; step <= steps; step++) {
			const angle = ((from + ((to - from) * step) / steps) * Math.PI) / 180;
			points.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
			if (arc === 1 && step === steps / 2) mid = points.length - 1;
		}
		if (arc === 2) split = points.length - 1;
	});
	return { points, mid, split };
}

/**
 * The scale and origin that fit `boxes` into a drawing `width` px wide with
 * `pad` px around it. Pass every box at every place it can reach.
 */
export function fit(boxes: readonly Box[], { width, pad = 0 }: { width: number; pad?: number }) {
	const { xs, ys } = extent(boxes);
	const scale = (width - 2 * pad) / (xs[1] - xs[0]);
	return {
		scale,
		origin: [pad - xs[0] * scale, pad - ys[0] * scale] as Point,
		width,
		height: Math.ceil((ys[1] - ys[0]) * scale + 2 * pad),
	};
}

/** The screen bounds of `boxes` at scale 1, as [min, max] on each axis. */
export function extent(boxes: readonly Box[]) {
	const unit = createIso();
	const points = boxes.flatMap((box) => cornersOf(box).map(([x, y, z]) => unit.iso(x, y, z)));
	const xs = points.map(([px]) => px);
	const ys = points.map(([, py]) => py);
	return {
		xs: [Math.min(...xs), Math.max(...xs)] as const,
		ys: [Math.min(...ys), Math.max(...ys)] as const,
	};
}

/**
 * Orders items so each paints after everything behind it. Items whose boxes
 * overlap fall back to the sum of their centres.
 */
export function depthSort<T>(items: readonly T[], boxOf: (item: T) => Box): T[] {
	const behind = (a: Box, b: Box) => a.x + a.w <= b.x || a.y + a.d <= b.y || a.z + a.h <= b.z;
	const centre = ({ x, y, z, w, d, h }: Box) => x + w / 2 + y + d / 2 + z + h / 2;
	const pending = items.map((item) => ({ item, box: boxOf(item) }));
	const order: T[] = [];
	while (pending.length) {
		const free = pending.filter((a) =>
			pending.every((b) => b === a || !(behind(b.box, a.box) && !behind(a.box, b.box))),
		);
		const pool = free.length ? free : pending;
		const next = pool.reduce((a, b) => (centre(b.box) < centre(a.box) ? b : a));
		order.push(next.item);
		pending.splice(pending.indexOf(next), 1);
	}
	return order;
}

/**
 * A projection with its scale and origin baked in. Every helper returns SVG
 * path data in the same screen units.
 */
export function createIso({
	scale = 1,
	origin = [0, 0] as Point,
	precision = 2,
}: { scale?: number; origin?: Point; precision?: number } = {}) {
	const [ox, oy] = origin;
	const factor = 10 ** precision;
	const round = (value: number) => Math.round(value * factor) / factor;

	const iso = (x: number, y: number, z = 0): Point => [
		ox + (x - y) * COS30 * scale,
		oy + ((x + y) / 2 - z) * scale,
	];

	const pathOf = (points: readonly Point[], close = true) =>
		"M" + points.map(([px, py]) => `${round(px)} ${round(py)}`).join("L") + (close ? "Z" : "");

	/** A line between two screen points. */
	const seg = (a: Point, b: Point) =>
		`M${round(a[0])} ${round(a[1])}L${round(b[0])} ${round(b[1])}`;

	/** A polygon through world points. A face on a side keeps one x or y fixed. */
	const face = (corners: readonly World[]) => pathOf(corners.map(([x, y, z]) => iso(x, y, z)));

	/** A flat rectangle at height z. */
	const quad = (x: number, y: number, w: number, d: number, z: number) =>
		face([
			[x, y, z],
			[x + w, y, z],
			[x + w, y + d, z],
			[x, y + d, z],
		]);

	/** The outline of a rounded rectangle at height z. */
	const outline = (x: number, y: number, w: number, d: number, r: number, z: number) =>
		pathOf(rrect(x, y, w, d, r).points.map(([px, py]) => iso(px, py, z)));

	/** A solid box, rounded or not. */
	function slab({ x, y, z, w, d, h, r = 0 }: Box, { frontEdge = true } = {}): Faces {
		const { points, mid, split } = rrect(x, y, w, d, r);
		const front = points.slice(0, split + 1);
		const low = front.map(([px, py]) => iso(px, py, z));
		const high = front.map(([px, py]) => iso(px, py, z + h));
		const uprights = frontEdge ? [0, mid, split] : [0, split];
		return {
			left: pathOf([...low.slice(0, mid + 1), ...high.slice(0, mid + 1).reverse()]),
			right: pathOf([...low.slice(mid), ...high.slice(mid).reverse()]),
			edges:
				pathOf(low, false) +
				uprights
					.map((i) => {
						const [a, b] = [low[i], high[i]];
						return a && b ? seg(a, b) : "";
					})
					.join(""),
			top: pathOf(points.map(([px, py]) => iso(px, py, z + h))),
		};
	}

	/** An upright cylinder centred on (x, y). */
	const cylinder = ({
		x,
		y,
		z,
		radius,
		h,
	}: {
		x: number;
		y: number;
		z: number;
		radius: number;
		h: number;
	}) =>
		slab(
			{ x: x - radius, y: y - radius, z, w: 2 * radius, d: 2 * radius, h, r: radius },
			{ frontEdge: false },
		);

	/**
	 * A box open at the top. Paint `outer`, then the inside clipped to `rim`
	 * (innerRight, innerLeft, floor, innerEdges, then the contents), then `rim`
	 * as a stroke over everything.
	 */
	function openBox({ x, y, z, w, d, h, wall, floor }: Box & { wall: number; floor: number }) {
		const [ix, iy, iw, id] = [x + wall, y + wall, w - 2 * wall, d - 2 * wall];
		const [low, high] = [z + floor, z + h];
		const corner = iso(ix, iy, low);
		return {
			outer: slab({ x, y, z, w, d, h }),
			rim: outline(ix, iy, iw, id, 0, high),
			innerRight: face([
				[ix, iy, high],
				[ix, iy + id, high],
				[ix, iy + id, low],
				[ix, iy, low],
			]),
			innerLeft: face([
				[ix, iy, high],
				[ix + iw, iy, high],
				[ix + iw, iy, low],
				[ix, iy, low],
			]),
			floor: quad(ix, iy, iw, id, low),
			innerEdges:
				seg(corner, iso(ix, iy + id, low)) +
				seg(corner, iso(ix + iw, iy, low)) +
				seg(corner, iso(ix, iy, high)),
			inside: { x: ix, y: iy, z: low, w: iw, d: id, h: high - low },
		};
	}

	const bleed = 0.8;

	/**
	 * A box that rises out of the surface under it. Clip it to `silhouette` and
	 * translate it down by `drop` px to sink it. `base` is drawn outside the clip.
	 */
	function rising(box: Box) {
		const { x, y, z, w, d, h, r = 0 } = box;
		const { points, split } = rrect(x, y, w, d, r);
		const [left, right, near, far] = [x - bleed, x + w + bleed, y + d + bleed, y - bleed];
		const [bottom, top] = [z - bleed, z + h + bleed];
		return {
			...slab(box),
			base: pathOf(
				points.slice(0, split + 1).map(([px, py]) => iso(px, py, z)),
				false,
			),
			silhouette: pathOf([
				iso(left, near, top),
				iso(left, far, top),
				iso(right, far, top),
				iso(right, far, bottom),
				iso(right, near, bottom),
				iso(left, near, bottom),
			]),
			drop: h * scale,
		};
	}

	/**
	 * A circle of radius r around a world point, in a plane: "x" for a face
	 * looking along x, "y" for one looking along y, "z" for a flat circle.
	 */
	function ring(plane: "x" | "y" | "z", [cx, cy, cz]: World, r: number, n = 32) {
		const points = Array.from({ length: n }, (_, k): Point => {
			const angle = (k / n) * 2 * Math.PI;
			const [u, v] = [r * Math.cos(angle), r * Math.sin(angle)];
			if (plane === "x") return iso(cx, cy + u, cz + v);
			if (plane === "y") return iso(cx + u, cy, cz + v);
			return iso(cx + u, cy + v, cz);
		});
		return pathOf(points);
	}

	/** The screen translate, in px, for moving a part by (dx, dy, dz) world units. */
	const shift = (dx = 0, dy = 0, dz = 0) => {
		const [x0, y0] = iso(0, 0, 0);
		const [x1, y1] = iso(dx, dy, dz);
		return { x: round(x1 - x0), y: round(y1 - y0) };
	};

	return { iso, pathOf, seg, face, quad, outline, slab, cylinder, openBox, rising, ring, shift };
}

export type Iso = ReturnType<typeof createIso>;
