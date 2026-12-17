import { readCurrentSettings } from "../settings-schema";
import type { PersistedPluginData } from "./state";
import type { EpochPlugin } from "../main";
import { computeTextHash } from "../utils";
import { scheduleTimelineSearchRebuild } from "./search-rebuild-scheduler";
import { bumpTimelineSearchIndexVersion } from "./timeline-search-cache";
import { mergeReviewStatesForSync } from "../indexer/review-state-sync";
import { msUntilEditorIdle } from "./editor-idle";
import { beginIndexRefresh } from "./progress";
interface PollOptions { forceIndex?: boolean; forceData?: boolean; }
type PollRuntime = EpochPlugin & { __epochUnloaded?: boolean; __epochIndexWriteQueue?: Promise<void>; lastIndexDiskSignature?: string };
type DeferredPoll = { timer: number | null; options: PollOptions | null };
const deferredPolls = new WeakMap<EpochPlugin, DeferredPoll>();

function armDeferredPoll(plugin: EpochPlugin, pending: DeferredPoll, delay: number): void {
	if (pending.timer != null) return;
	pending.timer = window.setTimeout(() => {
		pending.timer = null;
		void plugin.pollExternalIndexChanges().catch(error => console.error("Epochgram: Background poll failed", error));
	}, delay);
}

function deferPoll(plugin: EpochPlugin, options: PollOptions, delay: number): void {
	let pending = deferredPolls.get(plugin);
	if (!pending) {
		const state: DeferredPoll = { timer: null, options: null };
		pending = state;
		deferredPolls.set(plugin, state);
		plugin.register?.(() => {
			if (state.timer != null) window.clearTimeout(state.timer);
			deferredPolls.delete(plugin);
		});
	}
	pending.options = { forceIndex: pending.options?.forceIndex || options.forceIndex, forceData: pending.options?.forceData || options.forceData };
	armDeferredPoll(plugin, pending, delay);
}

