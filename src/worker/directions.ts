import type { PageLook } from "./page-look.js";

/**
 * Left alone, the model lays out every home page the same way, whatever the
 * brief: a headline beside a photo, then a painted band with a list. Advice to
 * vary doesn't change that, because it cannot see the other sites it built. So
 * each project draws a direction from its own id, and the page look holds the
 * page to it.
 */
export interface Direction {
	id: string;
	/** What carries the opening. */
	carriedBy: "type" | "photo";
	/** Works without photographs, so also for software that shows its product. */
	photoless?: boolean;
	/** Its ground is a strong colour, which a brief for a light page rules out. */
	strongGround?: boolean;
	/** Where this project starts, so two sites with one direction still differ. */
	start?: string;
	recipe: string;
	/** What the home page still needs beyond the direction's own opening. */
	needs: { photos: number; largePhoto: boolean; ownSection: boolean; colour: boolean };
	/** The opening may set its headline beside a picture. */
	beside?: boolean;
	/** What the page lacks to be this direction, as an instruction. */
	missing(look: PageLook): string[];
}

const FIRST_SCREEN = "the first 900px at 1440px wide";
const px = (value: number) => `${Math.round(value)}px`;

export const DIRECTIONS: readonly Direction[] = [
	{
		id: "poster",
		carriedBy: "type",
		photoless: true,
		strongGround: true,
		recipe:
			"The page is a street poster. The h1 is the name, or at most four words, set as lettering across at least two thirds of the page on a painted ground: `--text-display: clamp(3.25rem, 0.5rem + 11.5vw, 11rem)` with a line height near 0.9, in a second shelf family with a strong voice. When, where and how much sit in one row under it, and no picture sits beside it. Every later section is a band from edge to edge, and at least two bands besides the pale one have different full-strength grounds that belong together; add a role for each, such as `--site-band` and `--site-on-band`. Each band is built around one big thing: a ruled grid, a price, a sentence. Photographs are one or two wide strips between bands.",
		needs: { photos: 2, largePhoto: false, ownSection: false, colour: true },
		missing: ({ width, opening, colour }) => {
			const out: string[] = [];
			const { h1 } = opening;
			if (!h1 || h1.w < 0.58 * width || h1.size < 104) {
				out.push(
					`Its h1 is ${h1 ? `${px(h1.size)} and ${px(h1.w)} wide` : "missing"}. Cut it to the name or a few words and set it at 104px or more, across at least two thirds of the page.`,
				);
			}
			if (strongGrounds(colour.grounds).length < 2) {
				out.push(
					`${strongGrounds(colour.grounds).length} of its grounds are full strength. Paint at least two bands in different full-strength colours, edge to edge.`,
				);
			}
			return out;
		},
	},
	{
		id: "working-page",
		carriedBy: "type",
		photoless: true,
		recipe:
			"The page opens with the thing people came for, not with a headline about it: the menu and its prices, the opening times, the timetable, the programme by day, the sum an app works out. At least three rows of it, set at 28px or more, fill the first screen from edge to edge of the content. The h1 is a few plain words above them. Below, the page reads like one well-printed sheet: two to four columns on one shared grid, facts in real tables or definition lists with thin rules, and small photographs that each fill one cell of the grid. Nothing floats in a card, and nothing repeats what the rows already said.",
		needs: { photos: 2, largePhoto: false, ownSection: false, colour: true },
		missing: ({ opening }) =>
			opening.rows >= 3
				? []
				: [
						`${FIRST_SCREEN} show ${opening.rows} row(s) of it. Move the menu, times, programme or sum up into the opening, with at least three rows set at 28px or more, and cut the headline to a few words.`,
					],
	},
	{
		id: "pattern",
		carriedBy: "type",
		photoless: true,
		recipe:
			"The page opens on a printed pattern from edge to edge, like a tiled floor or the paper a shop wraps things in, 320 to 460px tall and directly under the header. It is one inline SVG in its own component: a grid of square tiles, 100 to 160px each, filled from four or five motifs of one family in three or four flat colours from the tokens on a painted ground. A motif is at most four plain shapes that fill the tile and meet the next one. Let their rhythm come from the subject, as grooves for records, furrows for a garden or columns for accounts, and keep them abstract: never a picture of a thing, a person or an animal. Lay the tiles out by hand so that neighbours differ, and crop the grid at the sides instead of shrinking it on a phone. The h1 sits under the pattern on the same ground, in one or two lines as wide as the page, with one fact beside the action. One row of the same tiles comes back between two later sections, and a second full-strength ground carries one of them. Photographs are large and stand in their own sections, away from the pattern.",
		needs: { photos: 2, largePhoto: false, ownSection: false, colour: true },
		missing: ({ width, opening }) => {
			const { drawing } = opening;
			if (drawing && drawing.w >= 0.94 * width && drawing.h >= 240 && drawing.shapes >= 24)
				return [];
			return [
				`${FIRST_SCREEN} show ${drawing ? `a drawing ${px(drawing.w)} by ${px(drawing.h)} with ${drawing.shapes} shape(s)` : "no pattern"}. Run one inline SVG of tiles from edge to edge, at least 320px tall and 24 shapes or more, with the h1 under it.`,
			];
		},
	},
	{
		id: "window",
		carriedBy: "photo",
		photoless: true,
		recipe:
			"The page opens on one picture from edge to edge, directly under the header, 480 to 640px tall, with nothing on it: a photograph (uploaded with shape `wide`), or for software the product itself at least 1000px wide. The h1 and one fact sit below it in the same screen, in a row or a narrow column. Further down, pictures from edge to edge take turns with short text in one narrow column, and each has a one-line caption; none of them stands beside its text. The ground stays pale, and one section takes a full-strength colour from the pictures.",
		needs: { photos: 3, largePhoto: true, ownSection: true, colour: true },
		missing: ({ width, opening }) => {
			const { lead } = opening;
			const wide = lead ? (lead.kind === "photo" ? 0.94 : 0.66) * width : 0;
			if (lead && lead.w >= wide && lead.h >= 380 && lead.y < 420) return [];
			return [
				`Its opening picture is ${lead ? `${px(lead.w)} by ${px(lead.h)}, ${px(lead.y)} down` : "missing"}. Put one picture straight under the header, from edge to edge and at least 480px tall, and the h1 below it.`,
			];
		},
	},
	{
		id: "overlap",
		carriedBy: "photo",
		recipe:
			"The page opens on a photograph from edge to edge, at least 600px tall, with a painted block laid over its lower corner that hangs about 6rem below its edge. The h1, one sentence and the action sit inside that block, never on the bare photograph. Build it with a grid whose photograph and block share cells, not with absolute positions, and let the block span the full width on a phone. The same overlap comes back once further down, mirrored. The sections between are full-width rows with no picture.",
		needs: { photos: 3, largePhoto: true, ownSection: true, colour: true },
		missing: ({ width, opening }) => {
			const { lead, h1 } = opening;
			const out: string[] = [];
			if (!lead || lead.kind !== "photo" || lead.w < 0.94 * width || lead.h < 480) {
				out.push(
					`Its opening photo is ${lead?.kind === "photo" ? `${px(lead.w)} by ${px(lead.h)}` : "missing"}. Run one photograph from edge to edge, at least 600px tall.`,
				);
			} else if (!h1 || h1.y > lead.y + lead.h || h1.x + h1.w < lead.x) {
				out.push(
					"Its h1 sits clear of the photo. Lay a painted block over the photo's lower corner and set the h1 inside it.",
				);
			}
			return out;
		},
	},
	{
		id: "catalogue",
		carriedBy: "photo",
		recipe:
			"The page is an index of the things themselves: works, breads, acts, rooms, animals. There is no hero. The h1 is one short line at the top, in the heading role rather than display, and the first screen already shows at least three photographs in different sizes on a 12-column grid, each with a caption that sets its name left and one fact right. Further down the same things come back as a compact ruled list with a line each, and the last section is one painted panel with how to get in touch or visit. Captions are small, margins are tight, and the pictures do the talking.",
		needs: { photos: 4, largePhoto: false, ownSection: false, colour: false },
		beside: true,
		missing: ({ opening }) =>
			opening.photos >= 3 && opening.photoSizes >= 2
				? []
				: [
						`${FIRST_SCREEN} show ${opening.photos} photo(s) in ${opening.photoSizes} size(s). Shorten what is above them and start at least three photographs there, in two or more sizes.`,
					],
	},
	{
		id: "after-dark",
		carriedBy: "photo",
		photoless: true,
		strongGround: true,
		recipe:
			"The whole page sits on one deep or strong ground, from header to footer, with pale type: set `--site-canvas`, `--site-surface`, `--site-line`, `--site-ink` and `--site-muted` for it. It is a colour someone would name, never black, charcoal, navy or a dark grey-green. Pictures are large and glow against it. The h1 stands above or below a wide picture, never beside one. Exactly one section flips to the pale colour. A bright second hue marks actions and nothing else; not lime.",
		needs: { photos: 3, largePhoto: true, ownSection: true, colour: false },
		missing: ({ colour }) => {
			if (colour.deep < 0.6) {
				return [
					`Deep or strong colour covers ${Math.round(colour.deep * 100)}% of the page outside its photos. Set --site-canvas itself to the deep colour and keep the pale one for a single section.`,
				];
			}
			const base = colour.grounds.find(({ l }) => l < 0.5);
			if (!base || base.c >= 0.06) return [];
			return [
				`Its ground (${base.hex}) is the washed-out dark every dark page has. Give it real colour, as strong as #5e1224 or #17388f are, and retint --site-surface and --site-line to match.`,
			];
		},
	},
];

