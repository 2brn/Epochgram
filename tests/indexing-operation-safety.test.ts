import { describe, expect, it, vi } from "vitest";
import { Notice, Platform, TFile } from "obsidian";
import { Indexer } from "../src/indexer/indexer";
import * as indexerUtils from "../src/indexer/indexer-utils";
import { indexingMethods } from "../src/plugin/indexing";
import { runRebuild } from "../src/plugin/maintenance-rebuild";
import { TimelineSearchIndex } from "../src/search/timeline-search-index";

function deferred() {
	let resolve!: () => void, reject!: (error: Error) => void;
	const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}
function makePlugin(paths = ["a.md", "b.md"]): any {
	const files = paths.map(path => new (TFile as any)(path, { basename: path.slice(0, -3), extension: "md", stat: { ctime: Date.UTC(2026, 0, 1), mtime: Date.UTC(2026, 0, 1), size: 10 } }));
	const plugin: any = {
		settings: { summaryWordsCount: 8 }, indexReady: true, indexLoadPromise: null,
		timelineSearchIndex: new TimelineSearchIndex(),
		app: { vault: { configDir: "config", getFiles: () => files, read: vi.fn(async () => "Meeting 2026-01-05"), adapter: { exists: vi.fn(async () => false), write: vi.fn(async () => {}) } }, metadataCache: { getFileCache: () => null }, workspace: { getActiveViewOfType: () => null } },
		refreshExcludedMatchers: vi.fn(), waitForExcludedSync: vi.fn(async () => {}), shouldIndexFile: () => true,
		persist: vi.fn(async () => {}), scheduleInheritedMarkRecompute: vi.fn(), refreshEpochViews: vi.fn()
	};
	Object.assign(plugin, indexingMethods);
	plugin.indexer = new Indexer(plugin);
	return plugin;
}
describe("index operation safety", () => {
	it("leaves the full-text search index and its cache alone when only Index is selected", async () => {
		const p = makePlugin();
		const existingSearch = p.timelineSearchIndex;
		existingSearch.upsert({ id: "a.md", kind: "file", path: "a.md", basename: "a", directory: "", content: "preserved result", meta: "" });
		const serialize = vi.spyOn(existingSearch, "serialize");
		await runRebuild(p, { index: true, search: false });
		expect(p.indexer.getIndexedPaths()).toEqual(["a.md", "b.md"]);
		expect(p.timelineSearchIndex).toBe(existingSearch);
		expect(existingSearch.searchFileIds({ includeText: "preserved", exactPhrases: [], excludedPhrases: [], excludeTokens: [] })).toEqual(new Set(["a.md"]));
		expect(serialize).not.toHaveBeenCalled();
		expect(p.app.vault.adapter.write).not.toHaveBeenCalled();
	});
	it("does not read PDF bodies during a maintenance index rebuild", async () => {
		const path = "fixture/out/replays/2026-12-14/results/comparison/replay-comparison-all-174.pdf";
		const p = makePlugin([path]);
		Object.assign(p.app.vault.getFiles()[0], { extension: "pdf", basename: "replay-comparison-all-174" });
		p.app.vault.read.mockRejectedValue(new Error("Unexpected read of the PDF"));
		await runRebuild(p, { index: true, search: false });
		expect(p.app.vault.read).not.toHaveBeenCalled();
		expect(p.indexer.getFileIndexData(path)?.contentDates).toEqual([]);
	});
	it("lets the UI run between note reads during a maintenance index rebuild", async () => {
		const paths = Array.from({ length: 96 }, (_, i) => `note-${i}.md`);
		const p = makePlugin(paths);
		const uiTask = deferred();
		let readsAtUiTask = 0;
		p.app.vault.read.mockImplementation(async () => {
			if (p.app.vault.read.mock.calls.length === 1) window.setTimeout(() => {
				readsAtUiTask = p.app.vault.read.mock.calls.length;
				uiTask.resolve();
			}, 0);
			return "Body";
		});

		await Promise.all([runRebuild(p, { index: true, search: false }), uiTask.promise]);

		expect(readsAtUiTask).toBeLessThan(paths.length);
		expect(p.indexer.getIndexedPaths()).toHaveLength(paths.length);
		expect(p.persist).toHaveBeenCalledOnce();
	});
	it("can cancel a maintenance rebuild from a UI task between reads", async () => {
		const paths = Array.from({ length: 96 }, (_, i) => `note-${i}.md`);
		const p = makePlugin(paths);
		const uiTask = deferred();
		p.app.vault.read.mockImplementation(async () => {
			if (p.app.vault.read.mock.calls.length === 1) window.setTimeout(() => {
				p.__epochCancelRequestedAt = { index: Date.now() };
				uiTask.resolve();
			}, 0);
			return "Body";
		});

		await Promise.all([runRebuild(p, { index: true, search: false }), uiTask.promise]);

		expect(p.app.vault.read.mock.calls.length).toBeLessThan(paths.length);
		expect(p.persist).not.toHaveBeenCalled();
		expect(p.indexer.getIndexedPaths()).toEqual([]);
		expect(p.indexReady).toBe(true);
	});
	it("appends fresh records without scanning the growing index for removals", async () => {
		const p = makePlugin();
		const remove = vi.spyOn(indexerUtils, "removeEntriesForFile");
		try {
			await runRebuild(p, { index: true, search: false });
			expect(remove).not.toHaveBeenCalled();
			expect(p.indexer.getIndexedPaths()).toEqual(["a.md", "b.md"]);
		} finally { remove.mockRestore(); }
	});
	it("removes a previously processed record if the same path becomes excluded during rebuild", async () => {
		const p = makePlugin(["same.md", "same.md"]);
		p.app.vault.read.mockResolvedValueOnce("Body").mockResolvedValueOnce("---\nnoindex: true\n---\nBody");
		await runRebuild(p, { index: true, search: false });
		expect(p.indexer.getIndexedPaths()).toEqual([]);
		expect(p.indexer.index).toEqual({});
	});
	it("updates and closes the mobile rebuild notice", async () => {
		const desktop = Platform.isDesktop, mobile = Platform.isMobile;
		Platform.isDesktop = false; Platform.isMobile = true;
		const update = vi.spyOn(Notice.prototype, "setMessage");
		const close = vi.spyOn(Notice.prototype, "hide");
		try {
			await runRebuild(makePlugin(), { index: true, search: false });
			expect(update).toHaveBeenCalledWith("Epochgram: Saving index…");
			expect(close).toHaveBeenCalledOnce();
		} finally {
			update.mockRestore(); close.mockRestore();
			Platform.isDesktop = desktop; Platform.isMobile = mobile;
		}
	});
	it.each(["rebuild", "refresh"])("rolls back %s and resolves concurrent waiters on cancellation", async mode => {
		const p = makePlugin(), started = deferred(), pending = deferred();
		const oldEntry = { date: "2026-01-01", file: "old.md", source: "cdate", blockStart: 0, blockEnd: 0, summary: "original" };
		await p.indexer.load({ files: { "old.md": { cdate: oldEntry, namedDate: null, dateProp: null, contentDates: [] } }, dates: { "2026-01-01": [oldEntry] } });
		const before = p.indexer.toJSON(), oldSearch = p.timelineSearchIndex;
		oldSearch.upsert({ id: "old.md", kind: "file", path: "old.md", basename: "old", directory: "", content: "original", meta: "" });
		p.app.vault.read.mockImplementation(async (file: TFile) => {
			if (file.path === "b.md") { started.resolve(); await pending.promise; }
			return "Meeting 2026-01-05";
		});
		const operation = p.runIndexOperation(mode, { suppressNotices: true });
		await started.promise;
		const visibleDuringScan = { index: p.indexer.toJSON(), search: p.timelineSearchIndex };
		const waiting = p.ensureIndexLoaded(), concurrent = p.runIndexOperation(mode, { suppressNotices: true });
		pending.reject(new Error("EPOCH_CANCELLED"));
		await expect(Promise.all([operation, waiting, concurrent])).resolves.toBeDefined();
		expect(visibleDuringScan.index).toEqual(before);
		expect(visibleDuringScan.search).toBe(oldSearch);
		expect(p.indexer.toJSON()).toEqual(before);
		expect(p.timelineSearchIndex).toBe(oldSearch);
		expect(p.app.vault.read).toHaveBeenCalledTimes(2);
		expect(p.persist).not.toHaveBeenCalled();
		expect(p.app.vault.adapter.write).not.toHaveBeenCalled();
		expect(p.indexReady).toBe(true); expect(p.indexLoadPromise).toBeNull();
	});
	it("keeps a review change made to the published index while the draft is building", async () => {
		const p = makePlugin(), started = deferred(), pending = deferred();
		p.indexReady = false;
		await p.indexer.processFile(p.app.vault.getFiles()[0], { reason: "create" });
		p.indexReady = true;
		p.app.vault.read.mockImplementation(async (file: TFile) => {
			if (file.path === "b.md") { started.resolve(); await pending.promise; }
			return "Meeting 2026-01-05";
		});
		const rebuilding = runRebuild(p, { index: true, search: false });
		await started.promise;
		const changed = p.indexer.setFileReviewState("a.md", "hidden");
		pending.resolve();
		await rebuilding;

		expect(changed).toBe(true);
		expect(p.indexer.getFileReviewState("a.md")).toBe("hidden");
	});
	it("keeps waiters blocked through persistence and shares one operation", async () => {
		const p = makePlugin(), started = deferred(), pending = deferred();
		p.persist.mockImplementation(async () => { started.resolve(); await pending.promise; });
		const first = p.runIndexOperation("rebuild", { suppressNotices: true });
		await started.promise;
		let loaded = false;
		const waiter = p.ensureIndexLoaded().then(() => { loaded = true; });
		const second = p.runIndexOperation("rebuild", { suppressNotices: true });
		await Promise.resolve(); expect(loaded).toBe(false);
		pending.resolve(); await Promise.all([first, waiter, second]);
		expect(p.app.vault.read).toHaveBeenCalledTimes(2); expect(p.persist).toHaveBeenCalledOnce();
		expect(p.indexReady).toBe(true); expect(p.indexLoadPromise).toBeNull();
	});
	it("keeps new waiters blocked while the search cache commits", async () => {
		const p = makePlugin(), started = deferred(), pending = deferred();
		p.app.vault.adapter.write.mockImplementation(async () => { started.resolve(); await pending.promise; });
		const operation = p.runIndexOperation("rebuild", { suppressNotices: true });
		await started.promise;
		let loaded = false;
		const waiter = p.ensureIndexLoaded().then(() => { loaded = true; });
		await Promise.resolve(); expect(loaded).toBe(false);
		pending.resolve(); await Promise.all([operation, waiter]);
		expect(loaded).toBe(true);
	});
	it("does not wait on excluded sync during startup fallback rebuild", async () => {
		const p = makePlugin(); p.indexReady = false;
		p.waitForExcludedSync.mockImplementation(() => new Promise(() => {}));
		await p.runIndexOperation("rebuild", { skipEnsure: true, suppressNotices: true });
		expect(p.waitForExcludedSync).not.toHaveBeenCalled(); expect(p.indexReady).toBe(true);
	});
	it("restores the prior search index on non-cancellation errors", async () => {
		const p = makePlugin(), previous = p.timelineSearchIndex;
		p.app.vault.read.mockRejectedValueOnce(new Error("read failed"));
		await expect(p.runIndexOperation("rebuild", { suppressNotices: true })).rejects.toThrow("read failed");
		expect(p.timelineSearchIndex).toBe(previous); expect(p.indexReady).toBe(true); expect(p.indexLoadPromise).toBeNull();
	});
});
