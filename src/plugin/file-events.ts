import { TAbstractFile, TFile } from "obsidian";
import type { EpochPlugin } from "../main";
import { markTimelineSearchIndexDirty, saveTimelineSearchCache, scheduleTimelineSearchCacheSave } from "./timeline-search-cache";
import { editorQuietDelay, recordEditorActivity } from "./editor-activity";
import { pendingTimelineNoteOpen } from "./timeline-note-open";
import { createWorkSlicer } from "../indexer/work-slice";
import { normalizeSnapshotValue } from "../indexer/snapshot-helpers";
import { computeTextHash } from "../utils";
import { isTrackChangesEffective } from "./pro-feature-state";

const EDIT_PROCESS_DEFER_MS = 900;
const EDIT_PERSIST_DEFER_MS = 1800;
const EDIT_REFRESH_DEFER_MS = 700;

type DeferredProcessReason = "modify" | "track";
type MaintenanceQueue = "__epochEditProcessInFlight" | "__epochIndexResyncInFlight" | "__epochEditPersistInFlight";

type FileIndexDataLike = {
	indexedMtimeMs?: number;
	indexedSize?: number;
	contentHash?: string;
};

type TimelineSearchIndexLike = {
	removeById?: (id: string) => boolean;
};

type FileEventPluginState = EpochPlugin & {
	__epochDeferredIndexResync?: Set<string>;
	__epochDeferredIndexResyncForce?: Set<string>;
	__epochDeferredIndexResyncTimer?: number | null;
	__epochDeferredEditProcess?: Set<string>;
	__epochDeferredEditReasonByPath?: Map<string, DeferredProcessReason>;
	__epochDeferredEditProcessTimer?: number | null;
	__epochEditProcessInFlight?: Promise<void>;
	__epochIndexResyncInFlight?: Promise<void>;
	__epochEditPersistInFlight?: Promise<void>;
	__epochVaultMutationsInFlight?: Set<Promise<void>>;
	__epochDeferredEditPersistTimer?: number | null;
	__epochDeferredEditPersistPending?: boolean;
	__epochDeferredEditRefreshTimer?: number | null;
	__epochDeferredEditRefreshForceSemanticRelated?: boolean;
	timelineSearchIndex?: TimelineSearchIndexLike;
	maybeIndexOpenedFile?: (file: TFile) => Promise<void>;
	queueVectorUpdate?: (path: string) => void;
	queueTermSimilarityUpdate?: (path: string) => void;
	removeVector?: (path: string) => Promise<void>;
	removeTermSimilarity?: (path: string) => Promise<void>;
	renameVector?: (oldPath: string, newPath: string) => Promise<void>;
	renameTermSimilarity?: (oldPath: string, newPath: string) => Promise<void>;
};

function state(plugin: EpochPlugin): FileEventPluginState {
	return plugin;
}

function runMaintenance(plugin: EpochPlugin, key: MaintenanceQueue, run: () => Promise<void>): Promise<void> {
	const pluginState = state(plugin);
	const prior = pluginState[key] ?? Promise.resolve();
	const task = prior.then(run, run).finally(() => {
		if (pluginState[key] === task) delete pluginState[key];
	});
	pluginState[key] = task;
	return task;
}

function trackVaultMutation(plugin: EpochPlugin, run: () => Promise<void>): Promise<void> {
	const pending = state(plugin).__epochVaultMutationsInFlight ??= new Set();
	const task = run().finally(() => { pending.delete(task); });
	pending.add(task);
	return task;
}

function getIndexData(plugin: EpochPlugin, path: string): FileIndexDataLike | null {
	if (typeof plugin.indexer?.getFileIndexData !== "function") return null;
	const data = plugin.indexer.getFileIndexData(path) as unknown;
	if (!data || typeof data !== "object") return null;
	return data;
}

