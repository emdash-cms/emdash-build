import { describe, expect, it } from "vitest";
import { checkUiEvidence, hasBeforeAfterTable, hasVideo } from "../scripts/check-ui-evidence.mjs";

const UI = ["src/client/components/PreviewPanel.tsx", "test/preview-shell.test.tsx"];
const TABLE = `## Screenshots

| Before | After |
| --- | --- |
| ![Preview toolbar before, one row](https://github.com/user-attachments/assets/aaa) | ![Preview toolbar after, tabs over a browser row](https://github.com/user-attachments/assets/bbb) |
`;

describe("UI evidence check", () => {
	it("ignores PRs that change no front-end files", () => {
		expect(checkUiEvidence({ files: ["src/worker/agent.ts"], body: "" }).ok).toBe(true);
	});

	it("fails a front-end PR without screenshots or a video and names the files", () => {
		const result = checkUiEvidence({ files: UI, body: "## Why\n\nTabs." });
		expect(result.ok).toBe(false);
		expect(result.message).toContain("src/client/components/PreviewPanel.tsx");
		expect(result.message).not.toContain("test/preview-shell");
	});

	it("passes a Before/After table of screenshots", () => {
		expect(checkUiEvidence({ files: UI, body: TABLE })).toEqual({
			ok: true,
			message: "Found a Before/After screenshot table.",
		});
		const html = `| Before | After |\n|:--|:--|\n| <img alt="Old" src="https://x.test/a.png"> | <img alt="New" src="https://x.test/b.png"> |`;
		expect(hasBeforeAfterTable(html)).toBe(true);
	});

	it("passes a new screen with only an After screenshot", () => {
		expect(
			hasBeforeAfterTable(
				`| Before | After |\n| --- | --- |\n| New screen | ![Logs tab](./after.png) |`,
			),
		).toBe(true);
	});

	it("rejects tables without screenshots and the template's commented example", () => {
		expect(hasBeforeAfterTable(`| Before | After |\n| --- | --- |\n| one row | two rows |`)).toBe(
			false,
		);
		expect(hasBeforeAfterTable(`| Before | After |\n| --- | --- |\n| ![a](./a.png) | same |`)).toBe(
			false,
		);
		const commented = `## Screenshots\n\n<!--\n${TABLE}\n-->`;
		expect(checkUiEvidence({ files: UI, body: commented }).ok).toBe(false);
	});

	it("passes an uploaded video, a video file link, or a Loom recording", () => {
		expect(
			hasVideo("## Screenshots\n\nhttps://github.com/user-attachments/assets/1c2d-3e4f\n"),
		).toBe(true);
		expect(hasVideo("Recording: https://example.test/demo.mp4")).toBe(true);
		expect(hasVideo('<video src="./demo.webm" controls></video>')).toBe(true);
		expect(hasVideo("https://www.loom.com/share/abc123")).toBe(true);
		expect(
			hasVideo('<img alt="Toolbar" src="https://github.com/user-attachments/assets/1c2d-3e4f">'),
		).toBe(false);
	});

	it("lets a maintainer label skip the check", () => {
		const result = checkUiEvidence({ files: UI, body: "", labels: ["no-visible-ui-change"] });
		expect(result.ok).toBe(true);
	});
});
