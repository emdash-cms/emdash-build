import { describe, expect, it } from "vitest";
import { ImageSources, imageSourcesFrom } from "../src/worker/image-sources.js";

describe("image sources", () => {
	it("allows a searched stock photo at any size or crop", () => {
		const sources = new ImageSources();
		sources.recordSearch({
			photos: [{ id: "abc", url: "https://images.unsplash.com/photo-abc?ixid=1&w=1200" }],
		});

		expect(sources.allows("https://images.unsplash.com/photo-abc?auto=format&w=2200")).toBe(true);
		expect(sources.allows("https://images.unsplash.com/photo-abd?w=1200")).toBe(false);
	});

	it("leaves an address that is not absolute to the fetch, which says so", () => {
		const sources = new ImageSources();

		expect(sources.allows("//cdn.example.com/hero.jpg")).toBe(true);
		expect(sources.allows("not a url")).toBe(true);
	});

	it("checks a stock photo written without its scheme as the address it would be retried as", () => {
		const sources = new ImageSources();
		sources.recordSearch({ photos: [{ url: "https://images.unsplash.com/photo-found?w=1200" }] });

		// Not a failed fetch to repair: the repair would only be refused as a guess.
		expect(sources.allows("//images.unsplash.com/photo-guessed")).toBe(false);
		expect(sources.allows("images.unsplash.com/photo-guessed")).toBe(false);
		expect(sources.allows("images.unsplash.com/photo-found")).toBe(true);
	});

	it("refuses a stock site's pages, even ones the user linked: they are not images", () => {
		const pages = [
			"https://unsplash.com/photos/green-trees-abc123XYZ01",
			"https://www.pexels.com/photo/coast-123456/",
			"https://pixabay.com/illustrations/tree-736885/",
			"https://unsplash.com/ja/%E5%86%99%E7%9C%9F/fjord-abc123XYZ01",
			"https://unsplash.com/collections/123/iceland",
		];
		const downloads = [
			"https://unsplash.com/photos/abc123XYZ01/download",
			"https://www.pexels.com/photo/123456/download/",
			"https://pixabay.com/images/download/fjord-789_1920.jpg",
		];
		const sources = new ImageSources([[...pages, ...downloads].join(" ")]);

		for (const page of pages) expect(sources.allows(page)).toBe(false);
		// A download link the user gave leads to the image.
		for (const download of downloads) expect(sources.allows(download)).toBe(true);
	});

	it("checks only hosts whose image URLs the model writes unseen", () => {
		const sources = new ImageSources();

		expect(sources.allows("https://images.pexels.com/photos/1/pexels-photo-1.jpeg")).toBe(false);
		// A random photo for any subject, a download link for a remembered id, a grey box.
		expect(sources.allows("https://picsum.photos/seed/iceland/1200/800")).toBe(false);
		expect(sources.allows("https://loremflickr.com/1200/800/iceland")).toBe(false);
		// Picsum under its old name, which still redirects to a random photo.
		expect(sources.allows("https://unsplash.it/1200/800?image=1015")).toBe(false);
		expect(sources.allows("https://unsplash.com/photos/abc123/download")).toBe(false);
		expect(sources.allows("https://placehold.co/600x400")).toBe(false);
		expect(sources.allows("https://IMAGES.unsplash.com.:443/photo-x")).toBe(false);
		// Any host of those services, and random faces passed off as named people.
		expect(sources.allows("https://fastly.picsum.photos/id/10/1200/800.jpg")).toBe(false);
		expect(sources.allows("https://i.pravatar.cc/300?img=5")).toBe(false);
		expect(sources.allows("https://randomuser.me/api/portraits/women/44.jpg")).toBe(false);
		expect(sources.allows("https://notunsplash.com/hero.jpg")).toBe(true);
		// The user's own images: a site they named, a share link the model rewrote.
		expect(sources.allows("https://mybakery.com/wp-content/uploads/hero.jpg")).toBe(true);
		expect(sources.allows("https://drive.google.com/uc?export=download&id=abc")).toBe(true);
		expect(sources.allows("https://upload.wikimedia.org/wikipedia/commons/a/ab/A_(b).jpg")).toBe(
			true,
		);
	});

	it("takes stock photos from the user's words and earlier searches, never from the builder's", () => {
		const messages = [
			{
				role: "user",
				parts: [
					{
						type: "text",
						text: "Use **https://images.unsplash.com/photo-given?w=800** for the hero.",
					},
				],
			},
			{
				role: "assistant",
				parts: [
					{ type: "text", text: "The hero will use https://images.unsplash.com/photo-guessed." },
					{
						type: "tool-search_unsplash",
						output: {
							success: true,
							photos: [{ url: "https://images.unsplash.com/photo-found?w=1200" }],
						},
					},
					{
						type: "tool-write_file",
						input: { content: "<img src='https://images.unsplash.com/photo-written'>" },
						output: { success: true },
					},
				],
			},
		];
		const sources = imageSourcesFrom(messages);

		expect(sources.allows("https://images.unsplash.com/photo-given?w=2000")).toBe(true);
		expect(sources.allows("https://images.unsplash.com/photo-found?w=2200")).toBe(true);
		expect(sources.allows("https://images.unsplash.com/photo-guessed")).toBe(false);
		expect(sources.allows("https://images.unsplash.com/photo-written")).toBe(false);
	});

	it("accepts photos from an earlier search the builder saved as a dynamic tool part", () => {
		const sources = imageSourcesFrom([
			{
				role: "assistant",
				parts: [
					{
						type: "dynamic-tool",
						toolName: "search_unsplash",
						output: { photos: [{ url: "https://images.unsplash.com/photo-saved?w=1200" }] },
					},
					{
						type: "dynamic-tool",
						toolName: "read_file",
						output: { photos: [{ url: "https://images.unsplash.com/photo-other" }] },
					},
				],
			},
		]);

		expect(sources.allows("https://images.unsplash.com/photo-saved?w=2000")).toBe(true);
		expect(sources.allows("https://images.unsplash.com/photo-other")).toBe(false);
	});
});
