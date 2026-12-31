import { MarkdownView, TFile } from "obsidian";
import {
	DateEntry,
	DateSource,
	EpochIndex,
	FileDateEntry,
	FileIndexData,
	isTodayPinMode,
	normalizePinMode,
	SerializedEpochIndex,
	StoredFileIndexData
} from "./types";
import type { EpochPlugin } from "../main";
import { parseAnyDates } from "./extractor";
import { formatDate, frontmatterToIndexTokens, parseDateFromDailyNoteFormat } from "../utils";
import { applyEntryBatch, sortIndex, type EntryBatch } from "./indexer-utils";
import { createWorkSlicer } from "./work-slice";
import { cloneTrackedDates } from "./file-index-factory";
import { resolveSummaryForFile, stripDatesFromContentSummaryText } from "./summary-helpers";
import { resolveFrontmatterSuppressionFlags } from "./frontmatter-flags";
import { mergeConsecutiveEntries } from "./content-merger";
import { normalizeSnapshotValue } from "./snapshot-helpers";
import { processFileInternal } from "./process-file";
import { isTrackChangesConfigured } from "../plugin/pro-feature-state";
import { updateAggregatedEntriesInternal, type AggregatedEntryOptions } from "./update-aggregated-entries";
import { updateTrackedDatesInternal } from "./update-tracked-dates";
import type { IndexerPipeline } from "./pipeline";
import { MAX_MARK_COLORS } from "../ui/mark-colors";
import { getYamlDatePropertyKey } from "../plugin/frontmatter-keys";
import { normalizeSerializedEpochIndexForDisk } from "./disk-serialization";
import {
	clearFileSummaryState,
	cycleFileMarkColor,
	clearFileReviewOverrides,
	clearEntryAiSummary,
	getFileMarkHex,
	getFileEmbeddingTerm,
	getFileIndexData,
	getFileMarkColor,
	getIndexedPaths,
	isFileHidden,
	isFileKnown,
	isFilePinned,
	setEntryHidden,
	setEntryReviewState,
	setEntryPinned,
	setFileHidden,
	setFileEmbeddingTerm,
	setFileMarkColor,
	setFilePinned,
	setFileReviewStateForAllRecords,
	setFileReviewStateForAllRecordsPreserveHidden,
	toggleFileReviewState,
	toggleFileVisibility
} from "./entry-updates";
import {
	clearTrackedChanges,
	clearTrackedChangesForPath,
	hasTrackedChanges,
	prepareTrackedBaseline,
	resetTrackedBaseline
} from "./tracked-baseline";
import { removeFile, renameFile } from "./file-ops";

export interface ProcessOptions extends AggregatedEntryOptions {
	skipTrackedUpdate?: boolean;
	reason?: "rebuild" | "modify" | "track" | "create" | "open" | "rename";
	previous?: FileIndexData;
}

export class Indexer {
	index: EpochIndex = {};
	private files: Record<string, FileIndexData> = {};
	private latestLines: Record<string, string[]> = {};
	private pipelineCache: IndexerPipeline | null = null;
	private lastSyntheticRefreshTodayKey: string | null = null;
	private scanMutations: Set<string> | null = null;
	private diskSnapshotRevision = 0;

	constructor(private plugin: unknown) {}

	private getPipeline(scan?: Pick<IndexerPipeline, "files" | "latestLines">): IndexerPipeline {
		if (!scan && this.pipelineCache) return this.pipelineCache;
		const getIndex = (): EpochIndex => this.index;
		const setIndex = (v: EpochIndex) => {
			this.index = v;
		};
		const getFiles = (): Record<string, FileIndexData> => scan?.files ?? this.files;
		const getLatestLines = (): Record<string, string[]> => scan?.latestLines ?? this.latestLines;
		const getPlugin = (): EpochPlugin => this.plugin as EpochPlugin;
		const pipeline: IndexerPipeline = {
			get plugin(): EpochPlugin {
				return getPlugin();
			},
			get index(): EpochIndex {
				return getIndex();
			},
			set index(v) {
				setIndex(v);
			},
			get files(): Record<string, FileIndexData> {
				return getFiles();
			},
			get latestLines(): Record<string, string[]> {
				return getLatestLines();
			},
			readFileContent: this.readFileContent.bind(this),
			buildFileDateEntry: this.buildFileDateEntry.bind(this),
			buildNamedDateEntries: this.buildNamedDateEntries.bind(this),
			buildContentDates: this.buildContentDates.bind(this),
			updateTrackedDates: this.updateTrackedDates.bind(this),
			updateAggregatedEntries: scan
				? (path, options) => updateAggregatedEntriesInternal(pipeline, path, options)
				: this.updateAggregatedEntries.bind(this),
			buildMergedDates: this.buildMergedDates.bind(this),
			today: this.today.bind(this),
			isDateBefore: this.isDateBefore.bind(this)
		};
		if (!scan) this.pipelineCache = pipeline;
		return pipeline;
	}