/**
 * Left to itself the model mixes every deep ground to the same muted teal, and
 * tiles every pattern in the same circles, cream and terracotta.
 */
const STARTS: Record<string, { from: readonly string[]; say(start: string): string }> = {
	"after-dark": {
		from: [
			"oxblood, near #5e1224",
			"aubergine, near #4c1a54",
			"cobalt, near #17388f",
			"brick, near #7d2b16",
			"mulberry, near #6b1a4c",
			"ink violet, near #33247d",
		],
		say: (start) =>
			`This site's ground starts from ${start}. If that fights the photographs, take their own strongest colour instead.`,
	},
	pattern: {
		from: [
			"discs and rings in tomato red and ink on pale blue",
			"waves and stripes in cobalt and coral on white",
			"triangles and diamonds in marigold and plum on pale pink",
			"arches and half circles in rose and oxblood on buff",
			"diagonal bars and chevrons in ink and signal yellow on pale grey",
			"petals made of quarter circles in violet and apricot on cream",
		],
		say: (start) =>
			`This site's tiles are ${start}, and no other kind of shape. Brand, bands and actions take their colours from the tiles. Colours the brief names come first.`,
	},
};

/** Grounds at full strength, counted once per colour a visitor would tell apart. */
export function strongGrounds(grounds: PageLook["colour"]["grounds"]) {
	const told: typeof grounds = [];
	for (const ground of grounds) {
		if (ground.c < 0.06 && ground.l > 0.4) continue;
		const twin = told.some((other) => {
			const turn = Math.abs(other.h - ground.h);
			const sameHue = Math.min(turn, 360 - turn) < 25 || Math.min(other.c, ground.c) < 0.03;
			return sameHue && Math.abs(other.l - ground.l) < 0.15;
		});
		if (!twin) told.push(ground);
	}
	return told;
}

