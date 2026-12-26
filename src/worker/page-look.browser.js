// Runs in the sandbox's own browser, on the built home page. It only measures;
// page-look.ts decides what the numbers mean. Evaluates to a JSON string.
(async () => {
	const PHOTO_MIN = { w: 200, h: 140 };
	const CELL = 40;
	const status = performance.getEntriesByType("navigation")[0]?.responseStatus ?? 200;
	if (status >= 400 || document.querySelector("vite-error-overlay")) {
		return JSON.stringify({ error: "the page shows a build error" });
	}

	const nameText = (el) => el.textContent.trim().replace(/\s+/g, " ").slice(0, 40);
	/** How wide the page really is, and what sticks out of it. */
	const spill = () => {
		const scrolls = (el) => {
			for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
				if (getComputedStyle(up).overflowX !== "visible") return true;
			}
			return false;
		};
		const wide = [...document.body.querySelectorAll("*")].filter((el) => {
			const r = el.getBoundingClientRect();
			return r.width > 1 && r.height > 1 && r.right > innerWidth + 1 && !scrolls(el);
		});
		return {
			width: innerWidth,
			page: document.documentElement.scrollWidth,
			wide: wide
				.filter((el) => !wide.some((other) => other !== el && el.contains(other)))
				.slice(0, 4)
				.map((el) => {
					const alt = (el.matches("img") ? el : el.querySelector("img"))?.getAttribute("alt");
					return nameText(el) || (alt ? `photo: ${alt.slice(0, 40)}` : el.className || el.tagName);
				}),
		};
	};
	// A second run at phone width only asks what sticks out.
	if (innerWidth < 600) return JSON.stringify({ phone: spill() });

	// Photos below the fold load lazily. Load them all before measuring.
	for (const img of document.images) img.loading = "eager";
	await Promise.race([
		Promise.all([...document.images].map((img) => img.decode().catch(() => {}))),
		new Promise((resolve) => setTimeout(resolve, 6000)),
	]);

	const rectOf = (el) => {
		const r = el.getBoundingClientRect();
		return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height };
	};
	const visible = (el) => {
		const r = el.getBoundingClientRect();
		if (r.width < 2 || r.height < 2) return false;
		const style = getComputedStyle(el);
		return style.visibility !== "hidden" && Number(style.opacity) > 0.05;
	};
	const area = (r) => r.w * r.h;
	const overlap = (a, b) =>
		Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
		Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
	const contains = (r, x, y) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
	const round = (r) => ({
		x: Math.round(r.x),
		y: Math.round(r.y),
		w: Math.round(r.w),
		h: Math.round(r.h),
	});

	// Colour, read through a canvas so every CSS colour format comes back as sRGB.
	const canvas = document.createElement("canvas");
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	const linear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	const oklch = (r8, g8, b8) => {
		const [r, g, b] = [linear(r8 / 255), linear(g8 / 255), linear(b8 / 255)];
		const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
		const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
		const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
		const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
		const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
		return {
			l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
			c: Math.hypot(A, B),
			h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360,
		};
	};
	const hex = (r, g, b) =>
		`#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
	/**
	 * A photo's colour as a section can be painted with it: the same hue, strong
	 * enough to count as colour and dark enough for light text. Yellows turn to
	 * mud when they are darkened, so those stay bright and take dark text.
	 */
	const paint = (r8, g8, b8) => {
		const from = oklch(r8, g8, b8);
		const yellow = from.h >= 62 && from.h <= 112;
		const l = yellow ? 0.8 : Math.min(Math.max(from.l, 0.36), 0.5);
		const [cos, sin] = [Math.cos((from.h * Math.PI) / 180), Math.sin((from.h * Math.PI) / 180)];
		for (let c = Math.max(from.c, 0.11); ; c -= 0.005) {
			const [A, B] = [c * cos, c * sin];
			const x = (l + 0.3963377774 * A + 0.2158037573 * B) ** 3;
			const y = (l - 0.1055613458 * A - 0.0638541728 * B) ** 3;
			const z = (l - 0.0894841775 * A - 1.291485548 * B) ** 3;
			const rgb = [
				4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
				-1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
				-0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
			];
			if (c > 0.085 && rgb.some((v) => v < 0 || v > 1)) continue;
			const value = hex(
				...rgb.map((v) => {
					const clipped = Math.min(Math.max(v, 0), 1);
					return (
						255 * (clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * clipped ** (1 / 2.4) - 0.055)
					);
				}),
			);
			return yellow ? `${value} with dark text` : value;
		}
	};
	const colours = new Map();
	const colourOf = (css) => {
		if (colours.has(css)) return colours.get(css);
		canvas.width = canvas.height = 1;
		ctx.clearRect(0, 0, 1, 1);
		ctx.fillStyle = css;
		ctx.fillRect(0, 0, 1, 1);
		const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
		const colour = { ...oklch(r, g, b), alpha: a / 255, hex: hex(r, g, b) };
		colours.set(css, colour);
		return colour;
	};

	const all = [...document.body.querySelectorAll("*")]
		.filter((el) => !el.closest("svg, script, style, template, noscript") || el.tagName === "svg")
		.slice(0, 4000);

	// Photos: <img> and CSS backgrounds big enough to be seen as one.
	const photoKey = (src) => {
		try {
			let url = new URL(src, location.href);
			const inner = url.searchParams.get("href") ?? url.searchParams.get("url");
			if (inner) url = new URL(inner, location.href);
			return url.pathname;
		} catch {
			return src;
		}
	};
	const photos = [];
	for (const el of all) {
		const isImage = el.tagName === "IMG";
		const background = isImage
			? null
			: /url\(["']?([^"')]+)/.exec(getComputedStyle(el).backgroundImage);
		const src = isImage ? el.currentSrc || el.src : background?.[1];
		if (!src || /^data:image\/svg|\.svg(?:$|\?)/i.test(src)) continue;
		if (!visible(el)) continue;
		// A cropped image is as big as the frame that clips it.
		let r = rectOf(el);
		const frame = el.parentElement;
		if (isImage && frame && getComputedStyle(frame).overflow !== "visible") {
			const f = rectOf(frame);
			if (area(f) < area(r)) r = f;
		}
		if (r.w < PHOTO_MIN.w || r.h < PHOTO_MIN.h) continue;
		photos.push({ el, r, key: photoKey(src), natural: isImage ? el.naturalWidth : 0 });
	}

	// Colours to paint with, from the strongest in the photos, and how much of their colour is green.
	const bins = Array.from({ length: 12 }, () => ({ n: 0, r: 0, g: 0, b: 0, c: 0 }));
	let chromatic = 0;
	let green = 0;
	for (const { el } of photos) {
		if (el.tagName !== "IMG" || !el.naturalWidth) continue;
		try {
			canvas.width = canvas.height = 32;
			ctx.drawImage(el, 0, 0, 32, 32);
			const { data } = ctx.getImageData(0, 0, 32, 32);
			for (let i = 0; i < data.length; i += 4) {
				const colour = oklch(data[i], data[i + 1], data[i + 2]);
				if (colour.c < 0.05) continue;
				chromatic++;
				if (colour.h >= 110 && colour.h <= 175) green++;
				const bin = bins[Math.floor(colour.h / 30) % 12];
				bin.n++;
				bin.c += colour.c;
				bin.r += data[i];
				bin.g += data[i + 1];
				bin.b += data[i + 2];
			}
		} catch {
			// A photo from another origin cannot be read; its colours are left out.
		}
	}
	const photoColours = bins
		.filter((bin) => bin.n >= 20)
		.sort((a, b) => b.c - a.c)
		.slice(0, 3)
		.map((bin) => paint(bin.r / bin.n, bin.g / bin.n, bin.b / bin.n));

	// Sections: the blocks a visitor scrolls through, whatever wraps them.
	const skipped = /^(?:SCRIPT|STYLE|TEMPLATE|NOSCRIPT|NAV|DIALOG)$/;
	const floating = (el) => /^(?:absolute|fixed)$/.test(getComputedStyle(el).position);
	const main = document.querySelector("main") ?? document.body;
	const blocks = [];
	const collect = (el, depth) => {
		const children = [...el.children].filter(
			(child) =>
				!skipped.test(child.tagName) && visible(child) && !floating(child) && rectOf(child).h >= 60,
		);
		for (const child of children) {
			const nested = [...child.querySelectorAll("section")].filter(visible).length;
			const wrapper = child.tagName !== "SECTION" && nested >= 2;
			if (depth < 5 && (wrapper || (children.length === 1 && child.children.length > 1))) {
				collect(child, depth + 1);
			} else if (main !== document.body || !/^(?:HEADER|FOOTER)$/.test(child.tagName)) {
				blocks.push(child);
			}
		}
	};
	collect(main, 0);

	// Layout: which kinds of content sit side by side, row by row.
	const photoShare = (r) =>
		area(r) ? photos.reduce((sum, photo) => sum + overlap(photo.r, r), 0) / area(r) : 0;
	const kindOf = (el) => {
		const share = photoShare(rectOf(el));
		if (share >= 0.5) return "photo";
		const svgs = el.matches("svg") ? [el] : [...el.querySelectorAll("svg")];
		if (svgs.some((svg) => area(rectOf(svg)) >= 0.5 * area(rectOf(el)))) return "drawing";
		if (el.matches("figure") || el.querySelector("figure")) return "figure";
		if (el.querySelectorAll("input, select, textarea").length >= 2) return "form";
		if (el.matches("h1, h2") || el.querySelector("h1, h2")) return "heading";
		return share >= 0.2 ? "photo card" : "text";
	};
	const contentOf = (el) =>
		// A drawing is one thing, however many shapes it has.
		[...(el.matches("svg") ? [] : el.children)].filter((child) => {
			if (skipped.test(child.tagName) || !visible(child) || floating(child)) return false;
			const r = rectOf(child);
			return r.w >= 24 && r.h >= 10;
		});
	const layoutOf = (el, depth = 0) => {
		let box = el;
		let children = contentOf(box);
		for (let i = 0; i < 8 && children.length === 1 && children[0].children.length; i++) {
			box = children[0];
			children = contentOf(box);
		}
		if (children.length < 2) return [kindOf(box)];
		const rows = [];
		for (const child of children.sort((a, b) => rectOf(a).y - rectOf(b).y)) {
			const r = rectOf(child);
			const row = rows.at(-1);
			const shared = row ? Math.min(row.bottom, r.y + r.h) - Math.max(row.top, r.y) : 0;
			if (row && shared > 0.4 * Math.min(row.bottom - row.top, r.h)) {
				row.items.push(child);
				row.bottom = Math.max(row.bottom, r.y + r.h);
			} else {
				rows.push({ top: r.y, bottom: r.y + r.h, items: [child] });
			}
		}
		const out = [];
		for (const { items } of rows) {
			let row;
			if (items.length === 1) {
				const inner = depth < 2 ? layoutOf(items[0], depth + 1) : [kindOf(items[0])];
				const columns = inner.filter((part) => /[|×]/.test(part));
				row = columns.length ? columns : [kindOf(items[0])];
			} else {
				const kinds = items.map(kindOf);
				const same = kinds.every((kind) => kind === kinds[0]);
				row = [
					same && items.length > 2
						? `${items.length > 4 ? "many" : items.length} × ${kinds[0]}`
						: kinds.sort((a, b) => (b === "heading") - (a === "heading")).join(" | "),
				];
			}
			for (const part of row) if (part !== out.at(-1)) out.push(part);
		}
		return out.slice(0, 4);
	};
	const headingOf = (el) =>
		(el.querySelector("h1, h2, h3")?.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 48);
	const sections = blocks.slice(0, 40).map((el) => {
		const r = rectOf(el);
		return {
			name: headingOf(el),
			layout: layoutOf(el).join(" / "),
			photos: photos.filter((photo) => el.contains(photo.el)).length,
			photoShare: Math.round(photoShare(r) * 100) / 100,
			...round(r),
		};
	});

	// Paint order is close to document order: fill a coarse grid with what covers each cell.
	const height = document.documentElement.scrollHeight;
	const columns = Math.ceil(innerWidth / CELL);
	const rows = Math.min(400, Math.ceil(height / CELL));
	const base = colourOf(getComputedStyle(document.body).backgroundColor);
	const grid = new Array(columns * rows).fill(base.alpha > 0.5 ? base : colourOf("#fff"));
	const photoAt = new Map(photos.map((photo) => [photo.el, photo.r]));
	for (const el of all) {
		const photo = photoAt.get(el);
		const fill = photo ? "photo" : colourOf(getComputedStyle(el).backgroundColor);
		if (!photo && fill.alpha <= 0.5) continue;
		if (!visible(el)) continue;
		const r = photo ?? rectOf(el);
		if (area(r) < CELL * CELL) continue;
		for (
			let y = Math.max(0, Math.round(r.y / CELL));
			y < Math.min(rows, Math.round((r.y + r.h) / CELL));
			y++
		) {
			for (
				let x = Math.max(0, Math.round(r.x / CELL));
				x < Math.min(columns, Math.round((r.x + r.w) / CELL));
				x++
			) {
				grid[y * columns + x] = fill;
			}
		}
	}
	const share = (test) => Math.round((grid.filter(test).length / grid.length) * 1000) / 1000;
	// The colours that cover real areas, and how much of the page outside its photos is deep or strong.
	const painted = grid.filter((cell) => cell !== "photo");
	const covers = new Map();
	for (const cell of painted) covers.set(cell.hex, (covers.get(cell.hex) ?? 0) + 1);
	const grounds = [...new Map(painted.map((cell) => [cell.hex, cell])).values()]
		.map(({ hex, l, c, h }) => ({ hex, l, c, h, share: covers.get(hex) / grid.length }))
		.filter((ground) => ground.share >= 0.03)
		.sort((a, b) => b.share - a.share)
		.slice(0, 8);
	const deep = painted.filter((cell) => cell.l < 0.42 || (cell.c >= 0.08 && cell.l < 0.72));
	const probe = document.createElement("i");
	probe.style.color = "var(--site-brand, transparent)";
	document.body.append(probe);
	const brand = colourOf(getComputedStyle(probe).color);
	probe.remove();

	// Text set on a photo, and whether a panel or scrim sits between them.
	const backs = (style, alpha) =>
		style.backgroundImage.includes("gradient") || colourOf(style.backgroundColor).alpha >= alpha;
	const onPhoto = [];
	const texts = all.filter((el) =>
		[...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim().length > 1),
	);
	for (const el of texts) {
		if (!visible(el)) continue;
		const r = rectOf(el);
		const [x, y] = [r.x + r.w / 2, r.y + r.h / 2];
		const photo = photos.find((p) => p.el !== el && contains(p.r, x, y));
		if (!photo) continue;
		let backed = false;
		let up = el;
		for (; up && !up.contains(photo.el); up = up.parentElement) {
			if (backs(getComputedStyle(up), 0.6)) backed = true;
		}
		for (const layer of up ? up.querySelectorAll("*") : []) {
			if (backed) break;
			const covers = contains(rectOf(layer), x, y);
			if (!covers || layer.contains(el)) continue;
			backed =
				(layer !== photo.el && !layer.contains(photo.el) && backs(getComputedStyle(layer), 0.3)) ||
				["::before", "::after"].some((pseudo) => {
					const style = getComputedStyle(layer, pseudo);
					return style.content !== "none" && backs(style, 0.3);
				});
		}
		if (!backed) onPhoto.push(el.textContent.trim().replace(/\s+/g, " ").slice(0, 40));
	}

	// Three or more matching photos in a row whose cards lead nowhere.
	let cardRow = 0;
	for (const photo of photos) {
		const row = photos.filter(
			(p) =>
				Math.abs(p.r.y - photo.r.y) < 6 &&
				Math.abs(p.r.w - photo.r.w) < 6 &&
				Math.abs(p.r.h - photo.r.h) < 6,
		);
		const isCard = ({ el }) => {
			const card = el.closest("li, article") ?? el.parentElement?.parentElement;
			return (
				Boolean(card?.querySelector("h3, h4, strong")) &&
				!el.closest("a") &&
				!card.querySelector("a[href]")
			);
		};
		if (row.length >= 3 && row.every(isCard)) cardRow = Math.max(cardRow, row.length);
	}

	const figures = [...document.querySelectorAll("main figure, main [data-product-view]")].filter(
		(el) =>
			visible(el) && rectOf(el).w >= 300 && rectOf(el).h >= 180 && photoShare(rectOf(el)) < 0.5,
	).length;
	const px = (el) => parseFloat(getComputedStyle(el).fontSize);

	// The opening: what the first screen shows, and whether its headline stands beside a picture.
	const FOLD = 900;
	const h1El = [...document.querySelectorAll("h1")].find(visible);
	let h1 = null;
	if (h1El) {
		// The lettering itself, not the box around it.
		const range = document.createRange();
		range.selectNodeContents(h1El);
		const r = range.getBoundingClientRect();
		const largest = Math.max(px(h1El), ...[...h1El.querySelectorAll("*")].filter(visible).map(px));
		h1 = { ...round({ x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }) };
		h1.size = Math.round(largest);
	}
	const onFirstScreen = (r) => r.y < FOLD - 60;
	const drawings = [...main.querySelectorAll("svg, figure, [data-product-view]")]
		.filter((el) => visible(el) && !el.parentElement.closest("svg, figure, [data-product-view]"))
		.map((el) => ({
			kind: el.tagName === "svg" || el.querySelector("svg") ? "drawing" : "figure",
			r: rectOf(el),
			shapes: el.querySelectorAll(
				el.tagName === "svg" || el.querySelector("svg")
					? "path, circle, ellipse, rect, line, polyline, polygon, use"
					: "*",
			).length,
		}))
		.filter(({ r }) => r.w >= 300 && r.h >= 180 && photoShare(r) < 0.5 && onFirstScreen(r));
	const openingPhotos = photos.filter((photo) => onFirstScreen(photo.r));
	const shown = [
		...openingPhotos.map(({ r }) => ({ kind: "photo", r })),
		...drawings.map(({ kind, r }) => ({ kind, r })),
	].sort((a, b) => area(b.r) - area(a.r));
	const beside = Boolean(
		h1 &&
		shown.some(({ r }) => {
			const apart = h1.x + h1.w <= r.x + 8 || r.x + r.w <= h1.x + 8;
			const shared = Math.min(h1.y + h1.h, r.y + r.h) - Math.max(h1.y, r.y);
			return apart && shared > 0.4 * Math.min(h1.h, r.h);
		}),
	);
	const rowTops = [];
	for (const el of texts) {
		if (!main.contains(el) || el.closest("h1, h2, a[class*='btn'], button") || !visible(el))
			continue;
		const r = rectOf(el);
		if (px(el) < 26 || r.y + r.h > FOLD + 20) continue;
		if (!rowTops.some((top) => Math.abs(top - r.y) < 20)) rowTops.push(r.y);
	}
	const sizes = [];
	for (const { r } of openingPhotos) {
		const same = sizes.some(
			(s) => Math.abs(s.w - r.w) < 0.12 * s.w && Math.abs(s.h - r.h) < 0.12 * s.h,
		);
		if (!same) sizes.push(r);
	}
	const drawing = drawings.sort((a, b) => area(b.r) - area(a.r))[0];
	const opening = {
		h1,
		lead: shown[0] ? { kind: shown[0].kind, ...round(shown[0].r) } : null,
		beside,
		photos: openingPhotos.length,
		photoSizes: sizes.length,
		rows: rowTops.length,
		drawing: drawing ? { ...round(drawing.r), shapes: drawing.shapes } : null,
	};
	const signature = [...document.querySelectorAll("[data-signature]")]
		.filter(visible)
		.map((el) => ({
			label: (el.getAttribute("data-signature") ?? "").trim().slice(0, 120),
			section: blocks.findIndex((block) => block.contains(el) || el.contains(block)),
			// What carries it: its largest text besides the headings, or a drawing.
			text: Math.round(
				Math.max(
					0,
					...texts.filter((t) => el.contains(t) && !t.closest("h1, h2") && visible(t)).map(px),
				),
			),
			drawing: [...el.querySelectorAll("svg, figure, canvas")].some((drawing) => {
				const r = rectOf(drawing);
				return r.w >= 300 && r.h >= 180 && photoShare(r) < 0.5;
			}),
			cells: Math.max(
				0,
				...[...el.querySelectorAll("table")]
					.filter(visible)
					.map((table) => table.querySelectorAll("td, th").length),
			),
			...round(rectOf(el)),
		}));

	// Craft: labels over headings, text touching headings, broken edges, holes in grids.
	const seen = texts.filter(visible);
	const labels = [];
	const tight = [];
	for (const heading of [...main.querySelectorAll("h1, h2")].filter(visible)) {
		const h = rectOf(heading);
		const outside = seen.filter((t) => !heading.contains(t) && !t.contains(heading));
		const label = outside.find((t) => {
			const r = rectOf(t);
			const gap = h.y - (r.y + r.h);
			return gap > -4 && gap < 48 && Math.abs(r.x - h.x) < 5 && px(t) <= 16 && r.h < 40;
		});
		if (label) labels.push(label.textContent.trim().replace(/\s+/g, " ").slice(0, 40));
		const below = outside
			.map(rectOf)
			.filter((r) => r.y >= h.y + h.h - 6 && r.x < h.x + h.w && r.x + r.w > h.x)
			.sort((a, b) => a.y - b.y)[0];
		if (below && below.y - (h.y + h.h) < 8) {
			tight.push(heading.textContent.trim().replace(/\s+/g, " ").slice(0, 40));
		}
	}

	// The left edge each section starts on. Centred sections and edge-to-edge media have none.
	const starts = blocks.slice(0, 40).map((block) => {
		const inside = seen.filter((t) => block.contains(t));
		const centred = inside.some(
			(t) => t.matches("h1, h2") && getComputedStyle(t).textAlign === "center",
		);
		const edges = [
			...inside.map(rectOf),
			...photos.filter((photo) => block.contains(photo.el)).map((photo) => photo.r),
		].map((r) => r.x);
		const start = Math.min(...edges);
		return centred || !edges.length || start < 4 ? null : Math.round(start);
	});
	const counts = new Map();
	for (const start of starts) {
		if (start !== null) counts.set(start, (counts.get(start) ?? 0) + 1);
	}
	const [edge, uses] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
	const offEdge =
		uses >= 2
			? starts.flatMap((start, index) =>
					start !== null && Math.abs(start - edge) > 12 ? [{ section: index, start }] : [],
				)
			: [];

	const holes = [];
	for (const el of all) {
		if (!main.contains(el) || !/grid|flex/.test(getComputedStyle(el).display)) continue;
		const items = [...el.children]
			.filter((child) => visible(child) && !floating(child))
			.map(rectOf);
		if (items.length < 3) continue;
		const lines = [];
		for (const r of items.sort((a, b) => a.y - b.y)) {
			const line = lines.at(-1);
			if (line && Math.abs(line.y - r.y) < 12) {
				line.right = Math.max(line.right, r.x + r.w);
				line.h = Math.max(line.h, r.h);
			} else lines.push({ y: r.y, right: r.x + r.w, h: r.h });
		}
		const box = rectOf(el);
		const right = Math.max(...lines.map((line) => line.right));
		const hole =
			lines.length > 1 && lines.find((l) => l.h >= 160 && right - l.right >= 0.3 * box.w);
		if (hole)
			holes.push({
				section: blocks.findIndex((b) => b.contains(el)),
				empty: Math.round(right - hole.right),
			});
	}

	return JSON.stringify({
		width: innerWidth,
		height,
		desktop: spill(),
		direction: (document.querySelector("[data-direction]")?.getAttribute("data-direction") ?? "")
			.trim()
			.toLowerCase()
			.slice(0, 40),
		opening,
		sections,
		photos: photos.slice(0, 40).map((photo) => ({
			key: photo.key,
			section: blocks.findIndex((block) => block.contains(photo.el)),
			soft: photo.natural > 0 && photo.natural < photo.r.w * 0.8,
			...round(photo.r),
		})),
		onPhoto: onPhoto.slice(0, 6),
		cardRow,
		figures,
		signature,
		craft: { labels, tight, edge, offEdge, holes: holes.slice(0, 4) },
		colour: {
			strong: share((cell) => cell !== "photo" && cell.c >= 0.08),
			photo: share((cell) => cell === "photo"),
			deep: painted.length ? Math.round((deep.length / painted.length) * 100) / 100 : 0,
			grounds,
			ground: base.alpha > 0.5 ? base.hex : "#ffffff",
			brand: brand.alpha > 0 ? { hex: brand.hex, l: brand.l, c: brand.c, h: brand.h } : null,
			photos: photoColours,
			photoGreen: chromatic ? Math.round((green / chromatic) * 100) / 100 : 0,
		},
	});
})();