async function shouldSkipUnchangedModify(plugin: EpochPlugin, file: TFile, force: boolean): Promise<boolean> {
	if (force) return false;
	if (typeof plugin.indexer?.isFileKnown !== "function" || !plugin.indexer.isFileKnown(file.path)) return false;

	try {
		const prev = getIndexData(plugin, file.path);
		const prevMtime = Number(prev?.indexedMtimeMs);
		const prevSize = Number(prev?.indexedSize);
		const curMtime = Number(file.stat.mtime);
		const curSize = Number(file.stat.size);
		if (
			Number.isFinite(prevMtime) && Number.isFinite(prevSize) &&
			Number.isFinite(curMtime) && Number.isFinite(curSize) &&
			prevMtime > 0 && prevSize >= 0 &&
			curMtime > 0 && curSize >= 0 &&
			prevMtime === curMtime && prevSize === curSize
		) {
			return true;
		}
	} catch {
		// ignore
	}

	try {
		const prev = getIndexData(plugin, file.path);
		const prevHash = typeof prev?.contentHash === "string" ? prev.contentHash.trim() : "";
		const ext = String(file.extension || "").toLowerCase();
		if (prevHash && ext && (ext === "md" || ext === "txt" || ext === "markdown" || ext === "mdown" || ext === "mkd" || ext === "mdx")) {
			const raw = await plugin.app.vault.read(file);
			const normalized = normalizeSnapshotValue(raw) ?? "";
			const curHash = computeTextHash(normalized);
			if (curHash === prevHash) {
				return true;
			}
		}
	} catch {
		// ignore
	}

	return false;
}

function scheduleDeferredEditPersist(plugin: EpochPlugin, delayMs = EDIT_PERSIST_DEFER_MS): void {
	const pluginState = state(plugin);
	try {
		pluginState.__epochDeferredEditPersistPending = true;
		const prior = pluginState.__epochDeferredEditPersistTimer;
		if (prior != null) {
			try {
				window.clearTimeout(prior);
			} catch {
				// ignore
			}
		}
		pluginState.__epochDeferredEditPersistTimer = window.setTimeout(() => {
			try {
				pluginState.__epochDeferredEditPersistTimer = null;
			} catch {
				// ignore
			}
			void runMaintenance(plugin, "__epochEditPersistInFlight", () => persistPendingEdits(plugin, true));
		}, delayMs);
	} catch {
		// ignore
	}
}

async function persistPendingEdits(plugin: EpochPlugin, background: boolean): Promise<void> {
	const pluginState = state(plugin);
	try {
		if (pluginState.__epochDeferredEditPersistPending !== true) return;
		if (plugin.indexLoadPromise || plugin.indexReady === false) {
			scheduleDeferredEditPersist(plugin);
			return;
		}
		const quietDelay = background ? editorQuietDelay(plugin) : 0;
		if (quietDelay > 0) {
			scheduleDeferredEditPersist(plugin, quietDelay);
			return;
		}
		const timer = pluginState.__epochDeferredEditPersistTimer;
		if (timer != null) window.clearTimeout(timer);
		pluginState.__epochDeferredEditPersistTimer = null;
		pluginState.__epochDeferredEditPersistPending = false;
	} catch {
		return;
	}
	try {
		await plugin.persist({ skipEnsure: true, skipSettings: true });
	} catch {
		try {
			pluginState.__epochDeferredEditPersistPending = true;
		} catch {
			// ignore
		}
		scheduleDeferredEditPersist(plugin);
	}
}

function scheduleDeferredEditRefresh(plugin: EpochPlugin, delayMs = EDIT_REFRESH_DEFER_MS): void {
	const pluginState = state(plugin);
	try {
		const prior = pluginState.__epochDeferredEditRefreshTimer;
		if (prior != null) {
			try {
				window.clearTimeout(prior);
			} catch {
				// ignore
			}
		}
		pluginState.__epochDeferredEditRefreshTimer = window.setTimeout(() => {
			try {
				pluginState.__epochDeferredEditRefreshTimer = null;
			} catch {
				// ignore
			}
			flushDeferredEditRefresh(plugin);
		}, delayMs);
	} catch {
		// ignore
	}
}

export function scheduleIndexMaintenance(plugin: EpochPlugin): void {
	scheduleDeferredEditPersist(plugin);
	scheduleDeferredEditRefresh(plugin);
}

