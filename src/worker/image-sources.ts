/**
 * Domains whose image URLs the model writes without having seen the image:
 * stock catalogues it remembers, random-photo and random-face services, and
 * placeholder generators. Asked for photos it could not search for, it wrote
 * Unsplash URLs from memory with alt text for the photo it expected; some
 * showed another subject, others no longer existed. Images anywhere else are
 * the user's own, wherever they live, and are not checked.
 */
const GUESSED_IMAGE_DOMAINS = [
	"unsplash.com",
	"pexels.com",
	"pixabay.com",
	"picsum.photos",
	"unsplash.it",
	"loremflickr.com",
	"pravatar.cc",
	"randomuser.me",
	"placehold.co",
	"placeholder.com",
	"dummyimage.com",
];

/**
 * The stock sites themselves, unlike their image hosts, serve web pages: a
 * photo's page, which a user copies from the address bar, a collection, a
 * profile. Of their addresses, only download links lead to an image:
 * unsplash.com/photos/<id>/download, pexels.com/photo/<id>/download/,
 * pixabay.com/images/download/<file>, pixabay.com/get/<file>.
 */
const STOCK_SITES = ["unsplash.com", "pexels.com", "pixabay.com"];
const DOWNLOAD_PATH = /\/download(?:\/|$)|^\/get\//;

/** Photos on those hosts a turn may upload: ones a photo search returned or the user wrote. */
export class ImageSources {
	/** Whether the last photo search failed, so a page can't be asked for photos it could not find. */
	searchFailed = false;
	private readonly searched = new Set<string>();
	private readonly byId = new Map<string, string>();
	private readonly userTexts: string[];

	constructor(userTexts: readonly string[] = []) {
		this.userTexts = userTexts.map((text) => text.toLowerCase());
	}

	recordSearch(output: unknown): void {
		const photos = (output as { photos?: unknown } | null)?.photos;
		if (!Array.isArray(photos)) return;
		for (const { url, id } of photos.filter(Boolean)) {
			if (typeof url !== "string") continue;
			const photo = stockPhoto(url);
			if (photo) this.searched.add(photo);
			if (typeof id === "string") this.byId.set(id, url);
		}
	}

	/** The address of a photo a search returned, by the id its result gave. */
	photoUrl(id: string): string | undefined {
		return this.byId.get(id);
	}

	/** A stock site's web page the user linked, which uploads as HTML: only they can give its image. */
	isLinkedStockPage(url: string): boolean {
		const parsed = absoluteUrl(url);
		const page = parsed && stockPage(parsed) ? stockPhoto(parsed) : undefined;
		return page !== undefined && this.userTexts.some((text) => text.includes(page));
	}

	allows(url: string): boolean {
		const parsed = absoluteUrl(url);
		if (parsed && stockPage(parsed)) return false;
		const photo = parsed && stockPhoto(parsed);
		if (!photo) return true;
		return this.searched.has(photo) || this.userTexts.some((text) => text.includes(photo));
	}
}

/**
 * Without its scheme, an address is checked as the https one a repair would try.
 * One that still does not parse is left to the fetch, whose error says what is wrong.
 */
function absoluteUrl(url: string): URL | undefined {
	return parsedUrl(url) ?? parsedUrl(`https://${url}`);
}

function stockPage({ hostname, pathname }: URL): boolean {
	const site = hostname.replace(/\.$/, "").replace(/^www\./, "");
	return STOCK_SITES.includes(site) && !DOWNLOAD_PATH.test(pathname);
}

function parsedUrl(url: string): URL | undefined {
	try {
		return new URL(url);
	} catch {
		return undefined;
	}
}

/** The host and path of a photo on those hosts; the query only sizes or crops it. */
function stockPhoto(url: string | URL): string | undefined {
	try {
		const { hostname, pathname } = typeof url === "string" ? new URL(url) : url;
		// `images.unsplash.com.` names the same host.
		const host = hostname.replace(/\.$/, "");
		const guessed = GUESSED_IMAGE_DOMAINS.some(
			(domain) => host === domain || host.endsWith(`.${domain}`),
		);
		return guessed ? `${host}${pathname}`.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

interface MessageLike {
	role: string;
	parts?: readonly { type: string; toolName?: string; text?: string; output?: unknown }[];
}

/** Sources from earlier turns: the user's messages and past photo searches, not the builder's own words. */
export function imageSourcesFrom(messages: readonly MessageLike[]): ImageSources {
	const userTexts: string[] = [];
	const searches: unknown[] = [];
	for (const message of messages) {
		for (const part of message.parts ?? []) {
			if (message.role === "user" && part.type === "text" && typeof part.text === "string") {
				userTexts.push(part.text);
			} else if (
				part.type === "tool-search_unsplash" ||
				(part.type === "dynamic-tool" && part.toolName === "search_unsplash")
			) {
				searches.push(part.output);
			}
		}
	}
	const sources = new ImageSources(userTexts);
	for (const output of searches) sources.recordSearch(output);
	return sources;
}