	async load(serialized: SerializedEpochIndex | undefined) {
		if (serialized?.files && serialized?.dates) {
			const normalized: Record<string, FileIndexData> = {};
			for (const [path, data] of Object.entries(serialized.files)) {
				normalized[path] = this.normalizeFileIndexData(data);
			}
			this.files = normalized;
			this.index = sortIndex(serialized.dates);
			const syntheticPaths = new Set<string>();
			for (const [path, data] of Object.entries(this.files)) {
				if (isTodayPinMode(data?.pinnedFile)) {
					syntheticPaths.add(path);
				}
				if ((data as { recur?: unknown }).recur) {
					syntheticPaths.add(path);
				}
			}
			if (syntheticPaths.size > 0) {
				for (const path of syntheticPaths) {
					this.updateAggregatedEntries(path, { skipSort: true });
				}
				this.index = sortIndex(this.index);
			}
		} else {
			this.files = {};
			this.index = {};
		}
	}

	refreshSyntheticEntries(): void {
		const syntheticPaths: string[] = [];
		for (const [path, data] of Object.entries(this.files ?? {})) {
			if (!data) continue;
			if (isTodayPinMode(data.pinnedFile) || (data as { recur?: unknown }).recur) {
				syntheticPaths.push(path);
			}
		}
		if (syntheticPaths.length === 0) return;
		for (const path of syntheticPaths) {
			this.updateAggregatedEntries(path, { skipSort: true });
		}
		this.index = sortIndex(this.index);
	}

	refreshSyntheticEntriesIfDayChanged(): boolean {
		const todayKey = formatDate(this.today());
		if (todayKey === this.lastSyntheticRefreshTodayKey) return false;
		this.lastSyntheticRefreshTodayKey = todayKey;
		this.refreshSyntheticEntries();
		return true;
	}

	snapshotForDisk(): { data: SerializedEpochIndex; isCurrent: () => boolean } {
		const files = this.files;
		const index = this.index;
		const revision = this.diskSnapshotRevision;
		return {
			data: { files: { ...files }, dates: { ...index } },
			isCurrent: () => this.files === files && this.index === index && this.diskSnapshotRevision === revision,
		};
	}

	toJSON(): SerializedEpochIndex {
		return normalizeSerializedEpochIndexForDisk({
			files: this.files,
			dates: sortIndex(this.index)
		});
	}

	async rebuildAll(files: TFile[], onProgress?: (processed: number, total: number) => void) {
		await this.scanVault(files, true, onProgress);
	}

	async reprocessAll(files: TFile[], onProgress?: (processed: number, total: number) => void) {
		if (files.length > 0) await this.scanVault(files, false, onProgress);
	}

