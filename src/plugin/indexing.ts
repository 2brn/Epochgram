import { Notice, Platform, TFile } from "obsidian";
import type { SerializedEpochIndex } from "../indexer/types";
import type { EpochPlugin } from "../main";
import { beginIndexRefresh, clearEpochProgress, setEpochProgress } from "./progress";
import { hydrateTimelineSearchIndexFromLoadedState } from "./timeline-search-hydration";
import { bumpTimelineSearchIndexVersion, loadTimelineSearchCache, saveTimelineSearchCache } from "./timeline-search-cache";
import { scheduleTimelineSearchRebuild } from "./search-rebuild-scheduler";
interface IndexOperationOptions { skipEnsure?: boolean; suppressNotices?: boolean; rebuildSearch?: boolean; }
export interface IndexingMethods {
	rebuildIndexWithProgress(options?: IndexOperationOptions): Promise<void>;
	refreshIndexSmartWithProgress(options?: IndexOperationOptions): Promise<void>;
	runIndexOperation(mode: "rebuild" | "refresh", options?: IndexOperationOptions): Promise<void>;
	ensureIndexLoaded(): Promise<void>;
	maybeIndexOpenedFile(file: TFile): Promise<void>;
	initializeIndex(): Promise<boolean>;
	loadIndexFromDisk(): Promise<SerializedEpochIndex | undefined>;
	indexHasContent(serialized: SerializedEpochIndex | undefined): boolean;
	getIndexableFiles(): TFile[];
	removePathsFromIndex(paths: string[]): boolean;
}
type Runtime = EpochPlugin & {
	__epochStartupIndexPromise?: Promise<void>;
	__epochUnloaded?: boolean;
	__epochIndexOperationPromise?: Promise<void>;
	__epochCancelRequestedAt?: { index?: number };
	__epochTimelineSearchFocusToken?: number;
	__epochInheritedMarkStartupScheduled?: boolean;
	__epochIndexOnOpenInFlight?: Set<string>;
	__epochIndexOnOpenDirtyRevision?: number;
};
export const indexingMethods: IndexingMethods = {
	async rebuildIndexWithProgress(this: EpochPlugin, options) { await this.runIndexOperation("rebuild", options); },
	async refreshIndexSmartWithProgress(this: EpochPlugin, options) { await this.runIndexOperation("refresh", options); },
	async runIndexOperation(this: EpochPlugin, mode, options = {}) {
		const runtime = this as Runtime;
		if (!options.skipEnsure && runtime.__epochStartupIndexPromise) await runtime.__epochStartupIndexPromise;
		if (runtime.__epochUnloaded) return;
		if (runtime.__epochIndexOperationPromise) return runtime.__epochIndexOperationPromise;
		if (!options.skipEnsure) await this.ensureIndexLoaded();
		if (runtime.__epochIndexOperationPromise) return runtime.__epochIndexOperationPromise;
		this.refreshExcludedMatchers();
		if (this.indexReady) await this.waitForExcludedSync();
		if (!options.skipEnsure) while (this.indexLoadPromise) {
			if (runtime.__epochIndexOperationPromise) return runtime.__epochIndexOperationPromise;
			await this.ensureIndexLoaded();
		}
		if (runtime.__epochIndexOperationPromise) return runtime.__epochIndexOperationPromise;
		const rebuildSearch = options.rebuildSearch !== false;
		const started = Date.now();
		const showMobileProgress = Platform.isMobile && mode === "rebuild" && !options.skipEnsure;
		let mobileProgress: Notice | undefined, lastProgressAt = -Infinity;
		const progress = (processed: number, total: number) => {
			if (options.suppressNotices || runtime.__epochUnloaded) return;
			const now = Date.now();
			if (now - lastProgressAt < 150 && processed !== total) return;
			const text = `Indexing… ${processed}/${total}`;
			if (showMobileProgress) {
				if (mobileProgress) mobileProgress.setMessage(`Epochgram: ${text}`);
				else mobileProgress = new Notice(`Epochgram: ${text}`, 0);
			} else if (Platform.isDesktop && now - started >= 1000) setEpochProgress(this, "index", text);
			else return;
			lastProgressAt = now;
		};
		const finishRefresh = beginIndexRefresh(this);
		this.indexReady = false;
		const operation = Promise.resolve().then(async () => {
			try {
				try {
					const files = this.getIndexableFiles();
					if (mode === "rebuild") await this.indexer.rebuildAll(files, progress, { rebuildSearch });
					else await this.indexer.reprocessAll(files, progress, { rebuildSearch });
					if (runtime.__epochUnloaded) throw new Error("EPOCH_CANCELLED");
				} catch (error) {
					if (error instanceof Error && error.message === "EPOCH_CANCELLED") return;
					throw error;
				}
				// Computation is complete; committing caches is not cancellable.
				finishRefresh();
				clearEpochProgress(this, "index");
				mobileProgress?.setMessage("Epochgram: Saving index…");
				await this.persist({ skipEnsure: true });
				this.indexReady = true;
				if (rebuildSearch) {
					await saveTimelineSearchCache(this);
					if (mode === "rebuild") runtime.__epochTimelineSearchFocusToken = Number(runtime.__epochTimelineSearchFocusToken ?? 0) + 1;
				}
				if (!options.suppressNotices && !runtime.__epochUnloaded) new Notice(mode === "rebuild" ? "Epochgram index rebuilt" : "Epochgram index refreshed");
			} finally {
				this.indexReady = true;
				if (runtime.__epochCancelRequestedAt) delete runtime.__epochCancelRequestedAt.index;
				mobileProgress?.hide();
				finishRefresh();
				clearEpochProgress(this, "index");
				if (!runtime.__epochUnloaded) { this.scheduleInheritedMarkRecompute("index"); this.refreshEpochViews(); }
			}
		});
		this.indexLoadPromise = runtime.__epochIndexOperationPromise = operation;
		try { await operation; }
		finally {
			if (this.indexLoadPromise === operation) this.indexLoadPromise = null;
			if (runtime.__epochIndexOperationPromise === operation) delete runtime.__epochIndexOperationPromise;
		}
	},
	async ensureIndexLoaded(this: EpochPlugin) {
		const runtime = this as Runtime;
		const pending = runtime.__epochStartupIndexPromise ?? this.indexLoadPromise;
		if (pending) await pending;
		if (runtime.__epochUnloaded) return;
		if (!runtime.__epochInheritedMarkStartupScheduled) { runtime.__epochInheritedMarkStartupScheduled = true; this.scheduleInheritedMarkRecompute("startup"); }
	},
	async maybeIndexOpenedFile(this: EpochPlugin, file) {
		const path = file?.path;
		if (!path || !this.shouldIndexFile(file)) return;
		const runtime = this as Runtime;
		const pending = runtime.__epochIndexOnOpenInFlight ??= new Set();
		if (pending.has(path)) return;
		pending.add(path);
		try {
			await this.ensureIndexLoaded(); await this.waitForExcludedSync();
			if (runtime.__epochUnloaded || file.path !== path || !this.shouldIndexFile(file)) return;
			if (!this.indexer.isFileKnown(path)) {
				const finishRefresh = beginIndexRefresh(this);
				try {
					await this.indexer.processFile(file, { reason: "open" });
					runtime.__epochIndexOnOpenDirtyRevision = this.indexer.revision;
				} finally { finishRefresh(); }
			}
			// A known file can still have unsaved changes if an earlier save failed.
			const dirtyRevision = runtime.__epochIndexOnOpenDirtyRevision;
			if (dirtyRevision === undefined) return;
			await this.persist({ skipEnsure: true });
			if (runtime.__epochIndexOnOpenDirtyRevision === dirtyRevision) delete runtime.__epochIndexOnOpenDirtyRevision;
			if (!runtime.__epochUnloaded) this.refreshEpochViews();
		} finally { pending.delete(path); }
	},
	async initializeIndex(this: EpochPlugin) {
		const finishRefresh = beginIndexRefresh(this);
		try {
			const disk = await this.loadIndexFromDisk();
			await this.indexer.load(disk);
			if (disk && !await loadTimelineSearchCache(this)) {
				hydrateTimelineSearchIndexFromLoadedState(this);
				if (Platform.isDesktop) scheduleTimelineSearchRebuild(this);
			}
			bumpTimelineSearchIndexVersion(this);
			await this.updateIndexFileStat();
			return this.indexHasContent(disk);
		} catch {
			await this.indexer.load(undefined); return false;
		} finally { finishRefresh(); }
	},
	async loadIndexFromDisk(this: EpochPlugin) {
		try {
			if (!await this.app.vault.adapter.exists(this.indexFilePath)) return undefined;
			const parsed = JSON.parse(await this.app.vault.adapter.read(this.indexFilePath)) as SerializedEpochIndex;
			return parsed?.files && parsed?.dates ? parsed : undefined;
		} catch { return undefined; }
	},
	indexHasContent(serialized) { return !!serialized?.dates && Object.keys(serialized.dates).length > 0; },
	getIndexableFiles(this: EpochPlugin) { return this.app.vault.getFiles().filter(file => this.shouldIndexFile(file)); },
	removePathsFromIndex(this: EpochPlugin, paths) {
		let changed = false;
		for (const path of paths) if (this.indexer.isFileKnown(path)) { this.indexer.removeFile(path); changed = true; }
		return changed;
	}
};
