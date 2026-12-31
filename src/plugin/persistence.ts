import { normalizePath } from "obsidian";
import type { SerializedEpochIndex } from "../indexer/types";
import { Indexer } from "../indexer/indexer";
import { normalizeSerializedEpochIndexForDisk } from "../indexer/disk-serialization";
import { serializeDiskIndexInSlices } from "../indexer/background-index-serialization";
import { reconcileIndexInBackground } from "./index-review-background";
import type { EpochSettings } from "../settings";
import type { EpochPlugin } from "../main";
import { saveEpochSummariesToDisk } from "./ai-summaries/epoch-summaries-store";
import {
	mergeSyncedSettingsWithLocalActivation,
	readLocalActivationState,
	stripLocalActivationState,
	writeLocalActivationState
} from "./local-activation-state";

interface PersistOptions {
	skipEnsure?: boolean;
	skipSettings?: boolean;
}

type PersistencePluginState = {
	vectorsFilePath?: string;
	termSimilarityFilePath?: string;
	epochSummariesFilePath?: string;
	similarityVectorsLoaded?: boolean;
	similarityIndex?: unknown;
	similarityEmbedder?: unknown;
	similarityEmbedderLoadingPromise?: unknown;
	termSimilarityIndex?: unknown;
	termSimilarityLoaded?: boolean;
	termSimilarityStoreRev?: number;
	termSimilarityPendingFiles?: Set<string>;
	termSimilarityQueueTotal?: number;
	termSimilarityQueueProcessed?: number;
	vectorsFileStat?: { mtime: number | null; size: number | null };
	termSimilarityFileStat?: { mtime: number | null; size: number | null };
	epochSummariesFileStat?: { mtime: number | null; size: number | null };
	__epochIndexWriteQueue?: Promise<void> | null;
};

export interface PersistenceMethods {
	saveSettings(): Promise<void>;
	clearEpochJsonFilesAndRebuild(): Promise<void>;
	persistIndex(options?: PersistOptions): Promise<void>;
	persist(options?: PersistOptions): Promise<void>;
	savePluginData(serializedIndex?: SerializedEpochIndex): Promise<void>;
	saveCurrentIndexToDisk(serialized?: SerializedEpochIndex): Promise<void>;
	writeIndexToDisk(serialized: SerializedEpochIndex): Promise<void>;
	waitForIndexWrites(): Promise<void>;
	ensurePluginDir(): Promise<void>;
	computeDataSignature(data: unknown): string | null;
	statIndexFile(): Promise<{ mtime?: number; size?: number } | null>;
	updateIndexFileStat(): Promise<void>;
	statDataFile(): Promise<{ mtime?: number; size?: number } | null>;
	updateDataFileStat(): Promise<void>;
	statVectorsFile(): Promise<{ mtime?: number; size?: number } | null>;
	updateVectorsFileStat(): Promise<void>;
	statTermSimilarityFile(): Promise<{ mtime?: number; size?: number } | null>;
	updateTermSimilarityFileStat(): Promise<void>;
	statEpochSummariesFile(): Promise<{ mtime?: number; size?: number } | null>;
	updateEpochSummariesFileStat(): Promise<void>;
	normalizeStat(stat: { mtime?: number; size?: number } | null): { mtime: number | null; size: number | null };
	didStatChange(
		previous: { mtime: number | null; size: number | null },
		current: { mtime?: number; size?: number } | null
	): boolean;
	areSettingsEqual(a: EpochSettings, b: EpochSettings): boolean;
}

type IndexerLoader = {
	load?: (index: SerializedEpochIndex) => Promise<void> | void;
	toJSON?: () => SerializedEpochIndex;
};

type PreparedIndex = { payload: string; isCurrent?: () => boolean };