function flushDeferredEditRefresh(plugin: EpochPlugin): void {
	if (plugin.indexLoadPromise || plugin.indexReady === false) {
		scheduleDeferredEditRefresh(plugin);
		return;
	}
	const quietDelay = editorQuietDelay(plugin);
	if (quietDelay > 0) {
		scheduleDeferredEditRefresh(plugin, quietDelay);
		return;
	}
	const pluginState = state(plugin);
	let forceSemanticRelated = false;
	try {
		forceSemanticRelated = pluginState.__epochDeferredEditRefreshForceSemanticRelated === true;
		pluginState.__epochDeferredEditRefreshForceSemanticRelated = false;
	} catch {
		forceSemanticRelated = false;
	}
	try {
		if (forceSemanticRelated) {
			plugin.refreshEpochViews({ forceSemanticRelated: true });
			return;
		}
		plugin.refreshEpochViews();
	} catch {
		// ignore
	}
}

function deferEditProcess(plugin: EpochPlugin, path: string, reason: DeferredProcessReason): void {
	try {
		const pluginState = state(plugin);
		if (!(pluginState.__epochDeferredEditProcess instanceof Set)) {
			pluginState.__epochDeferredEditProcess = new Set<string>();
		}
		if (!(pluginState.__epochDeferredEditReasonByPath instanceof Map)) {
			pluginState.__epochDeferredEditReasonByPath = new Map<string, DeferredProcessReason>();
		}
		const normalizedPath = String(path || "").trim();
		if (!normalizedPath) return;
		pluginState.__epochDeferredEditProcess.add(normalizedPath);
		const prev = pluginState.__epochDeferredEditReasonByPath.get(normalizedPath);
		pluginState.__epochDeferredEditReasonByPath.set(
			normalizedPath,
			prev === "track" || reason === "track" ? "track" : "modify"
		);
	} catch {
		// ignore
	}
	void scheduleDeferredEditProcess(plugin);
}

async function scheduleDeferredEditProcess(plugin: EpochPlugin): Promise<void> {
	const pluginState = state(plugin);
	try {
		if (pluginState.__epochDeferredEditProcessTimer != null) return;
	} catch {
		// ignore
	}
	try {
		pluginState.__epochDeferredEditProcessTimer = window.setTimeout(() => {
			try {
				pluginState.__epochDeferredEditProcessTimer = null;
			} catch {
				// ignore
			}
			void flushDeferredEditProcess(plugin).catch(() => undefined);
		}, EDIT_PROCESS_DEFER_MS);
	} catch {
		// ignore
	}
}

function flushDeferredEditProcess(plugin: EpochPlugin, limit = 50): Promise<void> {
	return runMaintenance(plugin, "__epochEditProcessInFlight", () => processDeferredEditBatch(plugin, limit));
}

async function processDeferredEditBatch(plugin: EpochPlugin, limit: number): Promise<void> {
	const pluginState = state(plugin);
	let set: Set<string> | null = null;
	let reasonByPath: Map<string, DeferredProcessReason> | null = null;
	try {
		set = pluginState.__epochDeferredEditProcess ?? null;
		reasonByPath = pluginState.__epochDeferredEditReasonByPath ?? null;
	} catch {
		set = null;
		reasonByPath = null;
	}
	if (!(set instanceof Set) || set.size === 0) return;

	if (plugin.indexLoadPromise || !plugin.indexReady) {
		void scheduleDeferredEditProcess(plugin);
		return;
	}

	const batch = Array.from(set).slice(0, limit);
	let didSomething = false;
	try {
		await plugin.ensureIndexLoaded();
		await plugin.waitForExcludedSync();
		const takeBreak = createWorkSlicer();
		for (const p of batch) {
			const pause = takeBreak();
			if (pause) await pause;
			if (plugin.indexLoadPromise || !plugin.indexReady) break;
			set.delete(p);
			const reason = (() => {
				try {
					return reasonByPath instanceof Map ? (reasonByPath.get(p) ?? "modify") : "modify";
				} catch {
					return "modify";
				}
			})();
			try {
				if (reasonByPath instanceof Map) reasonByPath.delete(p);
			} catch {
				// ignore
			}

			try {
				const abs = plugin.app.vault.getAbstractFileByPath(p);
				if (abs instanceof TFile && plugin.shouldIndexFile(abs)) {
					if (await shouldSkipUnchangedModify(plugin, abs, false)) continue;
					await plugin.indexer.processFile(abs, { reason });
					didSomething = true;
					try {
						pluginState.queueVectorUpdate?.(abs.path);
					} catch {
						// ignore
					}
					try {
						pluginState.queueTermSimilarityUpdate?.(abs.path);
					} catch {
						// ignore
					}
					continue;
				}
			} catch {
				// ignore
			}

			try {
				const removed = plugin.removePathsFromIndex([p]);
				if (removed) didSomething = true;
			} catch {
				// ignore
			}
			try {
				const timelineMutated = pluginState.timelineSearchIndex?.removeById?.(p) === true;
				if (timelineMutated) {
					markTimelineSearchIndexDirty(plugin);
					scheduleTimelineSearchCacheSave(plugin);
				}
			} catch {
				// ignore
			}
		}

		if (didSomething) scheduleIndexMaintenance(plugin);
		else if (pluginState.__epochDeferredEditRefreshForceSemanticRelated) scheduleDeferredEditRefresh(plugin);
	} finally {
		try {
			if (set.size > 0) void scheduleDeferredEditProcess(plugin);
		} catch {
			// ignore
		}
	}
}