	private async scanVault(
		files: TFile[],
		replaceNotes: boolean,
		onProgress?: (processed: number, total: number) => void
	): Promise<void> {
		const pipeline = this.getPipeline({
			files: replaceNotes ? {} : { ...this.files },
			latestLines: { ...this.latestLines }
		});
		const entryBatch: EntryBatch = new Map();
		const takeBreak = createWorkSlicer();
		const owner = pipeline.plugin.indexer;
		const mutations = new Set<string>();
		this.scanMutations = mutations;
		try {
			let processed = 0;
			for (const file of files) {
				if (pipeline.plugin.indexer !== owner) return;
				this.throwIfIndexCancelled();
				mutations.delete(file.path);
				await processFileInternal(pipeline, file, {
					skipTrackedUpdate: true,
					reason: "rebuild",
					previous: this.files[file.path],
					entryBatch
				});
				onProgress?.(++processed, files.length);
				const pause = takeBreak();
				if (pause) await pause;
			}
			if (!replaceNotes) {
				for (const path of Object.keys(pipeline.files)) {
					if (pipeline.plugin.indexer !== owner) return;
					if (entryBatch.has(path)) continue;
					this.throwIfIndexCancelled();
					removeFile(pipeline, path, entryBatch);
					const pause = takeBreak();
					if (pause) await pause;
				}
			}
			for (const path of mutations) {
				if (pipeline.plugin.indexer !== owner) return;
				this.throwIfIndexCancelled();
				mutations.delete(path);
				if (!pipeline.files[path]) continue;
				const file = pipeline.plugin.app.vault.getAbstractFileByPath?.(path);
				if (!(file instanceof TFile)) continue;
				await processFileInternal(pipeline, file, {
					skipTrackedUpdate: true,
					reason: "rebuild",
					previous: this.files[path],
					entryBatch
				});
				const pause = takeBreak();
				if (pause) await pause;
			}
			if (pipeline.plugin.indexer !== owner) return;
			this.throwIfIndexCancelled();
			this.index = applyEntryBatch(this.index, entryBatch, replaceNotes);
			this.files = pipeline.files;
			this.latestLines = pipeline.latestLines;
		} finally {
			if (this.scanMutations === mutations) this.scanMutations = null;
		}
	}

	private throwIfIndexCancelled(): void {
		const plugin = this.plugin as { __epochCancelRequestedAt?: { index?: number } };
		if ((plugin?.__epochCancelRequestedAt?.index ?? 0) > 0) {
			throw Object.assign(new Error("EPOCH_CANCELLED"), { code: "EPOCH_CANCELLED" });
		}
	}

	async processFile(file: TFile, options: ProcessOptions = {}) {
		try {
			await processFileInternal(this.getPipeline(), file, options);
		} finally {
			this.diskSnapshotRevision++;
		}
	}

	public setFileReviewStateForAllRecords(path: string, reviewState: "draft" | "reviewed"): boolean {
		return setFileReviewStateForAllRecords(this, path, reviewState);
	}

	public setFileReviewStateForAllRecordsPreserveHidden(path: string, reviewState: "draft" | "reviewed"): boolean {
		return setFileReviewStateForAllRecordsPreserveHidden(this, path, reviewState);
	}

	public clearFileReviewOverrides(path: string): boolean {
		return clearFileReviewOverrides(this, path);
	}

	public setFileHidden(path: string, hidden: boolean): boolean {
		return setFileHidden(this, path, hidden);
	}

	public isFileHidden(path: string): boolean {
		return isFileHidden(this, path);
	}

	public setEntryHidden(target: DateEntry, hidden: boolean): boolean {
		return setEntryHidden(this, target, hidden);
	}

	public setEntryReviewState(target: DateEntry, reviewState: "draft" | "reviewed"): boolean {
		return setEntryReviewState(this, target, reviewState);
	}

	public toggleFileVisibility(path: string): "hidden" | "visible" | null {
		return toggleFileVisibility(this, path);
	}

	public toggleFileReviewState(path: string): "draft" | "reviewed" | null {
		return toggleFileReviewState(this, path);
	}

	public getFileMarkColor(path: string): number | null {
		return getFileMarkColor(this, path);
	}

	public getFileMarkHex(path: string): string {
		return getFileMarkHex(this, path);
	}

	public cycleFileMarkColor(path: string): boolean {
		return cycleFileMarkColor(this, path);
	}

	public clearEntryAiSummary(target: DateEntry): boolean {
		return clearEntryAiSummary(this, target);
	}

	public clearFileSummaryState(path: string): boolean {
		return clearFileSummaryState(this, path);
	}

	public isFileKnown(path: string): boolean {
		return isFileKnown(this, path);
	}

	public setFileMarkColor(path: string, markColor: number | null): boolean {
		return setFileMarkColor(this, path, markColor);
	}

	public setEntryPinned(target: DateEntry, pinned: boolean): boolean {
		return setEntryPinned(this, target, pinned);
	}

	public isFilePinned(path: string): boolean {
		return isFilePinned(this, path);
	}

	public setFilePinned(path: string, pinned: boolean): boolean {
		return setFilePinned(this, path, pinned);
	}

	public getIndexedPaths(): string[] {
		return getIndexedPaths(this);
	}