const LIGHT_PAGE = /\b(?:light|white|pale)\s+(?:back)?ground\b|\blight (?:theme|mode|page)\b/i;
/** The brief says how the page itself is laid out or whose look it follows, not only how it feels. */
const DESCRIBES_A_PAGE =
	/\b(?:layout|hero|banner|headline|full[- ]width|edge[- ]to[- ]edge|two[- ]columns?|three[- ]columns?|sidebar|split[- ]screen|carousel|above the fold|on the (?:left|right)|in the style of|inspired by|(?:look|looks|design(?:ed)?|styled?) (?:it )?like|same (?:look|design) as|reference site)\b/i;

export const describesPage = (brief: string) => DESCRIBES_A_PAGE.test(brief);

/**
 * A project's direction, and the one to fall back on: the same two every time.
 * It is given rather than offered. Among three, the model took the photograph
 * at the top whenever it could, and the pages matched again.
 */
export function drawDirections(
	project: string,
	brief: { text: string; photos: boolean },
): readonly Direction[] {
	const fits = DIRECTIONS.filter(
		(direction) =>
			(brief.photos || direction.photoless) &&
			!(direction.strongGround && LIGHT_PAGE.test(brief.text)),
	);
	// FNV-1a over the project and the direction, so neighbouring ids draw unrelated ones.
	const rank = (id: string) => {
		let hash = 0x811c9dc5;
		for (const char of `${project}/${id}`) {
			hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
		}
		hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d);
		return (hash ^ (hash >>> 12)) >>> 0;
	};
	const [first, ...rest] = [...fits].sort((a, b) => rank(a.id) - rank(b.id));
	if (!first) return [];
	// The fallback is carried by the other thing, so a subject that defeats one can take the other.
	const second = rest.find(({ carriedBy }) => carriedBy !== first.carriedBy) ?? rest[0];
	return [first, second].flatMap((direction) => {
		if (!direction) return [];
		const starts = STARTS[direction.id];
		if (!starts) return direction;
		const start = starts.from[rank(`${direction.id}/start`) % starts.from.length]!;
		return { ...direction, start: starts.say(start) };
	});
}