async function writeIndexToDiskNow(
	plugin: EpochPlugin,
	prepared: PreparedIndex,
	path: string,
	indexer: EpochPlugin["indexer"]
): Promise<boolean> {
	const isCurrent = () => plugin.indexer === indexer && plugin.indexFilePath === path && (prepared.isCurrent?.() ?? true);
	if (!isCurrent()) return false;
	await plugin.ensurePluginDir();
	const adapter = plugin.app.vault.adapter;
	try {
		const root = path.split("/").slice(0, -1).join("/");
		if (root) await adapter.mkdir(root);
	} catch {
		// Best-effort; adapter.mkdir may fail if the directory already exists.
	}

	const readCurrent = async (): Promise<string | null> => {
		try {
			return await adapter.read(path);
		} catch {
			return null;
		}
	};
	const localPayload = prepared.payload;
	let payload = localPayload;
	let current = await readCurrent();
	let reconciled: string | null = null;
	for (let attempt = 0; current !== null && current !== payload && current !== reconciled; attempt++) {
		if (!isCurrent()) return false;
		if (attempt >= 3) throw new Error("Index changed during Sync; retry the write");
		const merged = await reconcileIndexInBackground({ payload, incoming: current });
		if (!isCurrent()) return false;
		if (merged !== null) payload = merged;
		reconciled = current;
		current = await readCurrent();
	}

	if (!isCurrent()) return false;
	if (current !== payload) await adapter.write(path, payload);
	if (!isCurrent()) return false;
	if (payload !== localPayload) {
		const liveIndexer = indexer as unknown as IndexerLoader;
		try {
			const livePayload = typeof liveIndexer.toJSON === "function"
				? JSON.stringify(normalizeSerializedEpochIndexForDisk(liveIndexer.toJSON()))
				: localPayload;
			if (livePayload === localPayload) await liveIndexer.load?.(JSON.parse(payload) as SerializedEpochIndex);
		} catch {
			// The disk write is still valid if the live index changed concurrently.
		}
	}

	await plugin.updateIndexFileStat();
	return true;
}

async function queueIndexWrite(plugin: EpochPlugin, prepare: () => PreparedIndex | null | Promise<PreparedIndex | null>): Promise<void> {
	const state = plugin as EpochPlugin & PersistencePluginState;
	const path = plugin.indexFilePath;
	const indexer = plugin.indexer;
	const isCurrentTarget = () => plugin.indexer === indexer && plugin.indexFilePath === path;
	const prior = state.__epochIndexWriteQueue ?? Promise.resolve();
	const write = async () => {
		for (let attempt = 0; attempt < 3 && isCurrentTarget(); attempt++) {
			const prepared = await prepare();
			if (prepared && await writeIndexToDiskNow(plugin, prepared, path, indexer)) return;
		}
		if (isCurrentTarget()) throw new Error("Index changed while saving; retry the snapshot");
	};
	const run = prior.then(write, write);
	state.__epochIndexWriteQueue = run;
	try {
		await run;
	} finally {
		if (state.__epochIndexWriteQueue === run) state.__epochIndexWriteQueue = null;
	}
}