	public getFileIndexData(path: string): FileIndexData | null {
		return getFileIndexData(this, path);
	}

	public getFileEmbeddingTerm(path: string): string {
		return getFileEmbeddingTerm(this, path);
	}

	public setFileEmbeddingTerm(path: string, term: string): boolean {
		return setFileEmbeddingTerm(this, path, term);
	}

	removeFile(path: string) {
		this.diskSnapshotRevision++;
		removeFile(this, path);
	}

	clearTrackedChanges(): boolean {
		return clearTrackedChanges(this);
	}

	clearTrackedChangesForPath(path: string): boolean {
		return clearTrackedChangesForPath(this, path);
	}

	prepareTrackedBaseline(): void {
		this.diskSnapshotRevision++;
		prepareTrackedBaseline(this);
	}

	resetTrackedBaseline(): boolean {
		return resetTrackedBaseline(this);
	}

	hasTrackedChanges(): boolean {
		return hasTrackedChanges(this);
	}

	async renameFile(oldPath: string, newPath: string) {
		this.diskSnapshotRevision++;
		try {
			await renameFile(this, oldPath, newPath);
		} finally {
			this.diskSnapshotRevision++;
		}
	}

	private buildFileDateEntry(
		file: TFile,
		lines: string[],
		date: string,
		isText: boolean,
		source: DateSource
	): FileDateEntry {
		const plugin = this.plugin as EpochPlugin;
		const text = isText ? lines.join("\n") : "";
		const baseSummary = resolveSummaryForFile(plugin, file.path, text, {
			includeFileName: false
		});
		const summary = baseSummary || "";
		return {
			date,
			file: file.path,
			blockStart: 0,
			blockEnd: Math.max(0, lines.length - 1),
			summary,
			source
		};
	}

	private buildNamedDateEntries(file: TFile, lines: string[], isMd: boolean): { anchor: FileDateEntry | null; rangeEntries: FileDateEntry[] } {
		const pluginRuntime = this.plugin as EpochPlugin;
		const format = typeof pluginRuntime.getDailyNoteFormat === "function"
			? String(pluginRuntime.getDailyNoteFormat() || "").trim()
			: "YYYY-MM-DD";
		const fromFormat = format ? parseDateFromDailyNoteFormat(file.basename, format) : null;
		if (fromFormat) {
			return { anchor: this.buildFileDateEntry(file, lines, fromFormat, isMd, "namedate"), rangeEntries: [] };
		}
		const parsed = parseAnyDates(file.basename);
		if (parsed.length === 0) return { anchor: null, rangeEntries: [] };
		if (parsed.length === 1) {
			return { anchor: this.buildFileDateEntry(file, lines, parsed[0], isMd, "namedate"), rangeEntries: [] };
		}
		// Filename date range: use the first (fromDate) as the anchor.
		// The rest remain as range entries so the note appears on all range days.
		const anchor = this.buildFileDateEntry(file, lines, parsed[0], isMd, "namedate");
		const rangeEntries = parsed.slice(1).map(d => {
			const entry = this.buildFileDateEntry(file, lines, d, isMd, "namedate");
			(entry as FileDateEntry & { namedDateRange?: boolean }).namedDateRange = true;
			return entry;
		});
		return { anchor, rangeEntries };
	}

