import { describesPage, type Direction } from "./directions.js";
import script from "./page-look.browser.js?raw";

/**
 * The design check in design-check.ts reads source, so it can only take things
 * away. This one measures the built home page in the sandbox's browser and asks
 * for what makes a page worth looking at: pictures, layouts that change, colour,
 * and one section that belongs to this site alone. It runs on a site's first
 * build only: a later request to remove a photo is the user's to make.
 */
interface PageSpill {
	width: number;
	page: number;
	wide: string[];
}

export interface PageLook {
	width: number;
	height: number;
	/** The direction the page says it follows, or an empty string. */
	direction: string;
	/** What the first screen shows. */
	opening: {
		/** The headline's lettering, with its largest type size. */
		h1: { x: number; y: number; w: number; h: number; size: number } | null;
		/** The largest picture. */
		lead: { kind: string; x: number; y: number; w: number; h: number } | null;
		/** Whether the headline stands beside a picture. */
		beside: boolean;
		photos: number;
		photoSizes: number;
		/** Rows of text at 26px or more, headings left out. */
		rows: number;
		drawing: { x: number; y: number; w: number; h: number; shapes: number } | null;
	};
	/** The page's blocks in order. `layout` names what sits side by side, row by row. */
	sections: Array<{
		name: string;
		layout: string;
		photos: number;
		photoShare: number;
		x: number;
		y: number;
		w: number;
		h: number;
	}>;
	photos: Array<{
		key: string;
		section: number;
		soft: boolean;
		x: number;
		y: number;
		w: number;
		h: number;
	}>;
	/** Text set on a photo with nothing between them. */
	onPhoto: string[];
	/** The longest row of matching photo cards that link nowhere. */
	cardRow: number;
	/** Product views: `<figure>`s drawn in HTML. */
	figures: number;
	/** Sections marked as the site's own. `text` is the largest text besides their headings, in px. */
	signature: Array<{
		label: string;
		section: number;
		text: number;
		drawing: boolean;
		/** Cells in its largest table. */
		cells: number;
		x: number;
		y: number;
		w: number;
		h: number;
	}>;
	/** At desktop and phone width: how wide the page really is, and what sticks out. */
	desktop?: PageSpill;
	phone?: PageSpill;
	craft: {
		/** Small text sitting straight above an h1 or h2. */
		labels: string[];
		/** Headings whose next line of text touches them. */
		tight: string[];
		/** The left edge most sections start on, and the sections that start elsewhere. */
		edge: number;
		offEdge: Array<{ section: number; start: number }>;
		/** Grid rows that stop well short of the grid's right side. */
		holes: Array<{ section: number; empty: number }>;
	};
	colour: {
		/** Shares of the page covered by strong colour and by photos, 0 to 1. */
		strong: number;
		photo: number;
		/** How much of the page outside its photos is deep or strong, 0 to 1. */
		deep: number;
		/** The colours that cover real areas, largest first. */
		grounds: Array<{ hex: string; l: number; c: number; h: number; share: number }>;
		ground: string;
		brand: { hex: string; l: number; c: number; h: number } | null;
		/** Colours to paint with, from the photos' strongest, and how much of the photos' colour is green. */
		photos: string[];
		photoGreen: number;
	};
}

export interface PageLookContext {
	/** What the user wrote. Its words win over these rules. */
	brief: string;
	/** Whether photos can be had: a search that works, or images the user gave. */
	photosAvailable: boolean;
	/** The directions this project drew. */
	directions: readonly Direction[];
}

/** A healthy load takes 3 to 8 seconds, browser start included. */
const FIRST_LOAD_SECONDS = 15;
const RETRY_LOAD_SECONDS = 25;

const NO_PHOTOS =
	/\b(?:no|without|avoid|skip)\s+(?:any\s+|stock\s+)?(?:photo(?:s|graphs?|graphy)?|images?|pictures?|imagery)\b|\b(?:text|type)[- ]only\b|\btypographic\b/i;
const DIGITAL_PRODUCT =
	/\b(?:apps?|software|saas|web ?app|api|sdk|cli|dashboard|browser extension|plugin|developer tool|open[- ]source)\b/i;
const GREEN =
	/\b(?:green|sage|olive|forest|moss|emerald|mint|teal|jade|pine)\b|#[0-9a-f]{6}\b|\bbrand colou?rs?\b/i;

/** Whether a site for this brief is built on photographs. */
export const wantsPhotographs = (brief: string) =>
	!DIGITAL_PRODUCT.test(brief) && !NO_PHOTOS.test(brief);