function deferIndexResync(plugin: EpochPlugin, path: string, options?: { force?: boolean }): void {
	try {
		const pluginState = state(plugin);
		if (!(pluginState.__epochDeferredIndexResync instanceof Set)) {
			pluginState.__epochDeferredIndexResync = new Set<string>();
		}
		pluginState.__epochDeferredIndexResync.add(String(path || ""));
		if (options?.force) {
			if (!(pluginState.__epochDeferredIndexResyncForce instanceof Set)) {
				pluginState.__epochDeferredIndexResyncForce = new Set<string>();
			}
			pluginState.__epochDeferredIndexResyncForce.add(String(path || ""));
		}
	} catch {
		// ignore
	}
	void scheduleDeferredIndexResync(plugin);
}

async function scheduleDeferredIndexResync(plugin: EpochPlugin): Promise<void> {
	const pluginState = state(plugin);
	try {
		if (pluginState.__epochDeferredIndexResyncTimer != null) return;
	} catch {
		// ignore
	}
	try {
		pluginState.__epochDeferredIndexResyncTimer = window.setTimeout(() => {
			try {
				pluginState.__epochDeferredIndexResyncTimer = null;
			} catch {
				// ignore
			}
			void flushDeferredIndexResync(plugin).catch(() => undefined);
		}, 500);
	} catch {
		// ignore
	}
}

function flushDeferredIndexResync(plugin: EpochPlugin, limit = 50): Promise<void> {
	return runMaintenance(plugin, "__epochIndexResyncInFlight", () => processDeferredResyncBatch(plugin, limit));
}