	private buildContentDates(file: TFile, lines: string[]): FileDateEntry[] {
		const plugin = this.plugin as EpochPlugin;
		const parseDatesInFrontmatter = plugin.settings?.parseDatesInFrontmatter === true;
		const datePropertyKey = getYamlDatePropertyKey(plugin);
		const datePropertyLineRe = new RegExp(`^${datePropertyKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`, "i");
		const datePropertyKeyLower = String(datePropertyKey).toLowerCase();
		try {
			const rawText = Array.isArray(lines) && lines.length > 0 ? lines.slice(0, 250).join("\n") : "";
			const suppression = resolveFrontmatterSuppressionFlags(plugin, file, rawText);
			if (suppression.noparsed) return [];
		} catch {
			// ignore
		}
		const entries: FileDateEntry[] = [];
		const frontmatterSeen = new Set<string>();
		const scanStart = (() => {
			if (!Array.isArray(lines) || lines.length === 0) return 0;
			const firstRaw = String(lines[0] ?? "");
			const first = firstRaw.replace(/^\uFEFF/, "").trim();
			if (first !== "---") return 0;
			for (let i = 1; i < lines.length; i++) {
				const trimmed = String(lines[i] ?? "").trim();
				if (trimmed === "---" || trimmed === "...") {
					return i + 1;
				}
			}
			return 0;
		})();

		const pickAnchorLine = (): number => {
			if (!Array.isArray(lines) || lines.length === 0) return 0;
			const start = Math.max(0, Math.min(scanStart, lines.length - 1));
			for (let i = start; i < lines.length; i++) {
				if (String(lines[i] ?? "").trim()) return i;
			}
			if (scanStart > 0) {
				const end = Math.max(1, Math.min(scanStart - 1, lines.length));
				for (let i = end - 1; i >= 1; i--) {
					if (String(lines[i] ?? "").trim()) return i;
				}
			}
			return start;
		};

		const addFrontmatterTokenDates = (token: string, preferredLineIndex?: number) => {
			const dates = parseAnyDates(token);
			if (dates.length === 0) return;
			const anchorLine = (() => {
				if (typeof preferredLineIndex === "number" && Number.isFinite(preferredLineIndex)) {
					const idx = Math.max(0, Math.min(lines.length - 1, Math.floor(preferredLineIndex)));
					if (String(lines[idx] ?? "").trim()) return idx;
				}
				return pickAnchorLine();
			})();
			for (const date of dates) {
				if (frontmatterSeen.has(date)) continue;
				frontmatterSeen.add(date);
				const raw = String(lines[anchorLine] ?? "");
				const summaryText = stripDatesFromContentSummaryText(raw);
				entries.push({
					date,
					file: file.path,
					blockStart: anchorLine,
					blockEnd: anchorLine,
					summary: resolveSummaryForFile(plugin, file.path, summaryText),
					source: "content",
					fromFrontmatter: true
				});
			}
		};

		if (parseDatesInFrontmatter && scanStart > 0) {
			const end = Math.max(1, Math.min(scanStart - 1, lines.length));
			for (let i = 1; i < end; i++) {
				const line = String(lines[i] ?? "");
				if (!line.trim()) continue;
				// Do not index the configured anchor frontmatter date key as a parsed/content date.
				// Other YAML keys may still emit frontmatter-derived parsed/content dates.
				if (datePropertyLineRe.test(line)) continue;
				addFrontmatterTokenDates(line, i);
			}
		}

		// Include dates found in YAML frontmatter (via Obsidian metadata cache).
		if (parseDatesInFrontmatter) {
			try {
				const cache = plugin.app.metadataCache.getFileCache(file);
				const fm: unknown = cache?.frontmatter ?? null;
				if (fm && typeof fm === "object") {
					const tokens = frontmatterToIndexTokens(fm, {
						excludeKeys: ["repeat", "recur", datePropertyKeyLower]
					});
					if (tokens.length > 0) {
						for (const tok of tokens) {
							const raw = String(tok ?? "");
							const sep = raw.indexOf(":");
							const keyPath = sep >= 0 ? raw.slice(0, sep).trim() : "";
							// Raw YAML line scanning already covers top-level scalar keys.
							// Restrict metadata-cache fallback token parsing to nested paths,
							// which avoids cache-normalized date values introducing phantom dates.
							if (!keyPath || !keyPath.includes(".")) continue;
							addFrontmatterTokenDates(raw);
						}
					}
				}
			} catch {
				// ignore
			}
		}

		for (let i = scanStart; i < lines.length; i++) {
			const rawLine = lines[i] ?? "";
			const trimmed = rawLine.trim();
			if (!trimmed) continue;
			const dates = parseAnyDates(rawLine);
			if (dates.length === 0) continue;
			const summaryText = stripDatesFromContentSummaryText(rawLine) || trimmed;
			for (const date of dates) {
				entries.push({
					date,
					file: file.path,
					blockStart: i,
					blockEnd: i,
					summary: resolveSummaryForFile(plugin, file.path, summaryText),
					source: "content"
				});
			}
		}

		return mergeConsecutiveEntries(plugin, entries, lines);
	}

	private updateTrackedDates(file: TFile, data: FileIndexData, lines: string[]) {
		updateTrackedDatesInternal(this.getPipeline(), file, data, lines);
	}