function describe({ id, recipe, needs, beside, start }: Direction): string {
	const checked = [
		`at least ${needs.photos} different photographs on the home page${needs.largePhoto ? ", in two or more sections, one of them half the page wide or more" : ""} (for software, two views of the product instead)`,
		needs.ownSection
			? "one section marked `data-signature` that only this subject could have"
			: "no `data-signature` section, because the opening does that job",
		needs.colour
			? "at least one section painted in a full-strength colour"
			: "no painted section unless the page looks pale without one",
		beside
			? "an opening that may set its headline beside the picture"
			: "an opening whose headline never stands beside a picture",
	];
	return `### \`${id}\`\n\n${recipe}${start ? ` ${start}` : ""}\n\nChecked: ${checked.join("; ")}. Fetch every photograph before you plan the schema.`;
}

export function directionsPrompt(directions: readonly Direction[], brief = ""): string {
	const [first, second] = directions;
	if (!first) return "";
	const own = describesPage(brief);
	return [
		"## This site's direction",
		`Sites built from habit come out alike: a headline on the left with a picture on the right, then a painted band with a list in large type and headings beside text until the footer. So this project has been given its own way to build the page: \`${first.id}\`. Follow it from the opening to the footer, fitted to this subject and the people it serves, and name it on the page: \`<main data-direction="${first.id}">\`. \`validate_site\` measures the page against it. Where the direction and the site-design skill disagree, the direction wins.`,
		describe(first),
		...(second
			? [
					`Take \`${second.id}\` instead only when the brief's own words rule \`${first.id}\` out, or the subject has nothing to fill it with. Preferring it is not a reason. Say which words or what is missing in the design line of your plan.`,
					describe(second),
				]
			: []),
		"### Either way",
		[
			own
				? '- This brief describes the page itself, and its words win. Where they leave neither direction room, write `data-direction="own"` and build what they describe.'
				: "- The brief's own words win over any detail of the direction.",
			"- At most two sections on the whole page put their heading beside something. The others set it above something as wide as the page, inside it, or go without one.",
			"- Take one thing from the subject's own world, an object, a tool, a mark, a way of writing things down, and let it shape a section. A visitor who covers the name should still know what the site is for.",
		].join("\n"),
	].join("\n\n");
}
