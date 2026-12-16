// A PR that changes the front end must show the change in its description:
// a Before/After table of screenshots, or a video. See AGENTS.md § Pull requests.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const FRONTEND_PATHS = [/^src\/client\//, /^index\.html$/, /^public\//];
export const SKIP_LABEL = "no-visible-ui-change";

const IMAGE = /!\[[^\]]*\]\([^)\s]+|<img\b[^>]*\bsrc=/i;
const VIDEO_URL =
	/https:\/\/github\.com\/user-attachments\/assets\/[\w-]+|https?:\/\/\S+\.(?:mp4|mov|webm)\b|https:\/\/(?:www\.)?loom\.com\/share\//i;
const NO_BEFORE = /^(?:—|-|n\/a|none|new(?: screen)?)$/i;

// GitHub turns an uploaded video into a bare asset URL on its own line; uploaded
// images become <img> tags with the same kind of URL.
export function hasVideo(body) {
	if (/<video\b/i.test(body)) return true;
	return body.split(/\r?\n/).some((line) => {
		const text = line.trim();
		return VIDEO_URL.test(text) && !IMAGE.test(text);
	});
}

function cells(line) {
	const text = line.trim();
	if (!text.startsWith("|")) return null;
	return text
		.replace(/^\||\|$/g, "")
		.split("|")
		.map((cell) => cell.trim());
}

/** A Markdown table headed Before and After with at least one screenshot pair (After alone for a new screen). */
export function hasBeforeAfterTable(body) {
	const lines = body.split(/\r?\n/);
	for (let i = 0; i + 2 < lines.length; i++) {
		const header = cells(lines[i]);
		if (!header) continue;
		const before = header.findIndex((cell) => /^before\b/i.test(cell));
		const after = header.findIndex((cell) => /^after\b/i.test(cell));
		if (before === -1 || after === -1 || !/^\s*\|?\s*:?-+:?\s*\|/.test(lines[i + 1])) continue;
		for (let j = i + 2; j < lines.length; j++) {
			const row = cells(lines[j]);
			if (!row) break;
			const was = row[before] ?? "";
			if (IMAGE.test(row[after] ?? "") && (IMAGE.test(was) || NO_BEFORE.test(was))) return true;
		}
	}
	return false;
}

export function checkUiEvidence({ files, body, labels = [] }) {
	const changed = files.filter((file) => FRONTEND_PATHS.some((pattern) => pattern.test(file)));
	if (changed.length === 0) return { ok: true, message: "No front-end files changed." };
	if (labels.includes(SKIP_LABEL)) {
		return { ok: true, message: `Front-end files changed; skipped by the ${SKIP_LABEL} label.` };
	}
	const text = (body ?? "").replace(/<!--[\s\S]*?-->/g, "");
	if (hasBeforeAfterTable(text))
		return { ok: true, message: "Found a Before/After screenshot table." };
	if (hasVideo(text)) return { ok: true, message: "Found a video." };
	const shown = changed.slice(0, 5).join(", ") + (changed.length > 5 ? ", …" : "");
	return {
		ok: false,
		message:
			`This PR changes front-end files (${shown}) but its description has no Before/After screenshot table or video. ` +
			"Add one under ## Screenshots as AGENTS.md § Pull requests shows.",
	};
}

// Compare real paths: a symlinked path to this file (macOS /tmp) must still run the check.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const files = readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean);
	const labels = JSON.parse(process.env.PR_LABELS || "[]");
	const result = checkUiEvidence({ files, body: process.env.PR_BODY, labels });
	console.log(
		result.ok ? result.message : `::error title=Screenshots or video required::${result.message}`,
	);
	process.exitCode = result.ok ? 0 : 1;
}