	private isDateBefore(a: string | null | undefined, b: string | null | undefined): boolean {
		if (!a || !b) return false;
		return a < b;
	}

	private updateAggregatedEntries(filePath: string, options: AggregatedEntryOptions = {}) {
		this.diskSnapshotRevision++;
		this.scanMutations?.add(filePath);
		updateAggregatedEntriesInternal(this.getPipeline(), filePath, options);
	}

	private normalizeFileIndexData(data: StoredFileIndexData): FileIndexData {
		type RecurRuntime = {
			raw?: unknown;
			rrule?: unknown;
			kind?: unknown;
			line?: unknown;
			from?: unknown;
			until?: unknown;
			count?: unknown;
		};
		type StoredFileRuntime = StoredFileIndexData & {
			recurReviewedDates?: unknown;
			recurReviewedDatesUpdatedAt?: unknown;
			contentHash?: unknown;
			bodyHash?: unknown;
			embeddingTerm?: unknown;
			noparsed?: unknown;
			notracked?: unknown;
			recurHiddenDates?: unknown;
			recurHiddenDatesUpdatedAt?: unknown;
			recur?: RecurRuntime | null;
			indexedMtimeMs?: unknown;
			indexedSize?: unknown;
			anchorUsesMdate?: unknown;
			markColorHex?: unknown;
		};
		const rawData = data as StoredFileRuntime;
		const recurReviewedDates = (() => {
			try {
				const raw: unknown = rawData.recurReviewedDates;
				if (!Array.isArray(raw)) return [];
				const out: string[] = [];
				for (const v of raw) {
					const s = String(v || "").trim();
					if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) continue;
					out.push(s);
				}
				return out;
			} catch {
				return [];
			}
		})();
		const normalizeReviewStateUpdatedAt = (value: unknown): number | undefined => {
			const updatedAt = Number(value);
			return Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : undefined;
		};
		const recurReviewedDatesUpdatedAt = normalizeReviewStateUpdatedAt(rawData.recurReviewedDatesUpdatedAt);
		const recurHiddenDatesUpdatedAt = normalizeReviewStateUpdatedAt(rawData.recurHiddenDatesUpdatedAt);
		const contentHashRaw = typeof rawData.contentHash === "string" ? String(rawData.contentHash) : "";
		const contentHash = contentHashRaw.trim() ? contentHashRaw : undefined;
		const bodyHashRaw = typeof rawData.bodyHash === "string" ? String(rawData.bodyHash) : "";
		const bodyHash = bodyHashRaw.trim() ? bodyHashRaw : undefined;