async function processDeferredResyncBatch(plugin: EpochPlugin, limit: number): Promise<void> {
	const pluginState = state(plugin);
	let set: Set<string> | null = null;
	let forceSet: Set<string> | null = null;
	try {
		set = pluginState.__epochDeferredIndexResync ?? null;
		forceSet = pluginState.__epochDeferredIndexResyncForce ?? null;
	} catch {
		set = null;
		forceSet = null;
	}
	if (!(set instanceof Set) || set.size === 0) return;

	// If the index is still loading, keep deferring.
	if (plugin.indexLoadPromise || !plugin.indexReady) {
		void scheduleDeferredIndexResync(plugin);
		return;
	}

	const batch = Array.from(set).slice(0, limit);
	let didSomething = false;
	try {
		await plugin.ensureIndexLoaded();
		await plugin.waitForExcludedSync();
		const takeBreak = createWorkSlicer();
		for (const p of batch) {
			const pause = takeBreak();
			if (pause) await pause;
			if (plugin.indexLoadPromise || !plugin.indexReady) break;
			const opening = pendingTimelineNoteOpen(plugin.app, p);
			if (opening) await opening;
			if (plugin.indexLoadPromise || !plugin.indexReady) break;
			set.delete(p);
			if (!p) continue;
			try {
				const force = (() => {
					try {
						return forceSet instanceof Set && forceSet.has(p);
					} catch {
						return false;
					}
				})();
				try {
					if (forceSet instanceof Set) forceSet.delete(p);
				} catch {
					// ignore
				}

				const abs = plugin.app.vault.getAbstractFileByPath(p);
				if (abs instanceof TFile && plugin.shouldIndexFile(abs)) {
					if (await shouldSkipUnchangedModify(plugin, abs, force)) continue;
					await plugin.indexer.processFile(abs, { reason: "modify" });
					didSomething = true;
					continue;
				}
			} catch {
				// ignore
			}

			// Remove from index (and also from timeline search index even if the main index never had it).
			try {
				const removed = plugin.removePathsFromIndex([p]);
				if (removed) didSomething = true;
			} catch {
				// ignore
			}
			try {
				if (forceSet instanceof Set) forceSet.delete(p);
			} catch {
				// ignore
			}
			try {
				const timelineMutated = pluginState.timelineSearchIndex?.removeById?.(p) === true;
				if (timelineMutated) {
					markTimelineSearchIndexDirty(plugin);
					scheduleTimelineSearchCacheSave(plugin);
				}
			} catch {
				// ignore
			}
		}

		if (didSomething) scheduleIndexMaintenance(plugin);
	} finally {
		// If more work remains, schedule another flush.
		try {
			if (set.size > 0) void scheduleDeferredIndexResync(plugin);
		} catch {
			// ignore
		}
	}
}

export async function flushFileMaintenance(plugin: EpochPlugin): Promise<void> {
	await plugin.indexLoadPromise?.catch(() => undefined);
	if (plugin.indexReady === false) return;
	const pluginState = state(plugin);
	const mutations = pluginState.__epochVaultMutationsInFlight;
	if (mutations?.size) await Promise.allSettled([...mutations]);
	await flushDeferredIndexResync(plugin, Infinity);
	await flushDeferredEditProcess(plugin, Infinity);
	if (plugin.aiBridgePersistTimer != null) {
		window.clearTimeout(plugin.aiBridgePersistTimer);
		plugin.aiBridgePersistTimer = null;
		pluginState.__epochDeferredEditPersistPending = true;
	}
	await runMaintenance(plugin, "__epochEditPersistInFlight", () => persistPendingEdits(plugin, false));
	await plugin.waitForIndexWrites();
	await saveTimelineSearchCache(plugin);
}

export interface FileEventMethods {
	registerFileEvents(): void;
}