function deferPollWhileEditing(plugin: EpochPlugin, options: PollOptions): boolean {
	const delay = msUntilEditorIdle(plugin);
	if (delay === 0) return false;
	deferPoll(plugin, options, delay);
	return true;
}
export interface PollingMethods {
	pollExternalIndexChanges(options?: PollOptions): Promise<void>;
	reloadIndexFromDisk(): Promise<void>;
	reloadIndexFromPluginData(): Promise<void>;
}
export const pollingMethods: PollingMethods = {
	async pollExternalIndexChanges(this: EpochPlugin, options = {}) {
		const runtime = this as PollRuntime;
		if (runtime.__epochUnloaded) return;
		const pending = deferredPolls.get(this);
		if (this.indexPollInFlight || this.indexLoadPromise || !this.indexReady || runtime.__epochIndexWriteQueue) {
			// Recheck after the write or poll completes; unchanged bytes won't trigger a reload.
			const delay = Math.max(250, msUntilEditorIdle(this));
			if (options.forceIndex || options.forceData) deferPoll(this, options, delay);
			else if (pending?.options) armDeferredPoll(this, pending, delay);
			return;
		}
		const requested = { forceIndex: options.forceIndex || pending?.options?.forceIndex, forceData: options.forceData || pending?.options?.forceData };
		if (deferPollWhileEditing(this, requested)) return;
		if (pending) {
			if (pending.timer != null) window.clearTimeout(pending.timer);
			pending.timer = null;
			pending.options = null;
		}
		this.indexPollInFlight = true;
		try {
			this.refreshExcludedMatchers(); await this.waitForExcludedSync();
			const [indexStat, dataStat] = await Promise.all([this.statIndexFile(), this.statDataFile()]);
			if (runtime.__epochUnloaded || deferPollWhileEditing(this, requested)) return;
			let changed = requested.forceIndex || this.didStatChange(this.indexFileStat, indexStat);
			const now = Date.now();
			// A file notification can arrive after our write queue has already cleared.
			const checkContent = changed ? runtime.lastIndexDiskSignature != null : now - this.lastIndexContentCheckAt > 60000;
			if (checkContent) {
				const raw = await this.app.vault.adapter.exists(this.indexFilePath) ? await this.app.vault.adapter.read(this.indexFilePath) : "";
				if (runtime.__epochUnloaded || deferPollWhileEditing(this, requested)) return;
				this.lastIndexContentCheckAt = now;
				const baseline = runtime.lastIndexDiskSignature ?? computeTextHash(JSON.stringify(this.indexer.toJSON()));
				let signature = computeTextHash(raw);
				if (signature !== baseline) {
					try { signature = computeTextHash(JSON.stringify(JSON.parse(raw))); } catch { /* Malformed cache remains detectable. */ }
				}
				changed = baseline !== signature;
				if (!changed) runtime.lastIndexDiskSignature = signature;
			}
			if (changed) await this.reloadIndexFromDisk();
			if (runtime.__epochUnloaded) return;
			if (requested.forceData || changed || this.didStatChange(this.dataFileStat, dataStat) || now - this.lastDataSignatureCheck > 60000) await this.reloadIndexFromPluginData();
			if (!changed) this.indexFileStat = this.normalizeStat(indexStat);
		} finally { this.indexPollInFlight = false; }
	},
	async reloadIndexFromDisk(this: EpochPlugin) {
		const runtime = this as PollRuntime;
		if (runtime.__epochIndexWriteQueue) await runtime.__epochIndexWriteQueue;
		if (runtime.__epochUnloaded) return;
		const finishRefresh = beginIndexRefresh(this);
		try {
			const revision = this.indexer.revision;
			const disk = await this.loadIndexFromDisk();
			if (runtime.__epochUnloaded || this.indexLoadPromise || this.indexer.revision !== revision) return;
			if (!disk) { await this.updateIndexFileStat(); return; }
			const diskSignature = computeTextHash(JSON.stringify(disk));
			const reconciled = mergeReviewStatesForSync(disk, this.indexer.toJSON());
			await this.indexer.load(disk);
			finishRefresh();
			if (runtime.__epochUnloaded) return;
			runtime.lastIndexDiskSignature = diskSignature;
			if (reconciled) await this.saveCurrentIndexToDisk();
			if (runtime.__epochUnloaded) return;
			// Preserve full-text documents while the updated vault is reconciled in the background.
			scheduleTimelineSearchRebuild(this); bumpTimelineSearchIndexVersion(this);
			this.scheduleInheritedMarkRecompute("index-disk-reload");
			this.indexReady = true; await this.updateIndexFileStat();
			if (!runtime.__epochUnloaded) { this.refreshEpochViews(); void this.ensureExcludedSync(); }
		} finally { finishRefresh(); }
	},
	async reloadIndexFromPluginData(this: EpochPlugin) {
		const runtime = this as PollRuntime;
		if (runtime.__epochUnloaded) return;
		try {
			const saved = await this.loadData() as PersistedPluginData | null;
			if (runtime.__epochUnloaded) return;
			const signature = this.computeDataSignature(saved);
			if (signature === this.lastDataSignature || !saved?.settings) return;
			this.lastDataSignature = signature;
			const settings = readCurrentSettings(saved.settings);
			if (!this.areSettingsEqual(this.settings, settings)) {
				this.settings = settings;
				this.viewPreferences = { showAttachments: settings.timelineFilters?.showAttachments === true, showParsed: settings.timelineFilters?.showParsed !== false, showDraftsOnly: this.viewPreferences.showDraftsOnly === true };
				this.refreshCalendarSyncSchedule(); this.scheduleInheritedMarkRecompute("settings"); this.refreshEpochViews();
			}
		} finally {
			if (!runtime.__epochUnloaded) { this.lastDataSignatureCheck = Date.now(); await this.updateDataFileStat(); }
		}
	}
};