		const embeddingTermRaw = typeof rawData.embeddingTerm === "string" ? String(rawData.embeddingTerm) : "";
		const embeddingTerm = embeddingTermRaw.trim();
		const tracked = cloneTrackedDates(data.trackedDates);
		const cdate = data.cdate ?? null;
		const namedDate = data.namedDate ?? null;
		const dateProp = data.dateProp ?? null;
		const content = Array.isArray(data.contentDates)
			? data.contentDates.map(entry => ({ ...entry }))
			: [];
		const trackedSnapshot = normalizeSnapshotValue(
			typeof data.trackedSnapshot === "string" ? data.trackedSnapshot : null
		);
		const trackedSnapshotDate =
			typeof data.trackedSnapshotDate === "string" ? data.trackedSnapshotDate : null;
		const trackedBaselineSnapshot = normalizeSnapshotValue(
			typeof data.trackedBaselineSnapshot === "string" ? data.trackedBaselineSnapshot : null
		);
		const trackedBaselineDate = typeof data.trackedBaselineDate === "string" ? data.trackedBaselineDate : null;
		const markColorRaw = Number((data as { markColor?: number | null }).markColor ?? NaN);
		const markColor = Number.isFinite(markColorRaw)
			? Math.max(1, Math.min(MAX_MARK_COLORS, Math.floor(markColorRaw)))
			: undefined;
		const markColorHexRaw = typeof rawData.markColorHex === "string" ? String(rawData.markColorHex).trim() : "";
		const markColorHex = markColorHexRaw || undefined;
		const anchorUsesMdate = rawData.anchorUsesMdate === true;
		const pinnedFile = normalizePinMode(data.pinnedFile);
		const noparsed = rawData.noparsed === true;
		const notracked = rawData.notracked === true;
		const recurHiddenDates = (() => {
			try {
				const raw: unknown = rawData.recurHiddenDates;
				if (!Array.isArray(raw)) return [];
				const out: string[] = [];
				for (const v of raw) {
					const s = String(v || "").trim();
					if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) continue;
					out.push(s);
				}
				return out;
			} catch {
				return [];
			}
		})();
		const recur = (() => {
			const raw = rawData.recur;
			if (!raw || typeof raw !== "object") return null;
			const r = String(raw.raw ?? "").trim();
			const rule = String(raw.rrule ?? "").trim();
			const kindRaw = String(raw.kind ?? "");
			const kind: "rrule" | "friendly" = (kindRaw === "rrule" || kindRaw === "friendly") ? kindRaw : "friendly";
			const lineRaw = Number(raw.line ?? 0);
			const line = Number.isFinite(lineRaw) ? Math.max(0, Math.floor(lineRaw)) : 0;
			const from = typeof raw.from === "string" ? String(raw.from) : undefined;
			const until = typeof raw.until === "string" ? String(raw.until) : undefined;
			const countRaw = Number(raw.count ?? NaN);
			const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.floor(countRaw) : undefined;
			if (!r || !rule) return null;
			return { raw: r, rrule: rule, kind, line, from, until, count };
		})();
		const indexedMtimeMsRaw = Number(rawData.indexedMtimeMs);
		const indexedMtimeMs = Number.isFinite(indexedMtimeMsRaw) && indexedMtimeMsRaw > 0
			? indexedMtimeMsRaw
			: undefined;
		const indexedSizeRaw = Number(rawData.indexedSize);
		const indexedSize = Number.isFinite(indexedSizeRaw) && indexedSizeRaw >= 0
			? indexedSizeRaw
			: undefined;
		return {
			cdate: cdate ? { ...cdate } : null,
			namedDate: namedDate ? { ...namedDate } : null,
			dateProp: dateProp ? { ...dateProp } : null,
			contentDates: content,
			noparsed,
			trackedDates: tracked,
			notracked,
			trackedSnapshot,
			trackedSnapshotDate,
			trackedBaselineSnapshot,
			trackedBaselineDate,
			anchorUsesMdate,
			indexedMtimeMs,
			indexedSize,
			contentHash,
			bodyHash,
			embeddingTerm: embeddingTerm || undefined,
			markColor,
			markColorHex,
			pinnedFile,
			recur,
			recurHiddenDates,
			recurHiddenDatesUpdatedAt,
			recurReviewedDates,
			recurReviewedDatesUpdatedAt
		};
	}

	private buildMergedDates(data: FileIndexData): FileDateEntry[] {
		const plugin = this.plugin as EpochPlugin;
		const content = data.contentDates ?? [];
		const tracked: FileDateEntry[] = [];
		const summaryWords = Math.max(0, plugin.settings?.summaryWordsCount ?? 0);
		const summaryDisabled = summaryWords <= 0;
		if (isTrackChangesConfigured(plugin)) {
			for (const dateKey of Object.keys(data.trackedDates)) {
				tracked.push(...data.trackedDates[dateKey]);
			}
		}

		const combined = [...content, ...tracked].filter(entry => {
			if (summaryDisabled && entry.source === "content") return true;
			const trimmed = (entry.summary || "").trim();
			if (trimmed.length > 0) return true;
			return entry.source === "tracked" || entry.source === "namedate" || entry.source === "dateprop";
		});

		return combined.sort((a, b) => a.blockStart - b.blockStart);
	}

	private today(): Date {
		const d = new Date();
		d.setHours(0, 0, 0, 0);
		return d;
	}

	private readFileContent(file: TFile, reason?: ProcessOptions["reason"]): Promise<string> {
		const plugin = this.plugin as EpochPlugin;
		if (reason === "track" || reason === "modify") {
			const view = plugin.app.workspace.getActiveViewOfType?.(MarkdownView);
			if (view?.file?.path === file.path) {
				try {
					const live = view.editor?.getValue?.();
					if (typeof live === "string") return Promise.resolve(live);
				} catch (err) {
					void err;
				}
			}
		}
		return plugin.app.vault.read(file);
	}
}