export const fileEventMethods: FileEventMethods = {
	registerFileEvents(this: EpochPlugin): void {
		for (const ref of this.vaultEventRefs) {
			this.app.vault.offref(ref);
		}
		for (const ref of this.workspaceEventRefs) {
			this.app.workspace.offref(ref);
		}
		for (const ref of this.metadataEventRefs) {
			this.app.metadataCache.offref(ref);
		}
		this.vaultEventRefs = [];
		this.workspaceEventRefs = [];
		this.metadataEventRefs = [];

		const createRef = this.app.vault.on("create", async (file: TAbstractFile) => {
			if (!(file instanceof TFile)) return;
			const managedType = this.getManagedFileType(file.path);
			if (managedType) {
				if (managedType === "index" || managedType === "data" || managedType === "vectors" || managedType === "termSimilarity") {
					await this.ensureIndexLoaded();
					await this.waitForExcludedSync();
					await this.pollExternalIndexChanges({
						forceIndex: managedType === "index",
						forceData: true,
						forceVectors: managedType === "vectors",
						forceTermSimilarity: managedType === "termSimilarity"
					});
				}
				return;
			}

			if (this.isPluginDataFile(file.path)) return;

			// During initial index load, Obsidian can emit many file events on large vaults.
			// Avoid queuing heavy work until the index is ready. Startup-created notes that are
			// opened will still be handled via the workspace file-open safeguard.
			if (this.indexLoadPromise || !this.indexReady) {
				try {
					const active = this.app.workspace.getActiveFile();
					if (active && active.path === file.path) {
						void state(this).maybeIndexOpenedFile?.(file);
					}
				} catch {
					// ignore
				}
				deferIndexResync(this, file.path);
				return;
			}
			const createdPath = file.path;
			const opening = pendingTimelineNoteOpen(this.app, createdPath);
			await trackVaultMutation(this, async () => {
				if (opening) await opening;
				await this.ensureIndexLoaded();
				await this.waitForExcludedSync();
				if (opening && (file.path !== createdPath || this.app.vault.getAbstractFileByPath(createdPath) !== file)) return;
				if (!this.shouldIndexFile(file)) {
					const removed = this.removePathsFromIndex([file.path]);
					if (removed) scheduleIndexMaintenance(this);
					return;
				}
				await this.indexer.processFile(file, { reason: "create" });
				scheduleIndexMaintenance(this);
				try {
					state(this).queueVectorUpdate?.(file.path);
				} catch {
					// ignore
				}
				try {
					state(this).queueTermSimilarityUpdate?.(file.path);
				} catch {
					// ignore
				}
			});
		});
		this.registerEvent(createRef);
		this.vaultEventRefs.push(createRef);

		const deleteRef = this.app.vault.on("delete", async (file: TAbstractFile) => {
			if (!(file instanceof TFile)) return;
			const managedType = this.getManagedFileType(file.path);
			if (managedType) {
				if (managedType === "index" || managedType === "data" || managedType === "vectors" || managedType === "termSimilarity") {
					await this.ensureIndexLoaded();
					await this.waitForExcludedSync();
					await this.pollExternalIndexChanges({
						forceIndex: managedType === "index",
						forceData: true,
						forceVectors: managedType === "vectors",
						forceTermSimilarity: managedType === "termSimilarity"
					});
				}
				return;
			}
			if (this.indexLoadPromise || !this.indexReady) {
				deferIndexResync(this, file.path);
				return;
			}
			await trackVaultMutation(this, async () => {
				await this.ensureIndexLoaded();
				await this.waitForExcludedSync();
				if (this.isPluginDataFile(file.path)) return;
				this.indexer.removeFile(file.path);
				scheduleIndexMaintenance(this);
				try {
					await state(this).removeVector?.(file.path);
				} catch {
					// ignore
				}
				try {
					await state(this).removeTermSimilarity?.(file.path);
				} catch {
					// ignore
				}
			});
		});
		this.registerEvent(deleteRef);
		this.vaultEventRefs.push(deleteRef);

		const renameRef = this.app.vault.on(
			"rename",
			async (file: TAbstractFile, oldPath: string) => {
				if (!(file instanceof TFile)) return;
				const newManagedType = this.getManagedFileType(file.path);
				const oldManagedType = this.getManagedFileType(oldPath);
				if (newManagedType || oldManagedType) {
					if (
						newManagedType === "index" ||
						oldManagedType === "index" ||
						newManagedType === "data" ||
						oldManagedType === "data" ||
						newManagedType === "vectors" ||
						oldManagedType === "vectors" ||
						newManagedType === "termSimilarity" ||
						oldManagedType === "termSimilarity"
					) {
						await this.ensureIndexLoaded();
						await this.waitForExcludedSync();
						await this.pollExternalIndexChanges({
							forceIndex: newManagedType === "index" || oldManagedType === "index",
							forceData: true,
							forceVectors: newManagedType === "vectors" || oldManagedType === "vectors",
							forceTermSimilarity: newManagedType === "termSimilarity" || oldManagedType === "termSimilarity"
						});
					}
					return;
				}
				if (this.indexLoadPromise || !this.indexReady) {
					deferIndexResync(this, oldPath);
					deferIndexResync(this, file.path);
					return;
				}
				await trackVaultMutation(this, async () => {
					await this.ensureIndexLoaded();
					await this.waitForExcludedSync();
					const newIndexable = this.shouldIndexFile(file);
					const oldIndexable = this.shouldIndexPath(oldPath);
					if (!newIndexable) {
						const removedAny = this.removePathsFromIndex([oldPath, file.path]);
						if (removedAny) scheduleIndexMaintenance(this);
						return;
					}
					if (!oldIndexable) {
						this.removePathsFromIndex([oldPath]);
						await this.indexer.processFile(file, { reason: "create" });
						scheduleIndexMaintenance(this);
						return;
					}
					await this.indexer.renameFile(oldPath, file.path);
					scheduleIndexMaintenance(this);
					try {
						await state(this).renameVector?.(oldPath, file.path);
					} catch {
						// ignore
					}
					try {
						await state(this).renameTermSimilarity?.(oldPath, file.path);
					} catch {
						// ignore
					}
					try {
						// Path is part of the classification input; reclassify after rename.
						state(this).queueTermSimilarityUpdate?.(file.path);
					} catch {
						// ignore
					}
				});
			}
		);
		this.registerEvent(renameRef);
		this.vaultEventRefs.push(renameRef);

		const trackChanges = isTrackChangesEffective(this);
		const queueTrackedChange = (file: TFile) => {
			if (this.indexLoadPromise || !this.indexReady) deferIndexResync(this, file.path);
			else deferEditProcess(this, file.path, "track");
		};
		const editRef = this.app.workspace.on("editor-change", (_editor, info) => {
			recordEditorActivity(this);
			if (!trackChanges) return;
			const file = info?.file ?? this.app.workspace.getActiveFile();
			if (file) queueTrackedChange(file);
		});
		this.registerEvent(editRef);
		this.workspaceEventRefs.push(editRef);

		const quitRef = this.app.workspace.on("quit", (tasks) => {
			tasks.addPromise(flushFileMaintenance(this));
		});
		this.registerEvent(quitRef);
		this.workspaceEventRefs.push(quitRef);

		if (trackChanges) {
			const trackModifyRef = this.app.vault.on("modify", (file: TAbstractFile) => {
				if (!(file instanceof TFile)) return;
				queueTrackedChange(file);
			});
			this.registerEvent(trackModifyRef);
			this.vaultEventRefs.push(trackModifyRef);
		} else {
			const modifyRef = this.app.vault.on("modify", (file: TAbstractFile) => {
				if (!(file instanceof TFile)) return;
				if (this.indexLoadPromise || !this.indexReady) {
					try {
						const active = this.app.workspace.getActiveFile();
						if (active && active.path === file.path) {
							void state(this).maybeIndexOpenedFile?.(file);
						}
					} catch {
						// ignore
					}
					deferIndexResync(this, file.path);
					return;
				}
				deferEditProcess(this, file.path, "modify");
			});
			this.registerEvent(modifyRef);
			this.vaultEventRefs.push(modifyRef);
		}

		const pluginModifyRef = this.app.vault.on("modify", async (file: TAbstractFile) => {
			if (!(file instanceof TFile)) return;
			const managedType = this.getManagedFileType(file.path);
			if (!managedType) return;
			if (managedType === "vectors") {
				await this.ensureIndexLoaded();
				await this.waitForExcludedSync();
				await this.pollExternalIndexChanges({
					forceVectors: true,
					forceData: true
				});
				return;
			}
			if (managedType === "termSimilarity") {
				await this.ensureIndexLoaded();
				await this.waitForExcludedSync();
				await this.pollExternalIndexChanges({
					forceTermSimilarity: true,
					forceData: true
				});
				return;
			}
			await this.ensureIndexLoaded();
			await this.waitForExcludedSync();
			await this.pollExternalIndexChanges({
				forceIndex: managedType === "index",
				forceData: true
			});
		});
		this.registerEvent(pluginModifyRef);
		this.vaultEventRefs.push(pluginModifyRef);

		const metaChangedRef = this.app.metadataCache.on(
			"changed",
			(file: TFile) => {
				try {
					if (!(file instanceof TFile)) return;
					const active = this.app.workspace.getActiveFile();
					if (!active || active.path !== file.path) return;
					if (this.indexLoadPromise || !this.indexReady) {
						deferIndexResync(this, file.path);
						return;
					}
					state(this).__epochDeferredEditRefreshForceSemanticRelated = true;
					deferEditProcess(this, file.path, "modify");
				} catch {
					// ignore
				}
			}
		);
		this.registerEvent(metaChangedRef);
		this.metadataEventRefs.push(metaChangedRef);
	}
};
