import type { EpochIndex, DateEntry } from "./types";

function trackedTimestamp(entry: DateEntry): number {
	if (!entry || entry.source !== "tracked") return Number.NEGATIVE_INFINITY;
	const raw = entry.trackedTime;
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string") {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed)) return parsed;
	}
	return Number.NEGATIVE_INFINITY;
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function isSyntheticPinnedTodayClone(entry: DateEntry): boolean {
	if (!entry || entry.pinned !== true) return false;
	const originalDate = stringValue((entry as { originalDate?: unknown }).originalDate).trim();
	const date = String(entry.date ?? "").trim();
	return !!originalDate && !!date && originalDate !== date;
}

function pinnedRank(entry: DateEntry): number {
	if (isSyntheticPinnedTodayClone(entry)) return 0;
	return entry.pinned === true ? 1 : 2;
}

function sourceRank(entry: DateEntry): number {
	if (entry.source === "tracked") return 0;
	return entry.source === "content" ? 1 : 2;
}

function compareEntries(a: DateEntry, b: DateEntry): number {
	const order = pinnedRank(a) - pinnedRank(b) || sourceRank(a) - sourceRank(b) || a.file.localeCompare(b.file);
	if (order !== 0) return order;
	if (a.source === "tracked" && b.source === "tracked") {
		const timeA = trackedTimestamp(a);
		const timeB = trackedTimestamp(b);
		if (timeA !== timeB) return timeB - timeA;
	}
	return a.blockStart - b.blockStart;
}

export function sortIndex(index: EpochIndex): EpochIndex {
	const out: EpochIndex = {};
	for (const date of Object.keys(index).sort()) {
		const entries = index[date].slice();
		if (entries.length > 1) entries.sort(compareEntries);
		out[date] = entries;
	}
	return out;
}

export function removeEntriesForFile(index: EpochIndex, path: string) {
	const keep = (entry: DateEntry) => entry.file !== path;
	for (const key of Object.keys(index)) {
		const entries = index[key];
		if (entries.length === 0) {
			delete index[key];
		} else if (!entries.every(keep)) {
			const filtered = entries.filter(keep);
			if (filtered.length > 0) index[key] = filtered;
			else delete index[key];
		}
	}
}

export type EntryBatch = Map<string, DateEntry[]>;

export function applyEntryBatch(index: EpochIndex, batch: EntryBatch, replaceNotes = false): EpochIndex {
	const next: EpochIndex = {};
	for (const [date, entries] of Object.entries(index)) {
		if (!Array.isArray(entries)) continue;
		const kept = entries.filter((entry) => entry && (replaceNotes ? entry.file?.startsWith("epoch://") : !batch.has(entry.file)));
		if (kept.length > 0) next[date] = kept;
	}
	for (const entries of batch.values()) addEntries(next, entries);
	return sortIndex(next);
}

export function addEntries(index: EpochIndex, entries: DateEntry[]) {
	for (const entry of entries) {
		if (!index[entry.date]) index[entry.date] = [];
		index[entry.date].push(entry);
	}
}