export const persistenceMethods: PersistenceMethods = {
	async saveSettings(this: EpochPlugin): Promise<void> {
		await this.savePluginData();
	},

	async clearEpochJsonFilesAndRebuild(this: EpochPlugin): Promise<void> {
		const state = this as EpochPlugin & PersistencePluginState;
		const adapter = this.app.vault.adapter;
		const indexPath = normalizePath(this.indexFilePath);
		const vectorsPath = normalizePath(String(state.vectorsFilePath || ""));
		const termPath = normalizePath(String(state.termSimilarityFilePath || ""));
		const summariesPath = normalizePath(String(state.epochSummariesFilePath || ""));

		const removeIfExists = async (p: string): Promise<void> => {
			if (!p) return;
			try {
				const exists = await adapter.exists(p);
				if (!exists) return;
				await adapter.remove(p);
			} catch {
				// ignore
			}
		};

		await removeIfExists(indexPath);
		await removeIfExists(termPath);
		await removeIfExists(vectorsPath);
		await removeIfExists(summariesPath);

		try {
			state.similarityVectorsLoaded = false;
			state.similarityIndex = null;
			state.similarityEmbedder = null;
			state.similarityEmbedderLoadingPromise = null;
			state.termSimilarityIndex = null;
			state.termSimilarityLoaded = false;
			state.termSimilarityStoreRev = 0;
			state.termSimilarityPendingFiles = new Set<string>();
			state.termSimilarityQueueTotal = 0;
			state.termSimilarityQueueProcessed = 0;
		} catch {
			// ignore
		}

		try {
			await (this.indexer as { load?: (arg?: unknown) => Promise<void> | void })?.load?.(undefined);
		} catch {
			// ignore
		}

		await this.updateIndexFileStat();
		await this.updateTermSimilarityFileStat();
		await this.updateVectorsFileStat();
		await this.updateEpochSummariesFileStat();

		await this.rebuildIndexWithProgress({ skipEnsure: true, baseline: true });
	},

	async persistIndex(this: EpochPlugin, options: PersistOptions = {}): Promise<void> {
		await this.persist(options);
	},

	async persist(this: EpochPlugin, options: PersistOptions = {}): Promise<void> {
		if (!options.skipEnsure) {
			await this.ensureIndexLoaded();
		}
		if (this.storageIndexLoading) return;
		const indexer = this.indexer;
		if (!options.skipSettings) await this.savePluginData();
		// Within a folder, snapshot after saveData() yields to any Sync reload.
		if (this.indexer !== indexer) return;
		await this.saveCurrentIndexToDisk();
		if (this.indexer === indexer) await saveEpochSummariesToDisk(this);
	},

	async savePluginData(this: EpochPlugin, serializedIndex?: SerializedEpochIndex): Promise<void> {
		void serializedIndex;

		writeLocalActivationState(this, this.settings);
		const syncedSettings = stripLocalActivationState(this.settings);
		const syncedSettingsState = syncedSettings as EpochSettings & {
			timelineFilters?: Record<string, unknown>;
		};
		const timelineFiltersRaw = syncedSettingsState.timelineFilters;
		if (timelineFiltersRaw && typeof timelineFiltersRaw === "object") {
			const timelineFilters = { ...(timelineFiltersRaw as Record<string, unknown>) };
			delete timelineFilters.showDraftsOnly;
			syncedSettingsState.timelineFilters = timelineFilters;
		}
		const payload = {
			settings: (() => {
				return { ...syncedSettings };
			})(),
		};

		const signature = this.computeDataSignature(payload);
		await this.saveData(payload);
		this.lastDataSignature = signature;
		this.lastDataSignatureCheck = Date.now();
		await this.updateDataFileStat();
	},

	async saveCurrentIndexToDisk(this: EpochPlugin, serialized?: SerializedEpochIndex): Promise<void> {
		const indexer = this.indexer;
		if (serialized !== undefined || !(indexer instanceof Indexer)) {
			await this.writeIndexToDisk(serialized ?? indexer.toJSON());
			return;
		}
		const path = this.indexFilePath;
		await queueIndexWrite(this, async () => {
			const snapshot = indexer.snapshotForDisk();
			const isCurrent = () => this.indexer === indexer && this.indexFilePath === path && snapshot.isCurrent();
			const payload = await serializeDiskIndexInSlices(snapshot.data, isCurrent);
			return payload === null ? null : { payload, isCurrent };
		});
	},

	async writeIndexToDisk(this: EpochPlugin, serialized: SerializedEpochIndex): Promise<void> {
		await queueIndexWrite(this, () => ({ payload: JSON.stringify(normalizeSerializedEpochIndexForDisk(serialized)) }));
	},

	async waitForIndexWrites(this: EpochPlugin): Promise<void> {
		const state = this as EpochPlugin & PersistencePluginState;
		await state.__epochIndexWriteQueue?.catch(() => undefined);
	},

	async ensurePluginDir(this: EpochPlugin): Promise<void> {
		if (this.pluginDirEnsured) return;
		try {
			const exists = await this.app.vault.adapter.exists(this.pluginDirPath);
			if (!exists) {
				await this.app.vault.adapter.mkdir(this.pluginDirPath);
			}
			this.pluginDirEnsured = true;
		} catch { void 0; }
	},

	computeDataSignature(_data: unknown): string | null {
		const data = _data;
		if (data === undefined) return null;
		try {
			return JSON.stringify(data);
		} catch {
			return null;
		}
	},

	async statIndexFile(this: EpochPlugin): Promise<{ mtime?: number; size?: number } | null> {
		try {
			const path = this.indexFilePath;
			const exists = await this.app.vault.adapter.exists(path);
			if (!exists) return null;
			return await this.app.vault.adapter.stat(path);
		} catch (error) {
			void error;
			return null;
		}
	},

	async updateIndexFileStat(this: EpochPlugin): Promise<void> {
		const indexer = this.indexer;
		const stat = await this.statIndexFile();
		if (this.indexer === indexer) this.indexFileStat = this.normalizeStat(stat);
	},

	async statDataFile(this: EpochPlugin): Promise<{ mtime?: number; size?: number } | null> {
		try {
			const exists = await this.app.vault.adapter.exists(this.dataFilePath);
			if (!exists) return null;
			return await this.app.vault.adapter.stat(this.dataFilePath);
		} catch (error) {
			void error;
			return null;
		}
	},

	async updateDataFileStat(this: EpochPlugin): Promise<void> {
		const stat = await this.statDataFile();
		this.dataFileStat = this.normalizeStat(stat);
	},

	async statVectorsFile(this: EpochPlugin): Promise<{ mtime?: number; size?: number } | null> {
		try {
			const p = normalizePath(String((this as EpochPlugin & PersistencePluginState).vectorsFilePath || ""));
			if (!p) return null;
			const exists = await this.app.vault.adapter.exists(p);
			if (!exists) return null;
			return await this.app.vault.adapter.stat(p);
		} catch (error) {
			void error;
			return null;
		}
	},

	async updateVectorsFileStat(this: EpochPlugin): Promise<void> {
		const stat = await this.statVectorsFile();
		(this as EpochPlugin & PersistencePluginState).vectorsFileStat = this.normalizeStat(stat);
	},

	async statTermSimilarityFile(this: EpochPlugin): Promise<{ mtime?: number; size?: number } | null> {
		try {
			const p = normalizePath(String((this as EpochPlugin & PersistencePluginState).termSimilarityFilePath || ""));
			if (!p) return null;
			const exists = await this.app.vault.adapter.exists(p);
			if (!exists) return null;
			return await this.app.vault.adapter.stat(p);
		} catch (error) {
			void error;
			return null;
		}
	},

	async updateTermSimilarityFileStat(this: EpochPlugin): Promise<void> {
		const stat = await this.statTermSimilarityFile();
		(this as EpochPlugin & PersistencePluginState).termSimilarityFileStat = this.normalizeStat(stat);
	},

	async statEpochSummariesFile(this: EpochPlugin): Promise<{ mtime?: number; size?: number } | null> {
		try {
			const p = String((this as EpochPlugin & PersistencePluginState).epochSummariesFilePath ?? "");
			if (!p) return null;
			const exists = await this.app.vault.adapter.exists(p);
			if (!exists) return null;
			return await this.app.vault.adapter.stat(p);
		} catch (error) {
			void error;
			return null;
		}
	},

	async updateEpochSummariesFileStat(this: EpochPlugin): Promise<void> {
		const stat = await this.statEpochSummariesFile();
		(this as EpochPlugin & PersistencePluginState).epochSummariesFileStat = this.normalizeStat(stat);
	},

	normalizeStat(_stat: { mtime?: number; size?: number } | null): { mtime: number | null; size: number | null } {
		const stat = _stat;
		if (!stat) {
			return { mtime: null, size: null };
		}
		return {
			mtime: typeof stat.mtime === "number" ? stat.mtime : null,
			size: typeof stat.size === "number" ? stat.size : null
		};
	},

	didStatChange(
		this: EpochPlugin,
		previous: { mtime: number | null; size: number | null },
		current: { mtime?: number; size?: number } | null
	): boolean {
		const next = this.normalizeStat(current);
		return previous.mtime !== next.mtime || previous.size !== next.size;
	},

	areSettingsEqual(a: EpochSettings, b: EpochSettings): boolean {
		const left = mergeSyncedSettingsWithLocalActivation(stripLocalActivationState(a), readLocalActivationState(this));
		const right = mergeSyncedSettingsWithLocalActivation(stripLocalActivationState(b), readLocalActivationState(this));
		return JSON.stringify(left) === JSON.stringify(right);
	}
};
