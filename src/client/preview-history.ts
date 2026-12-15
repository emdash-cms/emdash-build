/**
 * One browser tab's back/forward list. The frame shares the app's window
 * history, so the app keeps its own list instead of calling history.back().
 * `settling` means the app just sent the frame somewhere: the frame's next
 * path report confirms (replaces) the current entry instead of adding one,
 * so a redirect never leaves a step that bounces forward again.
 */
export interface PreviewHistory {
	readonly entries: readonly string[];
	readonly index: number;
	readonly settling: boolean;
}

const MAX_ENTRIES = 50;

export function createPreviewHistory(path: string): PreviewHistory {
	return { entries: [path], index: 0, settling: true };
}

export function currentPreviewEntry(history: PreviewHistory): string {
	return history.entries[history.index] ?? "/";
}

export function canGoBack(history: PreviewHistory): boolean {
	return history.index > 0;
}

export function canGoForward(history: PreviewHistory): boolean {
	return history.index < history.entries.length - 1;
}

function pushed(history: PreviewHistory, path: string, settling: boolean): PreviewHistory {
	const entries = [...history.entries.slice(0, history.index + 1), path];
	const overflow = Math.max(0, entries.length - MAX_ENTRIES);
	return {
		entries: overflow ? entries.slice(overflow) : entries,
		index: entries.length - 1 - overflow,
		settling,
	};
}

export function pushPreviewEntry(history: PreviewHistory, path: string): PreviewHistory {
	if (path === currentPreviewEntry(history)) {
		return history.settling ? history : { ...history, settling: true };
	}
	return pushed(history, path, true);
}

export function stepPreviewHistory(history: PreviewHistory, delta: -1 | 1): PreviewHistory {
	const index = history.index + delta;
	if (index < 0 || index >= history.entries.length) return history;
	return { entries: history.entries, index, settling: true };
}

export function recordPreviewReport(
	history: PreviewHistory,
	path: string,
	replace = false,
): PreviewHistory {
	if (history.settling || (replace && path !== currentPreviewEntry(history))) {
		const entries = history.entries.map((entry, index) => (index === history.index ? path : entry));
		return { entries, index: history.index, settling: false };
	}
	if (path === currentPreviewEntry(history)) return history;
	return pushed(history, path, false);
}