/** What a page needs when it follows none of the drawn directions. */
const HOUSE_NEEDS: Direction["needs"] = {
	photos: 3,
	largePhoto: true,
	ownSection: true,
	colour: true,
};

/** Problems with how the page looks, each with what to change. Empty when it passes. */
export function checkPageLook(look: PageLook, context: PageLookContext): string[] {
	const problems: string[] = [];
	const { sections, photos, colour } = look;
	const distinct = new Set(photos.map((photo) => photo.key));
	const nameOf = (index: number) => {
		const name = sections[index]?.name;
		return name ? `"${name}"` : `section ${index + 1}`;
	};

	// Direction: the page follows one it was given, and never opens the usual way.
	const { directions } = context;
	const chosen = directions.find(({ id }) => id === look.direction);
	const needs = chosen?.needs ?? HOUSE_NEEDS;
	const own = look.direction === "own" && describesPage(context.brief);
	if (directions.length && !chosen && !own) {
		const [first, second] = directions.map(({ id }) => id);
		problems.push(
			`[direction] ${look.direction ? `"${look.direction}" is not this site's direction` : "Nothing on the page names its direction"}. Build it as "${first}"${second ? `, or as "${second}" when the brief rules that out,` : ""} and write data-direction="${first}" on <main>.`,
		);
	}
	for (const missing of chosen?.missing(look) ?? []) {
		problems.push(`[direction] The page is not yet "${look.direction}". ${missing}`);
	}
	if (look.opening.beside && !chosen?.beside && !own) {
		problems.push(
			`[direction] The headline stands beside a picture, the opening generated sites share. ${chosen ? `Open the page the way "${chosen.id}" describes.` : "Set it above or below the picture, let the picture run edge to edge, or open on type alone."}`,
		);
	}
	// Two sections may put their heading beside something. An opening that is allowed to doesn't count.
	const besides = [...sections.entries()].filter(
		([index, { layout }]) => /heading \| /.test(layout) && !(index === 0 && chosen?.beside),
	);
	if (besides.length > 2) {
		problems.push(
			`[layout] ${besides.length} of ${sections.length} sections put their heading beside something (${besides.map(([index]) => nameOf(index)).join(", ")}). Keep two at most, whatever stands beside it. Set the others above something as wide as the page, such as a photo with a caption, a table, a row of columns or one big sentence, or drop the heading.`,
		);
	}

	// Pictures: enough of them, one large, none twice, none soft.
	const product = DIGITAL_PRODUCT.test(context.brief);
	const wantsPhotos = context.photosAvailable && !NO_PHOTOS.test(context.brief);
	if (product && look.figures < 2 && distinct.size < 3) {
		problems.push(
			`[pictures] The page shows the product ${look.figures} time(s). Show it at least twice, each as a different moment of using it, drawn in HTML and CSS with believable content from the brief inside a <figure> at least 300px wide. A screen someone would recognise beats a sentence about a feature.`,
		);
	} else if (!product && wantsPhotos) {
		const places = new Set(photos.map((photo) => photo.section));
		// A direction with small photographs may gather them in one place.
		const spread = needs.largePhoto && places.size < 2 && distinct.size <= needs.photos;
		if (distinct.size < needs.photos || spread) {
			problems.push(
				`[pictures] The home page shows ${distinct.size} different photo(s) in ${places.size} section(s). Show at least ${needs.photos}${needs.largePhoto ? " in 2 or more sections" : ""}. Search one subject per query (the place, the work, hands, a material, a close-up), upload each with the \`shape\` its frame needs, and store them in image fields.`,
			);
		}
		if (
			needs.largePhoto &&
			distinct.size > 0 &&
			!photos.some((photo) => photo.w * photo.h >= 0.26 * look.width * 900 && photo.h >= 380)
		) {
			problems.push(
				`[pictures] No photo is large. Give the best one a frame at least half the page wide and 480px tall, or let it run edge to edge, uploaded with shape "wide" or "landscape".`,
			);
		}
	}
	const repeated = [...distinct].filter((key) => photos.filter((p) => p.key === key).length > 1);
	if (repeated.length) {
		const at = photos.filter((photo) => photo.key === repeated[0]).map((p) => nameOf(p.section));
		problems.push(
			`[pictures] ${repeated.length} photo(s) appear twice on the home page (${[...new Set(at)].join(" and ")}). Use a different photo in one of the places.`,
		);
	}
	const soft = photos.filter((photo) => photo.soft);
	if (soft.length) {
		problems.push(
			`[pictures] ${soft.length} photo(s) are smaller than their frame and look soft (${[...new Set(soft.map((p) => nameOf(p.section)))].join(", ")}). Upload them again from search_unsplash with shape "wide" or "landscape", or make the frame smaller.`,
		);
	}
	if (look.onPhoto.length) {
		problems.push(
			`[pictures] Text sits straight on a photo (${look.onPhoto.map((text) => `"${text}"`).join(", ")}). Put it beside or below the photo, or on a solid panel.`,
		);
	}
	if (look.cardRow >= 3) {
		problems.push(
			`[pictures] ${look.cardRow} matching photo cards sit in a row and link nowhere. Make one photo large and set the rest as text, or vary the crops and sizes.`,
		);
	}

	// Layout: no shape used more than twice, or a third of a long page. Headings beside something
	// are counted above.
	const groups = new Map<string, number[]>();
	for (const [index, { layout }] of sections.entries()) {
		if (!/[|×]/.test(layout) || /heading \| /.test(layout)) continue;
		groups.set(layout, [...(groups.get(layout) ?? []), index]);
	}
	for (const [layout, used] of groups) {
		if (used.length <= Math.max(2, Math.floor(sections.length / 3))) continue;
		problems.push(
			`[layout] ${used.length} of ${sections.length} sections share one layout, ${layout} (${used.map(nameOf).join(", ")}). Keep two at most. Rebuild the others in a shape that suits their content: a photo edge to edge with a caption under it, one list set large across the full width, a tall photo beside two short blocks, a table, or one big sentence.`,
		);
	}

	// One section nobody else's site would have.
	const mark = look.signature.find(
		({ label, w, h }) => label.length >= 12 && w >= 0.6 * look.width && h >= 320,
	);
	if (!mark && needs.ownSection) {
		problems.push(
			`[idea] No section is this site's own. Choose the one thing only this subject could show and build it as a wide section, at least 320px tall, whose layout no other section uses. Mark its element with data-signature="what it is". Build it from the subject's real content, as a climbing gym would draw its wall with this week's routes on it, or a potter would show the kiln log.`,
		);
	} else if (mark && mark.section >= 0 && needs.ownSection) {
		const { layout } = sections[mark.section]!;
		// Scale sets a section apart whatever its layout. A drawing or table still needs a shape of its own.
		const scaled = mark.text >= 40;
		if (!scaled && !mark.drawing && mark.cells < 12) {
			problems.push(
				`[idea] The section marked data-signature ("${mark.label}") is an ordinary list on a background: its largest text besides the heading is ${mark.text}px, and it has no drawing or full table. Draw it in SVG or HTML at least 300px wide, set it out as a real table with three or more columns, or let scale carry it, with the names, times, prices or steps at 40px or more across the full width.`,
			);
		}
		const twins = sections.filter((section) => section.layout === layout).length - 1;
		if (!scaled && (twins > 0 || layout === "heading | text")) {
			problems.push(
				`[idea] The section marked data-signature ("${mark.label}") is laid out like an ordinary one (${layout}). Give it a shape no other section has: scale, a photo or drawing, or strong colour should carry it.`,
			);
		}
	}

	for (const spill of [look.desktop, look.phone]) {
		if (!spill || spill.page <= spill.width + 1) continue;
		const { width, page, wide } = spill;
		problems.push(
			`[width] At ${width}px wide the page is ${page}px and scrolls sideways${wide.length ? ` (${wide.map((name) => `"${name}"`).join(", ")})` : ""}. ${width < 600 ? "Stack rows below 640px, let large text shrink with clamp() and a vw term, and never fix both a height and an aspect ratio on a frame." : "Size edge-to-edge media with a grid column that reaches the page edge, not a negative margin or a width past 100%."}`,
		);
	}

	// Craft a visitor feels without naming.
	const { labels, tight, edge, holes } = look.craft;
	// A direction's opening may run wider than the page inset, as a poster's lettering does.
	const offEdge = look.craft.offEdge.filter(({ section }) => !(chosen && section === 0));
	if (labels.length > 1) {
		problems.push(
			`[chrome] ${labels.length} headings have a small label above them (${labels.map((label) => `"${label}"`).join(", ")}). Restyling the label doesn't help: delete all but one, and let the headings stand alone.`,
		);
	}
	if (tight.length) {
		problems.push(
			`[craft] Text touches the heading above it (${tight.map((name) => `"${name}"`).join(", ")}). Leave 12 to 24px between a heading and its text.`,
		);
	}
	if (offEdge.length) {
		problems.push(
			`[craft] ${offEdge.map(({ section, start }) => `${nameOf(section)} starts at ${start}px`).join(", ")}, but the other sections start at ${edge}px. Line them up: use page-inset, or for a half-width panel pad its left side by max(var(--page-gutter), (100% * 2 - var(--page-max)) / 2 + var(--page-gutter)).`,
		);
	}
	for (const { section, empty } of holes) {
		problems.push(
			`[craft] A row in ${nameOf(section)} stops ${empty}px short and leaves a hole. Let its last item span the rest of the row, or change the first row so every row fills.`,
		);
	}

	// Colour: a page needs some, from a painted section or from its photos.
	const { brand } = colour;
	if (colour.strong < 0.04 && colour.deep < 0.3 && colour.photo < (needs.colour ? 0.35 : 0.2)) {
		const muted = brand !== null && brand.c >= 0.03 && brand.c < 0.08;
		problems.push(
			`[colour] Strong colour covers ${Math.round(colour.strong * 100)}% of the page and photos ${Math.round(colour.photo * 100)}%, so it reads as pale.${muted ? ` --site-brand (${brand.hex}) is too muted to count.` : ""} Fill one whole section with a full-strength colour${colour.photos.length ? ` from the photos: use one of ${colour.photos.join(", ")} as it is` : ""}, not a tint, with its text at 4.5:1.`,
		);
	}
	const greenBrand = brand !== null && brand.c >= 0.02 && brand.h >= 125 && brand.h <= 190;
	if (greenBrand && colour.photoGreen < 0.3 && !GREEN.test(context.brief)) {
		problems.push(
			`[colour] --site-brand (${brand.hex}) is the green you fall back to; neither the brief nor the photos are green. Take it from the subject${colour.photos.length ? `; from the photos, one of ${colour.photos.join(", ")} works as it is` : ""}, and retint --site-canvas, --site-surface and --site-ink to match.`,
		);
	}
	return problems;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

/** The measurement in the browser command's output, or why there is none. */
export function parsePageLook(output: string): PageLook | { error: string } {
	// The browser tool prints each run's string result as JSON: the page, then the phone.
	const merged: Record<string, unknown> = {};
	for (const line of output.split("\n").filter((text) => /^["{]/.test(text))) {
		try {
			let value: unknown = JSON.parse(line);
			if (typeof value === "string") value = JSON.parse(value);
			if (isObject(value)) Object.assign(merged, value);
		} catch {
			// Not a result. Without one, the output is reported below.
		}
	}
	if (typeof merged.error === "string") return { error: merged.error };
	if (Array.isArray(merged.sections) && isObject(merged.colour)) {
		return merged as unknown as PageLook;
	}
	return { error: output.trim().slice(-200) || "the browser returned nothing" };
}

/**
 * Measure the dev server's home page from inside the container, in a browser
 * session of its own: once at desktop width and once at phone width. A failed
 * phone run leaves the desktop measurement standing. A page load now and then
 * never finishes while the dev server is rebuilding; a second session loads the
 * same page in seconds, so a stuck one is dropped early and tried once more.
 */
export function pageLookCommand(session: string): string {
	return (
		"export AGENT_BROWSER_ARGS=--disable-dev-shm-usage; " +
		`look=$(mktemp); trap 'timeout 5 agent-browser --session "$session" close >/dev/null 2>&1; rm -f "$look"' EXIT; ` +
		`cat > "$look" <<'PAGE_LOOK'\n${script}\nPAGE_LOOK\n` +
		`browser() { timeout "$1" agent-browser --session "$session" "\${@:2}"; }; ` +
		`measure() { session=$1; export AGENT_BROWSER_DEFAULT_TIMEOUT=\${2}000; ` +
		`browser $(($2 + 3)) --allowed-domains localhost,127.0.0.1 ` +
		`batch 'open http://127.0.0.1:4321/' 'set viewport 1440 900' >/dev/null && ` +
		`browser 15 eval --stdin < "$look" && ` +
		`{ browser 10 set viewport 390 844 >/dev/null && browser 15 eval --stdin < "$look" || true; }; }; ` +
		`measure ${session} ${FIRST_LOAD_SECONDS} || ` +
		`{ browser 5 close >/dev/null 2>&1; measure ${session}-again ${RETRY_LOAD_SECONDS}; }`
	);
}
